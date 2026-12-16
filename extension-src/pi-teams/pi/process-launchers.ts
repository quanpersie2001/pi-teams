import type { ChildProcess } from "node:child_process";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, fchmodSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type {
	ChildLaunchSpec,
	LauncherCommandRunner,
	LauncherHandle,
	ProcessLauncher,
} from "../domain/process-launcher.js";
import { ProcessLaunchCleanupPendingError } from "../domain/process-launcher.js";
import { createHerdrPaneLayoutAdapter } from "./herdr-pane-layout.js";
import { type PaneSplitPlan, withTerminalPaneLayout } from "./terminal-pane-layout.js";
import { createTmuxPaneLayoutAdapter } from "./tmux-pane-layout.js";
import { resolveWindowsPowerShellPath } from "./windows-powershell.js";

type TerminalLauncher = Omit<ProcessLauncher, "launch"> & {
	launch(spec: ChildLaunchSpec, plan: PaneSplitPlan): Promise<LauncherHandle>;
};

const HERDR_ENV_VAR = "HERDR_ENV";
const HERDR_PANE_ID_VAR = "HERDR_PANE_ID";
const HERDR_SOCKET_PATH_VAR = "HERDR_SOCKET_PATH";

function createDefaultCommandRunner(timeoutMs = 15_000): LauncherCommandRunner {
	return {
		run(command, args, options = {}) {
			const { promise, resolve, reject } = Promise.withResolvers<{ stdout: string; stderr: string }>();
			execFile(
				command,
				[...args],
				{
					cwd: options.cwd,
					env: options.env,
					encoding: "utf8",
					maxBuffer: 4 * 1024 * 1024,
					// Bounded probes: a wedged PowerShell/CIM or CLI query must never hang
					// alive()/terminate() — or budget enforcement — indefinitely.
					timeout: timeoutMs,
				},
				(error, stdout, stderr) => {
					if (error) {
						// Propagate the exit code so callers can classify failures by code
						// (taskkill's 128 "process not found") instead of localized stderr text.
						reject(
							Object.assign(new Error(`${command} exited unsuccessfully`), {
								code: error.code,
								stdout,
								stderr,
							}),
						);
						return;
					}
					resolve({ stdout, stderr });
				},
			);
			return promise;
		},
	};
}

interface ProcessLauncherOptions {
	runner?: LauncherCommandRunner;
	env?: Record<string, string | undefined>;
	spawnProcess?: typeof spawn;
	/** Test-only host platform override; production always reads process.platform. */
	platform?: NodeJS.Platform;
}

function lastLine(value: string): string | undefined {
	return value
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean)
		.at(-1);
}

function jsonResult<T>(stdout: string, operation: string): T {
	try {
		const decoded = JSON.parse(stdout) as { result?: T };
		return decoded.result ?? (decoded as T);
	} catch {
		throw new Error(`Invalid JSON from ${operation}`);
	}
}

function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

function shellCommand(argv: readonly string[], env: Record<string, string>): string {
	const assignments = Object.entries(env).map(([key, value]) => {
		if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error(`Invalid child environment key: ${key}`);
		return `${key}=${shellQuote(value)}`;
	});
	return [...assignments, ...argv.map(shellQuote)].join(" ");
}

function validateHandle(handle: LauncherHandle, kind: LauncherHandle["kind"]): void {
	if (handle.kind !== kind) throw new Error(`Expected ${kind} launcher handle`);
}

function errorText(error: unknown): string {
	if (error instanceof Error && "stderr" in error && typeof error.stderr === "string") return error.stderr;
	return String(error);
}

function taskkillMissesPid(error: unknown): boolean {
	// taskkill reports an already-exited PID with exit code 128 (0x80) — its ESRCH
	// equivalent. Classify by exit code, never stderr text: Windows localizes
	// taskkill's messages. Never broaden: any other failure stays visible.
	const code = (error as { code?: number | string }).code;
	return code === 128 || code === "128";
}

interface HerdrForegroundProcess {
	pid: number;
}

interface HerdrPaneProcessInfo {
	paneId: string;
	foregroundProcessGroupId: number;
	processes: HerdrForegroundProcess[];
}
interface TmuxPaneIdentity {
	paneId: string;
	panePid: string;
	serverPid: string;
	startCommand: string;
}

async function readProcessStart(runner: LauncherCommandRunner, pid: number): Promise<string | undefined> {
	try {
		return lastLine((await runner.run("ps", ["-p", String(pid), "-o", "lstart="])).stdout);
	} catch {
		return undefined;
	}
}

async function processHasOwner(
	runner: LauncherCommandRunner,
	pid: number,
	ownerToken: string,
): Promise<boolean | undefined> {
	try {
		return (await runner.run("ps", ["eww", "-p", String(pid), "-o", "command="])).stdout.includes(ownerToken);
	} catch {
		return undefined;
	}
}

interface WindowsProcessIdentity {
	creationDate: string;
	commandLine?: string;
}

/** Inline tail of the child's log so identity failures reveal the boot reason even where the file is unreachable (CI). */
function childLogExcerpt(logPath: string): string {
	try {
		const content = readFileSync(logPath, "utf8").trim();
		if (!content) return "child.log is empty: the child exited without output";
		return `child.log tail: ...${content.slice(-1500)}`;
	} catch {
		return "child.log could not be read";
	}
}

async function readWindowsProcessIdentity(
	runner: LauncherCommandRunner,
	pid: number,
): Promise<WindowsProcessIdentity | undefined> {
	try {
		// wmic is removed from recent Windows 11; CIM through PowerShell stays queryable
		// cross-process and returns CreationDate + CommandLine in a single probe.
		const result = await runner.run(resolveWindowsPowerShellPath(), [
			"-NoProfile",
			"-NonInteractive",
			"-Command",
			`Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}' | ConvertTo-Json -Compress`,
		]);
		const decoded = JSON.parse(result.stdout) as unknown;
		// A unique-key filter yields one record, but piped ConvertTo-Json wraps it in an
		// array on some hosts; accept both shapes.
		const record = (Array.isArray(decoded) ? decoded[0] : decoded) as Record<string, unknown> | null | undefined;
		if (typeof record?.CreationDate !== "string" || !record.CreationDate) return undefined;
		return {
			creationDate: record.CreationDate,
			...(typeof record.CommandLine === "string" ? { commandLine: record.CommandLine } : {}),
		};
	} catch {
		// An empty pipeline (process gone) and a broken probe are both "no identity";
		// callers fall back to processExists semantics exactly like the ps path.
		return undefined;
	}
}

function processExists(pid: number): boolean | undefined {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ESRCH") return false;
		if (code === "EPERM") return true;
		return undefined;
	}
}
function processGroupExists(pgid: number): boolean | undefined {
	try {
		process.kill(-pgid, 0);
		return true;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ESRCH") return false;
		if (code === "EPERM") return true;
		return undefined;
	}
}

function isMissingHerdPane(error: unknown): boolean {
	return /pane_not_found|pane not found|no such pane|can't find pane/i.test(errorText(error));
}

async function closeHerdPaneIfOwned(
	run: (args: readonly string[]) => Promise<{ stdout: string }>,
	paneId: string,
	terminalId: string,
	readProcessInfo: (paneId: string) => Promise<HerdrPaneProcessInfo>,
): Promise<boolean> {
	const paneIsOwned = async (): Promise<boolean | undefined> => {
		try {
			const current = jsonResult<Record<string, unknown>>(
				(await run(["pane", "get", paneId])).stdout,
				"herdr pane get",
			);
			const pane = (current.pane as Record<string, unknown> | undefined) ?? current;
			return pane.pane_id === paneId && pane.terminal_id === terminalId;
		} catch (error) {
			if (isMissingHerdPane(error)) return undefined;
			throw error;
		}
	};
	const initialOwnership = await paneIsOwned();
	if (initialOwnership === undefined) return true;
	if (!initialOwnership || (await readProcessInfo(paneId)).processes.length !== 0) return false;
	const finalOwnership = await paneIsOwned();
	if (finalOwnership === undefined) return true;
	if (!finalOwnership || (await readProcessInfo(paneId)).processes.length !== 0) return false;
	try {
		await run(["pane", "close", paneId]);
		return true;
	} catch (error) {
		if (isMissingHerdPane(error)) return true;
		throw error;
	}
}

function delay(milliseconds: number): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setTimeout(resolve, milliseconds);
	return promise;
}

/** Poll cleanupExited until the owned child is verifiably gone, or the ≤5s window closes. */
async function pollVerifiedExit(
	launcher: Pick<ProcessLauncher, "cleanupExited">,
	handle: LauncherHandle,
): Promise<boolean> {
	const deadline = Date.now() + 5_000;
	while (Date.now() < deadline) {
		if (await launcher.cleanupExited(handle)) return true;
		await delay(25);
	}
	return false;
}

function herdrLauncher(runner: LauncherCommandRunner, env: Record<string, string | undefined>): ProcessLauncher {
	const socketPath = env[HERDR_SOCKET_PATH_VAR];
	const run = (args: readonly string[], commandSocketPath = socketPath) =>
		runner.run("herdr", args, {
			env: {
				...process.env,
				...env,
				...(commandSocketPath ? { [HERDR_SOCKET_PATH_VAR]: commandSocketPath } : {}),
			},
		});
	const readPane = async (paneId: string, commandSocketPath = socketPath): Promise<Record<string, unknown>> => {
		const pane = jsonResult<Record<string, unknown>>(
			(await run(["pane", "get", paneId], commandSocketPath)).stdout,
			"herdr pane get",
		);
		return (pane.pane as Record<string, unknown> | undefined) ?? pane;
	};
	const readProcessInfo = async (paneId: string, commandSocketPath = socketPath): Promise<HerdrPaneProcessInfo> => {
		const decoded = jsonResult<Record<string, unknown>>(
			(await run(["pane", "process-info", "--pane", paneId], commandSocketPath)).stdout,
			"herdr pane process-info",
		);
		const value = (decoded.process_info as Record<string, unknown> | undefined) ?? decoded;
		if (
			value.pane_id !== paneId ||
			typeof value.foreground_process_group_id !== "number" ||
			!Array.isArray(value.foreground_processes)
		) {
			throw new Error("HerdR process-info omitted pane process identity");
		}
		const processes: HerdrForegroundProcess[] = [];
		for (const candidate of value.foreground_processes) {
			if (!candidate || typeof candidate !== "object") continue;
			const entry = candidate as Record<string, unknown>;
			if (typeof entry.pid === "number" && Number.isSafeInteger(entry.pid) && entry.pid > 0) {
				processes.push({ pid: entry.pid });
			}
		}
		return {
			paneId,
			foregroundProcessGroupId: value.foreground_process_group_id,
			processes,
		};
	};
	const waitForOwnedProcess = async (
		paneId: string,
		terminalId: string,
		observe: (pid: number, startTime?: string) => void,
	): Promise<{ pid: number; startTime: string; foregroundProcessGroupId: number }> => {
		const deadline = Date.now() + 15_000;
		let lastError: unknown;
		while (Date.now() < deadline) {
			try {
				const pane = await readPane(paneId);
				if (pane.pane_id !== paneId || pane.terminal_id !== terminalId) {
					throw new Error("HerdR pane identity changed during process startup");
				}
				const info = await readProcessInfo(paneId);
				// Pi changes its process title; argv is neither stable nor exposed by HerdR.
				const processEntry = info.processes.find((entry) => entry.pid === info.foregroundProcessGroupId);
				if (processEntry) {
					observe(processEntry.pid);
					const startTime = await readProcessStart(runner, processEntry.pid);
					if (startTime) {
						observe(processEntry.pid, startTime);
						return {
							pid: processEntry.pid,
							startTime,
							foregroundProcessGroupId: info.foregroundProcessGroupId,
						};
					}
				}
			} catch (error) {
				if (/identity changed/.test(String(error))) throw error;
				lastError = error;
			}
			await delay(50);
		}
		throw new Error("Timed out waiting for the owned HerdR child process", { cause: lastError });
	};
	async function recoverForCleanup(handle: LauncherHandle): Promise<LauncherHandle | undefined> {
		validateHandle(handle, "herdr");
		const { paneId, terminalId, socketPath: commandSocketPath, identity } = handle;
		if (!paneId || !terminalId || !commandSocketPath || !isAbsolute(commandSocketPath)) return undefined;
		if (
			(identity?.paneId && identity.paneId !== paneId) ||
			(identity?.terminalId && identity.terminalId !== terminalId)
		)
			return undefined;
		const savedProcess = !!(
			handle.pid &&
			identity?.startTime &&
			identity.foregroundProcessGroupId === String(handle.pid)
		);
		if (!savedProcess && !identity?.ownerToken) return undefined;
		try {
			const pane = await readPane(paneId, commandSocketPath);
			if (pane.pane_id !== paneId || pane.terminal_id !== terminalId) return undefined;
			const info = await readProcessInfo(paneId, commandSocketPath);
			const pid = info.foregroundProcessGroupId;
			if (!Number.isSafeInteger(pid) || pid <= 0 || !info.processes.some((entry) => entry.pid === pid))
				return undefined;
			if (
				(handle.pid !== undefined && handle.pid !== pid) ||
				(identity?.foregroundProcessGroupId !== undefined && identity.foregroundProcessGroupId !== String(pid))
			)
				return undefined;
			const startTime = await readProcessStart(runner, pid);
			if (!startTime || (identity?.startTime !== undefined && identity.startTime !== startTime)) return undefined;
			// A terminal id alone cannot identify the original process after a failed probe.
			if (!savedProcess && (await processHasOwner(runner, pid, identity?.ownerToken as string)) !== true)
				return undefined;
			const recheck = await readPane(paneId, commandSocketPath);
			const current = await readProcessInfo(paneId, commandSocketPath);
			if (
				recheck.pane_id !== paneId ||
				recheck.terminal_id !== terminalId ||
				current.foregroundProcessGroupId !== pid ||
				!current.processes.some((entry) => entry.pid === pid) ||
				(await readProcessStart(runner, pid)) !== startTime
			)
				return undefined;
			if (!savedProcess && (await processHasOwner(runner, pid, identity?.ownerToken as string)) !== true)
				return undefined;
			return {
				...handle,
				pid,
				identity: { ...identity, paneId, terminalId, foregroundProcessGroupId: String(pid), startTime },
			};
		} catch {
			return undefined;
		}
	}
	const lifecycle: TerminalLauncher = {
		kind: "herdr",
		async available() {
			if (env[HERDR_ENV_VAR] !== "1" || !env[HERDR_PANE_ID_VAR] || !socketPath || !isAbsolute(socketPath)) return false;
			try {
				// The pane query checks the CLI, active server and current client in one round trip.
				await run(["pane", "current", "--current"]);
				return true;
			} catch {
				return false;
			}
		},
		async launch(spec, plan) {
			if (!socketPath) throw new Error("HerdR socket path is unavailable");
			const sourcePaneId = plan.parent.paneId;
			const created = jsonResult<Record<string, unknown>>(
				(
					await run([
						"pane",
						"split",
						"--pane",
						plan.targetPaneId,
						"--direction",
						plan.direction,
						"--ratio",
						"0.5",
						"--cwd",
						spec.cwd,
						"--no-focus",
					])
				).stdout,
				"herdr pane split",
			);
			const pane = (created.pane as Record<string, unknown> | undefined) ?? created;
			const paneId = String(pane.pane_id ?? "");
			const terminalId = String(pane.terminal_id ?? "");
			if (!paneId || !terminalId) throw new Error("HerdR split did not return pane identity");
			const ownerToken = randomUUID();
			const partialIdentity: Record<string, string> = { sourcePaneId, ownerToken };
			const pending: LauncherHandle = {
				kind: "herdr",
				childId: spec.childId,
				paneId,
				terminalId,
				socketPath,
				identity: partialIdentity,
			};
			const command = `exec env ${shellCommand(spec.interactiveArgv, { ...spec.env, PI_TEAMS_LAUNCH_OWNER: ownerToken })}`;
			try {
				// HerdR joins COMMAND arguments into shell input; preserve quoting as one command.
				await run(["pane", "run", paneId, command]);
				const owned = await waitForOwnedProcess(paneId, terminalId, (pid, startTime) => {
					if (pending.pid !== undefined && pending.pid !== pid)
						throw new Error("HerdR process identity changed during startup");
					pending.pid = pid;
					partialIdentity.foregroundProcessGroupId = String(pid);
					if (startTime) partialIdentity.startTime = startTime;
				});
				const identity = {
					...partialIdentity,
					paneId,
					terminalId,
					sourcePaneId,
					foregroundProcessGroupId: String(owned.foregroundProcessGroupId),
					startTime: owned.startTime,
				};
				return { kind: "herdr", childId: spec.childId, paneId, terminalId, socketPath, pid: owned.pid, identity };
			} catch (error) {
				const cleanupComplete = await closeHerdPaneIfOwned(run, paneId, terminalId, readProcessInfo).catch(() => false);
				if (!cleanupComplete)
					throw new ProcessLaunchCleanupPendingError(
						"HerdR pane cleanup remains unverified.",
						{ cause: error },
						pending,
					);
				throw error;
			}
		},
		async alive(handle) {
			validateHandle(handle, "herdr");
			const identity = handle.identity;
			const commandSocketPath = handle.socketPath;
			if (
				!handle.paneId ||
				!handle.terminalId ||
				!handle.pid ||
				!identity?.startTime ||
				!identity.foregroundProcessGroupId ||
				handle.pid !== Number(identity.foregroundProcessGroupId)
			) {
				throw new Error("Incomplete HerdR launcher handle");
			}
			if (!commandSocketPath || !isAbsolute(commandSocketPath)) return undefined;
			try {
				const pane = await readPane(handle.paneId, commandSocketPath);
				if (pane.terminal_id !== handle.terminalId || pane.pane_id !== handle.paneId) return false;
				const startTime = await readProcessStart(runner, handle.pid);
				if (startTime === undefined) return processExists(handle.pid) === false ? false : undefined;
				if (startTime !== identity.startTime) return false;
				// Pi rewrites argv/environment in the OS process title; keep durable kernel/terminal identity.
				const info = await readProcessInfo(handle.paneId, commandSocketPath);
				return (
					String(info.foregroundProcessGroupId) === identity.foregroundProcessGroupId &&
					info.processes.some((entry) => entry.pid === handle.pid)
				);
			} catch (error) {
				if (isMissingHerdPane(error)) return false;
				return undefined;
			}
		},
		async cleanupExited(handle) {
			validateHandle(handle, "herdr");
			// Exit-only proof needs the recorded group, not a successful startup start-time probe.
			const identity = handle.identity;
			const paneId = handle.paneId;
			const terminalId = handle.terminalId;
			const pid = handle.pid;
			const foregroundProcessGroupId = Number(identity?.foregroundProcessGroupId);
			const commandSocketPath = handle.socketPath;
			if (
				!paneId ||
				!terminalId ||
				!pid ||
				!commandSocketPath ||
				!isAbsolute(commandSocketPath) ||
				!Number.isSafeInteger(foregroundProcessGroupId) ||
				foregroundProcessGroupId <= 0 ||
				foregroundProcessGroupId !== pid
			) {
				throw new Error("Incomplete HerdR launcher handle");
			}
			if (processExists(pid) !== false || processGroupExists(foregroundProcessGroupId) !== false) return false;
			let paneConfirmedExists = false;
			try {
				const pane = await readPane(paneId, commandSocketPath);
				if (pane.pane_id !== paneId || pane.terminal_id !== terminalId) return false;
				paneConfirmedExists = true;
				if ((await readProcessInfo(paneId, commandSocketPath)).processes.length !== 0) return false;
				const closed = await closeHerdPaneIfOwned(
					(args) => run(args, commandSocketPath),
					paneId,
					terminalId,
					(currentPaneId) => readProcessInfo(currentPaneId, commandSocketPath),
				);
				if (closed) return true;
				await readPane(paneId, commandSocketPath);
				return false;
			} catch (error) {
				if (!isMissingHerdPane(error)) return false;
				if (!paneConfirmedExists) return true;
				try {
					await readPane(paneId, commandSocketPath);
					return false;
				} catch (recheckError) {
					return isMissingHerdPane(recheckError);
				}
			}
		},
		async terminate(handle) {
			validateHandle(handle, "herdr");
			if ((await this.alive(handle)) === true) {
				try {
					const identity = handle.identity;
					const paneId = handle.paneId;
					const pane = paneId ? await readPane(paneId, handle.socketPath) : undefined;
					if (paneId && identity?.startTime && pane?.pane_id === paneId && pane.terminal_id === handle.terminalId) {
						const startTime = await readProcessStart(runner, handle.pid as number);
						const info = await readProcessInfo(paneId, handle.socketPath);
						if (
							startTime === identity.startTime &&
							String(info.foregroundProcessGroupId) === identity.foregroundProcessGroupId &&
							info.processes.some((entry) => entry.pid === handle.pid)
						) {
							await run(["pane", "close", paneId], handle.socketPath);
							return;
						}
					}
				} catch (error) {
					if (!isMissingHerdPane(error)) throw error;
					if (await this.cleanupExited(handle)) return;
				}
			}
			if (await this.cleanupExited(handle)) return;
			throw new Error("Refusing to close an unverified HerdR pane");
		},
		async attach(handle) {
			validateHandle(handle, "herdr");
			const sourcePaneId = handle.identity?.sourcePaneId;
			const commandSocketPath = handle.socketPath;
			if (!commandSocketPath || !handle.paneId || !sourcePaneId || (await this.alive(handle)) !== true) {
				throw new Error("Cannot focus an unverified HerdR pane");
			}
			await focusNeighbor(handle, [sourcePaneId]);
		},
	};
	async function focusNeighbor(handle: LauncherHandle, sources: readonly string[]): Promise<void> {
		const paneId = handle.paneId;
		if (!paneId || !handle.socketPath) throw new Error("Incomplete HerdR focus identity");
		for (const source of sources) {
			if (source === paneId) continue;
			for (const direction of ["left", "right", "up", "down"] as const) {
				try {
					const payload = jsonResult<Record<string, unknown>>(
						(await run(["pane", "neighbor", "--pane", source, "--direction", direction], handle.socketPath)).stdout,
						"herdr pane neighbor",
					);
					const neighbor = payload.neighbor as Record<string, unknown> | undefined;
					if (neighbor?.pane_id !== source || neighbor.neighbor_pane_id !== paneId) continue;
					if ((await lifecycle.alive(handle)) !== true) throw new Error("HerdR pane identity changed before focus");
					await run(["pane", "focus", "--pane", source, "--direction", direction], handle.socketPath);
					return;
				} catch (error) {
					if (String(error).includes("identity changed")) throw error;
				}
			}
		}
		throw new Error("HerdR pane has no verified neighbor in its managed group");
	}
	return {
		...withTerminalPaneLayout(
			lifecycle,
			createHerdrPaneLayoutAdapter(runner, env),
			lifecycle.launch.bind(lifecycle),
			(handle, parent, peers) =>
				focusNeighbor(handle, [parent.paneId, ...peers.flatMap((peer) => (peer.paneId ? [peer.paneId] : []))]),
			async (handle) => {
				const alive = await lifecycle.alive(handle);
				if (alive !== false || !handle.pid || !handle.paneId || !handle.socketPath) return alive;
				if (processExists(handle.pid) !== false || processGroupExists(handle.pid) !== false) return false;
				try {
					const pane = await readPane(handle.paneId, handle.socketPath);
					return (
						pane.pane_id === handle.paneId &&
						pane.terminal_id === handle.terminalId &&
						(await readProcessInfo(handle.paneId, handle.socketPath)).processes.length === 0
					);
				} catch (error) {
					return isMissingHerdPane(error) ? false : undefined;
				}
			},
		),
		recoverForCleanup,
	};
}

class ConfirmedMissingTmuxPaneError extends Error {
	constructor(readonly serverPid: string) {
		super("tmux pane is absent from the verified server-wide pane listing");
	}
}

function tmuxLauncher(runner: LauncherCommandRunner, env: Record<string, string | undefined>): ProcessLauncher {
	const defaultSocketPath = env.TMUX?.split(",", 1)[0];
	const missingResource =
		/can't find pane|no such pane|pane.*not found|no server running|ENOENT|no such file or directory/i;
	const missingServer = /no server running|ENOENT|no such file or directory/i;
	const run = (args: readonly string[], socketPath = defaultSocketPath) =>
		runner.run("tmux", [...(socketPath ? ["-S", socketPath] : []), ...args], { env: { ...process.env, ...env } });
	const paneIdentity = async (
		paneId: string,
		socketPath?: string,
		observe?: (identity: Omit<TmuxPaneIdentity, "startCommand">) => void,
	): Promise<TmuxPaneIdentity> => {
		const result = await run(["display-message", "-p", "-t", paneId, "#{pane_id} #{pane_pid} #{pid}"], socketPath);

		const fields = (lastLine(result.stdout) ?? "").split(/\s+/);
		const [actualPaneId, panePid, serverPid] = fields;
		if (fields.length === 3 && actualPaneId && panePid && serverPid)
			observe?.({ paneId: actualPaneId, panePid, serverPid });
		const command = (
			await run(["display-message", "-p", "-t", paneId, "#{pane_start_command}"], socketPath)
		).stdout.replace(/\r?\n$/, "");
		if (fields.length !== 3 || !actualPaneId || !panePid || !serverPid || !command) {
			// tmux 3.6a returns exit 0 and only #{pid} for a missing -t pane.
			// A malformed identity alone is not absence: prove it against the whole server.
			const before = lastLine((await run(["display-message", "-p", "#{pid}"], socketPath)).stdout);
			const listing = await run(["list-panes", "-a", "-F", "#{pane_id}"], socketPath);
			const after = lastLine((await run(["display-message", "-p", "#{pid}"], socketPath)).stdout);
			if (before && before === after && !listing.stdout.trim().split(/\s+/).includes(paneId))
				throw new ConfirmedMissingTmuxPaneError(before);
			throw new Error("tmux returned incomplete pane identity");
		}
		return { paneId: actualPaneId, panePid, serverPid, startCommand: command };
	};
	async function recoverForCleanup(handle: LauncherHandle): Promise<LauncherHandle | undefined> {
		validateHandle(handle, "tmux");
		const { paneId, socketPath, identity } = handle;
		if (!paneId || !socketPath || !isAbsolute(socketPath) || !identity?.ownerToken || !identity.serverPid)
			return undefined;
		if (!Number.isSafeInteger(Number(identity.serverPid)) || Number(identity.serverPid) <= 0) return undefined;
		if (identity.paneId !== undefined && identity.paneId !== paneId) return undefined;
		const ownerToken = identity.ownerToken;
		const matches = (current: TmuxPaneIdentity) =>
			current.paneId === paneId &&
			current.serverPid === identity.serverPid &&
			current.startCommand.includes(ownerToken) &&
			Number.isSafeInteger(Number(current.panePid)) &&
			Number(current.panePid) > 0 &&
			(handle.pid === undefined || handle.pid === Number(current.panePid)) &&
			(identity.panePid === undefined || identity.panePid === current.panePid);
		try {
			const current = await paneIdentity(paneId, socketPath);
			if (!matches(current)) return undefined;
			const recheck = await paneIdentity(paneId, socketPath);
			if (!matches(recheck) || recheck.panePid !== current.panePid) return undefined;
			return { ...handle, pid: Number(current.panePid), identity: { ...identity, paneId, panePid: current.panePid } };
		} catch {
			return undefined;
		}
	}
	const lifecycle: TerminalLauncher = {
		kind: "tmux",
		async available() {
			if (!defaultSocketPath || !isAbsolute(defaultSocketPath)) return false;
			try {
				// A server-backed pane query also proves the tmux CLI is executable.
				await run(["display-message", "-p", "#{pane_id}"]);
				return true;
			} catch {
				return false;
			}
		},
		async launch(spec, plan) {
			if (!defaultSocketPath || !isAbsolute(defaultSocketPath)) throw new Error("tmux socket path is unavailable");
			const ownerToken = randomUUID();
			const command = shellCommand(spec.interactiveArgv, { ...spec.env, PI_TEAMS_LAUNCH_OWNER: ownerToken });
			const result = await run(
				[
					"split-window",
					plan.direction === "right" ? "-h" : "-v",
					"-d",
					"-l",
					"50%",
					"-t",
					plan.targetPaneId,
					"-P",
					"-F",
					"#{pane_id}",
					"-c",
					spec.cwd,
					command,
				],
				defaultSocketPath,
			);
			const paneId = lastLine(result.stdout);
			if (!paneId) throw new Error("tmux split-window returned no pane id");
			const partialIdentity: Record<string, string> = {
				paneId,
				ownerToken,
				serverPid: String(jsonResult<Record<string, unknown>>(plan.parent.identity, "tmux parent identity").serverPid),
			};
			const pending: LauncherHandle = {
				kind: "tmux",
				childId: spec.childId,
				paneId,
				socketPath: defaultSocketPath,
				identity: partialIdentity,
			};
			try {
				const current = await paneIdentity(paneId, defaultSocketPath, (observed) => {
					if (observed.paneId !== paneId || observed.serverPid !== partialIdentity.serverPid) return;
					const pid = Number(observed.panePid);
					if (!Number.isSafeInteger(pid) || pid <= 0) return;
					pending.pid = pid;
					partialIdentity.panePid = observed.panePid;
				});
				if (!current.startCommand.includes(ownerToken)) throw new Error("tmux child identity could not be established");
				const identity = { paneId: current.paneId, panePid: current.panePid, serverPid: current.serverPid, ownerToken };
				return {
					kind: "tmux",
					childId: spec.childId,
					paneId,
					socketPath: defaultSocketPath,
					pid: Number(current.panePid),
					identity,
				};
			} catch (error) {
				let cleanupComplete = false;
				try {
					const current = await paneIdentity(paneId, defaultSocketPath);
					if (current.paneId === paneId && current.startCommand.includes(ownerToken)) {
						await run(["kill-pane", "-t", paneId], defaultSocketPath);
						cleanupComplete = true;
					}
				} catch (cleanupError) {
					cleanupComplete =
						cleanupError instanceof ConfirmedMissingTmuxPaneError
							? cleanupError.serverPid ===
								jsonResult<Record<string, unknown>>(plan.parent.identity, "tmux parent identity").serverPid
							: missingResource.test(errorText(cleanupError));
				}
				if (!cleanupComplete)
					throw new ProcessLaunchCleanupPendingError(
						"tmux pane cleanup remains unverified.",
						{ cause: error },
						pending,
					);
				throw error;
			}
		},
		async alive(handle) {
			const identity = handle.identity;
			const socketPath = handle.socketPath;
			if (
				!handle.paneId ||
				!handle.pid ||
				!socketPath ||
				!isAbsolute(socketPath) ||
				!identity?.ownerToken ||
				Number(identity.panePid) !== handle.pid
			)
				throw new Error("Incomplete tmux launcher handle");
			try {
				const current = await paneIdentity(handle.paneId, socketPath);
				return (
					current.startCommand.includes(identity.ownerToken) &&
					current.paneId === identity.paneId &&
					current.panePid === identity.panePid &&
					current.serverPid === identity.serverPid
				);
			} catch (error) {
				if (error instanceof ConfirmedMissingTmuxPaneError || missingResource.test(errorText(error))) return false;
				return undefined;
			}
		},
		async cleanupExited(handle) {
			validateHandle(handle, "tmux");
			const paneId = handle.paneId;
			const identity = handle.identity;
			const pid = handle.pid;
			const socketPath = handle.socketPath;
			const serverPid = Number(identity?.serverPid);
			if (
				!paneId ||
				!pid ||
				!socketPath ||
				!isAbsolute(socketPath) ||
				!identity?.ownerToken ||
				Number(identity.panePid) !== pid ||
				!Number.isSafeInteger(serverPid) ||
				serverPid <= 0
			)
				throw new Error("Incomplete tmux launcher handle");
			if (processExists(pid) !== false || processGroupExists(pid) !== false) return false;
			const ownerToken = identity.ownerToken;
			const matchesOwned = (current: TmuxPaneIdentity) =>
				current.paneId === paneId &&
				current.panePid === identity.panePid &&
				current.serverPid === identity.serverPid &&
				current.startCommand.includes(ownerToken);
			try {
				if (!matchesOwned(await paneIdentity(paneId, socketPath))) return false;
				if (!matchesOwned(await paneIdentity(paneId, socketPath))) return false;
				await run(["kill-pane", "-t", paneId], socketPath);
				return true;
			} catch (error) {
				if (error instanceof ConfirmedMissingTmuxPaneError) return error.serverPid === identity.serverPid;
				const message = errorText(error);
				if (!missingResource.test(message)) return false;
				if (missingServer.test(message)) return processExists(serverPid) === false;
				try {
					const currentServerPid = lastLine((await run(["display-message", "-p", "#{pid}"], socketPath)).stdout);
					return currentServerPid === identity.serverPid;
				} catch (serverError) {
					return missingServer.test(errorText(serverError)) && processExists(serverPid) === false;
				}
			}
		},
		async terminate(handle) {
			validateHandle(handle, "tmux");
			const paneId = handle.paneId;
			if (!paneId) throw new Error("Incomplete tmux launcher handle");
			if ((await this.alive(handle)) === true) {
				try {
					await run(["kill-pane", "-t", paneId], handle.socketPath);
					return;
				} catch (error) {
					if (!missingResource.test(errorText(error))) throw error;
				}
			}
			if (await this.cleanupExited(handle)) return;
			throw new Error("Refusing to kill an unverified tmux pane");
		},
		async attach(handle) {
			validateHandle(handle, "tmux");
			const paneId = handle.paneId;
			if (!paneId) throw new Error("Incomplete tmux launcher handle");
			if (!env.TMUX || (await this.alive(handle)) !== true)
				throw new Error("Cannot focus a tmux pane without a verified attached client");
			const socketPath = handle.socketPath;
			if (defaultSocketPath !== socketPath)
				throw new Error("The current tmux client is connected to a different server");
			const session = lastLine(
				(await run(["display-message", "-p", "-t", paneId, "#{session_id}"], socketPath)).stdout,
			);
			if (!session) throw new Error("tmux pane has no focusable session");
			await run(["switch-client", "-t", session], socketPath);
			await run(["select-pane", "-t", paneId], socketPath);
		},
	};
	return {
		...withTerminalPaneLayout(lifecycle, createTmuxPaneLayoutAdapter(runner, env), lifecycle.launch.bind(lifecycle)),
		recoverForCleanup,
	};
}

function unixHeadlessLauncher(runner: LauncherCommandRunner, spawnProcess: typeof spawn): ProcessLauncher {
	return {
		kind: "headless",
		async available() {
			return process.platform !== "win32";
		},
		async launch(spec) {
			if (process.platform === "win32") throw new Error("Headless process launcher is unsupported on Windows");
			mkdirSync(spec.runDir, { recursive: true });
			const ownerToken = randomUUID();
			const env = { ...process.env, ...spec.env, PI_TEAMS_LAUNCH_OWNER: ownerToken };
			const logPath = join(spec.runDir, "child.log");
			const logFd = openSync(logPath, "a", 0o600);
			let child: ChildProcess;
			try {
				fchmodSync(logFd, 0o600);
				child = spawnProcess(spec.headlessCommand, spec.headlessArgv, {
					cwd: spec.cwd,
					env,
					detached: true,
					stdio: ["ignore", logFd, logFd],
				});
			} finally {
				closeSync(logFd);
			}
			const { promise, resolve, reject } = Promise.withResolvers<void>();
			child.once("spawn", resolve);
			child.once("error", reject);
			await promise;
			const pid = child.pid;
			if (!pid) throw new Error("Headless child failed to start");
			child.unref();
			let startTime: string | undefined;
			try {
				startTime = await readProcessStart(runner, pid);
				if (!startTime || (await processHasOwner(runner, pid, ownerToken)) !== true) {
					throw new Error(`Unable to establish headless child identity; inspect ${logPath}`);
				}
				return { kind: "headless", childId: spec.childId, pid, identity: { startTime, ownerToken } };
			} catch (error) {
				let cleanupComplete = false;
				let cleanupError: unknown;
				try {
					process.kill(-pid, "SIGTERM");
				} catch (signalError) {
					if ((signalError as NodeJS.ErrnoException).code !== "ESRCH") cleanupError = signalError;
				}
				if (cleanupError === undefined) {
					const deadline = Date.now() + 5_000;
					while (Date.now() < deadline) {
						if (processExists(pid) === false && processGroupExists(pid) === false) {
							cleanupComplete = true;
							break;
						}
						await delay(25);
					}
				}
				if (!cleanupComplete)
					throw new ProcessLaunchCleanupPendingError(
						"Headless process-group cleanup remains unverified.",
						{
							cause: cleanupError ?? error,
						},
						{
							kind: "headless",
							childId: spec.childId,
							pid,
							identity: { ownerToken, ...(startTime ? { startTime } : {}) },
						},
					);
				throw error;
			}
		},
		async recoverForCleanup(handle) {
			// Only a complete, freshly reverified birth/owner identity may cross the recovery boundary.
			return (await this.alive(handle).catch(() => undefined)) === true ? structuredClone(handle) : undefined;
		},
		async alive(handle) {
			validateHandle(handle, "headless");
			if (!handle.pid || !handle.identity?.startTime || !handle.identity.ownerToken)
				throw new Error("Incomplete headless launcher handle");
			const startTime = await readProcessStart(runner, handle.pid);
			if (startTime === undefined) return processExists(handle.pid) === false ? false : undefined;
			if (startTime !== handle.identity.startTime) return false;
			return processHasOwner(runner, handle.pid, handle.identity.ownerToken);
		},
		async cleanupExited(handle) {
			validateHandle(handle, "headless");
			if (!handle.pid || !handle.identity?.ownerToken) throw new Error("Incomplete headless launcher handle");
			return processExists(handle.pid) === false && processGroupExists(handle.pid) === false;
		},
		async terminate(handle) {
			validateHandle(handle, "headless");
			if (!handle.pid) throw new Error("Incomplete headless launcher handle");
			if ((await this.alive(handle)) === true) {
				try {
					process.kill(-handle.pid, "SIGTERM");
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
				}
				const deadline = Date.now() + 5_000;
				while (Date.now() < deadline) {
					if (await this.cleanupExited(handle)) return;
					await delay(25);
				}
				throw new Error("Timed out confirming the owned headless process exited");
			}
			if (await this.cleanupExited(handle)) return;
			throw new Error("Refusing to signal an unverified headless process");
		},
		async forceKill(handle) {
			validateHandle(handle, "headless");
			if (!handle.pid || !handle.identity?.startTime || !handle.identity.ownerToken)
				throw new Error("Incomplete headless launcher handle");
			// Ownership re-check before the forced signal: a recycled or foreign PID
			// must never receive SIGKILL — and the gate fails CLOSED: a missing probe
			// (broken ps) is a refusal, not permission, so unverifiable cleanup stays
			// visible instead of signaling on stale identity.
			const startTime = await readProcessStart(runner, handle.pid);
			if (startTime === undefined) throw new Error("Refusing to force-kill: process identity could not be re-verified");
			if (startTime !== handle.identity.startTime)
				throw new Error("Refusing to force-kill: process start time no longer matches the owned child");
			try {
				process.kill(-handle.pid, "SIGKILL");
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
			}
			const deadline = Date.now() + 5_000;
			while (Date.now() < deadline) {
				if (await this.cleanupExited(handle)) return;
				await delay(25);
			}
			throw new Error("Timed out confirming the forced headless process-group exit");
		},
	};
}

function windowsHeadlessLauncher(runner: LauncherCommandRunner, spawnProcess: typeof spawn): ProcessLauncher {
	return {
		kind: "headless",
		async available() {
			// Native Windows is supported: named-pipe control endpoints (child-endpoint)
			// carry the authenticated transport, and the CIM/taskkill lifecycle below
			// verifies the same OS-child ownership contract as the Unix launcher.
			return true;
		},
		async launch(spec) {
			mkdirSync(spec.runDir, { recursive: true });
			const ownerToken = randomUUID();
			// Windows cannot read another process's environment (no ps eww equivalent),
			// but CommandLine is queryable via CIM: ownership rides in argv. The child
			// ignores trailing argv — bootstrap is PI_TEAMS_BOOTSTRAP/env-driven and its
			// direct-entry check reads only argv[1] — and the env token stays set for
			// symmetry with the Unix launcher.
			const env = { ...process.env, ...spec.env, PI_TEAMS_LAUNCH_OWNER: ownerToken };
			const logPath = join(spec.runDir, "child.log");
			const logFd = openSync(logPath, "a", 0o600);
			let child: ChildProcess;
			try {
				fchmodSync(logFd, 0o600);
				// No detached: Windows has no process groups; taskkill /T owns the tree
				// at teardown instead of negative-PID signals.
				child = spawnProcess(spec.headlessCommand, [...spec.headlessArgv, "--launch-owner", ownerToken], {
					cwd: spec.cwd,
					env,
					stdio: ["ignore", logFd, logFd],
				});
			} finally {
				closeSync(logFd);
			}
			const { promise, resolve, reject } = Promise.withResolvers<void>();
			child.once("spawn", resolve);
			child.once("error", reject);
			await promise;
			const pid = child.pid;
			if (!pid) throw new Error("Headless child failed to start");
			child.unref();
			let creationDate: string | undefined;
			try {
				const probed = await readWindowsProcessIdentity(runner, pid);
				creationDate = probed?.creationDate;
				if (probed?.commandLine?.includes(ownerToken) !== true) {
					throw new Error(
						`Unable to establish headless child identity; inspect ${logPath} (${childLogExcerpt(logPath)})`,
					);
				}
				return {
					kind: "headless",
					childId: spec.childId,
					pid,
					identity: { creationDate: probed.creationDate, ownerToken },
				};
			} catch (error) {
				let cleanupComplete = false;
				let cleanupError: unknown;
				try {
					await runner.run("taskkill", ["/PID", String(pid), "/T"]);
				} catch (taskkillError) {
					// taskkill exits 128 for an already-gone PID (its ESRCH equivalent); only
					// other failures block the verified-exit poll below.
					if (!taskkillMissesPid(taskkillError)) cleanupError = taskkillError;
				}
				if (cleanupError === undefined) {
					const deadline = Date.now() + 5_000;
					while (Date.now() < deadline) {
						if (processExists(pid) === false) {
							cleanupComplete = true;
							break;
						}
						await delay(25);
					}
				}
				if (!cleanupComplete)
					throw new ProcessLaunchCleanupPendingError(
						"Headless process cleanup remains unverified.",
						{
							cause: cleanupError ?? error,
						},
						{
							kind: "headless",
							childId: spec.childId,
							pid,
							identity: { ownerToken, ...(creationDate ? { creationDate } : {}) },
						},
					);
				throw error;
			}
		},
		async recoverForCleanup(handle) {
			// Only a complete, freshly reverified birth/owner identity may cross the recovery boundary.
			return (await this.alive(handle).catch(() => undefined)) === true ? structuredClone(handle) : undefined;
		},
		async alive(handle) {
			validateHandle(handle, "headless");
			if (!handle.pid || !handle.identity?.creationDate || !handle.identity.ownerToken)
				throw new Error("Incomplete headless launcher handle");
			const probed = await readWindowsProcessIdentity(runner, handle.pid);
			if (probed === undefined) return processExists(handle.pid) === false ? false : undefined;
			if (probed.creationDate !== handle.identity.creationDate) return false;
			return probed.commandLine?.includes(handle.identity.ownerToken) === true;
		},
		async cleanupExited(handle) {
			validateHandle(handle, "headless");
			if (!handle.pid || !handle.identity?.ownerToken) throw new Error("Incomplete headless launcher handle");
			// No process groups on Windows; the owned tree is torn down via taskkill
			// /T, so a verified-gone root PID is the full exit proof available here.
			return processExists(handle.pid) === false;
		},
		async terminate(handle) {
			validateHandle(handle, "headless");
			if (!handle.pid) throw new Error("Incomplete headless launcher handle");
			// alive() re-verifies CreationDate and the command-line owner token right
			// before signaling; a recycled or foreign PID is never taskkilled.
			if ((await this.alive(handle)) === true) {
				// Windows console children have no graceful signal delivery: taskkill /T
				// without /F only posts WM_CLOSE, which they ignore — taskkill then exits
				// non-zero ("can only be terminated forcefully") and backend dispose flows,
				// which do not escalate on their own, would leak idle children until parent
				// exit. Their cooperative path is the RPC abort/shutdown the backend invokes
				// before terminate(); this launcher keeps its own contract — verified exit or
				// visible failure — by escalating exactly once to /T /F. forceKill remains
				// the identity-strict budget path with its own fresh ownership probe.
				let exitConfirmed = false;
				try {
					await runner.run("taskkill", ["/PID", String(handle.pid), "/T"]);
					exitConfirmed = await pollVerifiedExit(this, handle);
				} catch (error) {
					// Exit code 128 is taskkill's "process not found" (its ESRCH): the child
					// may have exited on its own, so only the exit poll decides. Any other
					// failure means the child was never signaled — escalate immediately
					// instead of burning the grace window watching it live.
					if (taskkillMissesPid(error)) exitConfirmed = await pollVerifiedExit(this, handle);
				}
				if (!exitConfirmed) {
					let escalationError: unknown;
					try {
						await runner.run("taskkill", ["/PID", String(handle.pid), "/T", "/F"]);
					} catch (error) {
						// The PID may already be gone (128): the poll below decides success;
						// other failures stay attached to the final timeout, never swallowed.
						if (!taskkillMissesPid(error)) escalationError = error;
					}
					// Even a refused /F gets the poll's final word: the tree may have died
					// from the graceful round, and success is claimed only on verified exit.
					exitConfirmed = await pollVerifiedExit(this, handle);
					if (!exitConfirmed)
						throw new Error("Timed out confirming the owned headless process exited", {
							...(escalationError ? { cause: escalationError } : {}),
						});
				}
				return;
			}
			if (await this.cleanupExited(handle)) return;
			throw new Error("Refusing to signal an unverified headless process");
		},
		async forceKill(handle) {
			validateHandle(handle, "headless");
			if (!handle.pid || !handle.identity?.creationDate || !handle.identity.ownerToken)
				throw new Error("Incomplete headless launcher handle");
			// Ownership re-check before the forced kill: a recycled or foreign PID must
			// never receive taskkill /F — and the gate fails CLOSED: a missing CIM probe
			// is a refusal, not permission, so unverifiable cleanup stays visible instead
			// of signaling on stale identity.
			const probed = await readWindowsProcessIdentity(runner, handle.pid);
			if (probed === undefined) throw new Error("Refusing to force-kill: process identity could not be re-verified");
			if (probed.creationDate !== handle.identity.creationDate)
				throw new Error("Refusing to force-kill: process identity (CreationDate) no longer matches the owned child");
			try {
				await runner.run("taskkill", ["/PID", String(handle.pid), "/T", "/F"]);
			} catch (error) {
				if (!taskkillMissesPid(error)) throw error;
			}
			const deadline = Date.now() + 5_000;
			while (Date.now() < deadline) {
				if (await this.cleanupExited(handle)) return;
				await delay(25);
			}
			throw new Error("Timed out confirming the forced headless process exit");
		},
	};
}

export type ProcessBirthProbe = { state: "live"; birthId: string } | { state: "dead" } | { state: "unknown" };

/** Read-only same-host instance identity for session leases; never signals or adopts a process. */
export async function probeProcessBirth(
	pid: number,
	options: {
		runner?: LauncherCommandRunner;
		platform?: NodeJS.Platform;
		isAlive?: (pid: number) => boolean | undefined;
	} = {},
): Promise<ProcessBirthProbe> {
	if (!Number.isSafeInteger(pid) || pid <= 0) throw new TypeError("Invalid process identity PID");
	const alive = (options.isAlive ?? processExists)(pid);
	if (alive === false) return { state: "dead" };
	if (alive !== true) return { state: "unknown" };
	const platform = options.platform ?? process.platform;
	// A cold PowerShell/CIM startup can exceed the POSIX probe budget.
	const runner = options.runner ?? createDefaultCommandRunner(platform === "win32" ? 5_000 : 1_000);
	if (platform === "win32") {
		const identity = await readWindowsProcessIdentity(runner, pid);
		if (!identity) return { state: "unknown" };
		const epoch = /^\/Date\((-?\d+)\)\/$/.exec(identity.creationDate);
		const milliseconds = epoch
			? Number(epoch[1])
			: /(?:Z|[+-]\d\d:\d\d)$/.test(identity.creationDate)
				? Date.parse(identity.creationDate)
				: NaN;
		return Number.isFinite(milliseconds)
			? { state: "live", birthId: `win32-utc:${milliseconds}` }
			: { state: "unknown" };
	}
	const stableRunner: LauncherCommandRunner = {
		run: (command, args, settings) =>
			runner.run(command, args, {
				...settings,
				env: { ...process.env, ...settings?.env, LC_ALL: "C", TZ: "UTC" },
			}),
	};
	const started = await readProcessStart(stableRunner, pid);
	return started ? { state: "live", birthId: `posix-utc:${started}` } : { state: "unknown" };
}

export function createProcessLaunchers(options: ProcessLauncherOptions = {}): readonly ProcessLauncher[] {
	const runner = options.runner ?? createDefaultCommandRunner();
	const env = options.env ?? process.env;
	// The platform option lets tests drive the Windows lifecycle on any host;
	// production always follows process.platform.
	const headless =
		(options.platform ?? process.platform) === "win32"
			? windowsHeadlessLauncher(runner, options.spawnProcess ?? spawn)
			: unixHeadlessLauncher(runner, options.spawnProcess ?? spawn);
	return [herdrLauncher(runner, env), tmuxLauncher(runner, env), headless];
}
