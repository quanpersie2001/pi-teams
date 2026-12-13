import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentBackendHandle, AgentLaunchInput } from "../../extension-src/pi-teams/domain/backend.js";
import type { ChildState } from "../../extension-src/pi-teams/domain/child-protocol.js";
import type { LauncherHandle, ProcessLauncher } from "../../extension-src/pi-teams/domain/process-launcher.js";
import { ChildRpcClient } from "../../extension-src/pi-teams/pi/child-rpc-client.js";
import { ProcessAgentExecutionBackend } from "../../extension-src/pi-teams/pi/process-backend.js";
import { readTranscriptItems } from "../../extension-src/pi-teams/pi/session-jsonl.js";

const roots: string[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface BackendRunRecord {
	child?: unknown;
	history?: { focusState?: Record<string, unknown> };
	status: { result?: string; sessionFile?: string };
	listeners: Set<unknown>;
}
interface BackendInternals {
	runs: Map<string, BackendRunRecord>;
	attachedRuns: Set<BackendRunRecord>;
	children: Map<string, Record<string, unknown>>;
	closedTranscripts: Map<string, unknown>;
	pendingLaunches: Map<string, unknown>;
	pendingChildren: Set<string>;
}

function backendInternals(backend: ProcessAgentExecutionBackend): BackendInternals {
	return backend as unknown as BackendInternals;
}

function launchInput(runId: string, cwd: string): AgentLaunchInput {
	return {
		runId,
		type: "retention-test",
		description: "backend retention fixture",
		prompt: `return ${runId}`,
		systemPrompt: "",
		promptMode: "append",
		tools: [],
		cwd,
		configCwd: cwd,
		background: true,
	};
}

interface RetentionHarness {
	backend: ProcessAgentExecutionBackend;
	cwd: string;
	stateForRun(runId: string): ChildState;
	settle(runId: string, result?: string): void;
	presentationHandles: Map<string, LauncherHandle>;
}

function retentionHarness(
	options: { holdRunIds?: readonly string[]; failPrompt?: string; allowFailureCleanup?: boolean } = {},
): RetentionHarness {
	const root = mkdtempSync(join(tmpdir(), "backend-retention-"));
	roots.push(root);
	const cwd = join(root, "project");
	mkdirSync(cwd, { recursive: true });
	const states = new Map<string, ChildState>();
	const bootstrapBySocket = new Map<string, { sessionFile: string; childId: string }>();
	const socketByRun = new Map<string, string>();
	const exits = new Set<string>();
	const held = new Set(options.holdRunIds ?? []);
	const panes = new Map<string, LauncherHandle>();
	let nextPid = 20_000;
	let nextPane = 0;

	const native: ProcessLauncher = {
		kind: "headless",
		available: async () => true,
		async launch(spec) {
			const bootstrap = JSON.parse(readFileSync(spec.env.PI_TEAMS_BOOTSTRAP as string, "utf8")) as {
				childId: string;
				socketPath: string;
				sessionFile?: string;
			};
			const sessionFile = bootstrap.sessionFile ?? join(spec.runDir, "session.jsonl");
			if (!existsSync(sessionFile)) writeFileSync(sessionFile, "", "utf8");
			const items = readTranscriptItems(dirname(sessionFile), basename(sessionFile).replace(/\.jsonl$/, ""));
			const pid = nextPid++;
			states.set(bootstrap.socketPath, {
				childId: bootstrap.childId,
				pid,
				sessionFile,
				execution: "idle",
				transcript: {
					items,
					cursor: items.length,
					offset: 0,
					truncated: false,
				},
				seq: 1,
				focus: {
					cwd,
					thinking: "off",
					model: { provider: "fixture", id: "model", name: "Fixture model" },
					capabilities: { models: [], thinking: [], commands: [] },
				},
			});
			bootstrapBySocket.set(bootstrap.socketPath, { sessionFile, childId: bootstrap.childId });
			return { kind: "headless", childId: bootstrap.childId, pid };
		},
		alive: async (handle) => !exits.has(handle.childId),
		cleanupExited: async (handle) => exits.has(handle.childId),
		async terminate(handle) {
			if (options.failPrompt && !options.allowFailureCleanup && !exits.has(handle.childId))
				throw new Error("fixture cannot verify cleanup");
			exits.add(handle.childId);
		},
	};
	const presentation: ProcessLauncher = {
		kind: "tmux",
		available: async () => true,
		async launch(spec) {
			const handle: LauncherHandle = {
				kind: "tmux",
				childId: spec.childId,
				paneId: `%retention-${nextPane++}`,
			};
			panes.set(handle.paneId ?? "", handle);
			return handle;
		},
		alive: async (handle) => panes.get(handle.paneId ?? "") === handle,
		cleanupExited: async (handle) => !panes.has(handle.paneId ?? ""),
		async terminate(handle) {
			panes.delete(handle.paneId ?? "");
		},
	};
	const backend = new ProcessAgentExecutionBackend({
		launcherHint: "tmux",
		launchers: [presentation, native],
		connectTimeoutMs: 100,
	});
	vi.spyOn(backend, "prepareModel").mockResolvedValue({ model: "fixture/model" });
	vi.spyOn(ChildRpcClient.prototype, "connect").mockImplementation(function (this: ChildRpcClient) {
		const socketPath = (this as unknown as { socketPath: string }).socketPath;
		const state = states.get(socketPath);
		if (!state) return Promise.reject(new Error("missing fixture child state"));
		return Promise.resolve(structuredClone(state));
	});
	vi.spyOn(ChildRpcClient.prototype, "state").mockImplementation(async function (this: ChildRpcClient) {
		const socketPath = (this as unknown as { socketPath: string }).socketPath;
		const state = states.get(socketPath);
		if (!state) throw new Error("missing fixture child state");
		return structuredClone(state);
	});
	const settle = (runId: string, result = `result:${runId}`): void => {
		const socketPath = socketByRun.get(runId);
		if (!socketPath) throw new Error(`No fixture child for ${runId}`);
		const current = states.get(socketPath);
		const bootstrap = bootstrapBySocket.get(socketPath);
		if (!current || !bootstrap) throw new Error(`No fixture state for ${runId}`);
		const timestamp = new Date(1_700_000_000_000 + current.transcript.cursor).toISOString();
		appendFileSync(
			bootstrap.sessionFile,
			`${JSON.stringify({
				type: "message",
				timestamp,
				message: { role: "assistant", content: [{ type: "text", text: `transcript:${runId}` }], stopReason: "stop" },
			})}\n`,
			"utf8",
		);
		const items = readTranscriptItems(
			dirname(bootstrap.sessionFile),
			basename(bootstrap.sessionFile).replace(/\.jsonl$/, ""),
		);
		const settled: ChildState = {
			...current,
			execution: "idle",
			lastOutcome: { runId, status: "completed", result },
			transcript: {
				items: items.slice(-256),
				cursor: items.length,
				offset: Math.max(0, items.length - 256),
				truncated: items.length > 256,
			},
			seq: current.seq + 1,
		};
		delete settled.currentRunId;
		states.set(socketPath, settled);
	};
	vi.spyOn(ChildRpcClient.prototype, "prompt").mockImplementation(async function (this: ChildRpcClient, runId: string) {
		const socketPath = (this as unknown as { socketPath: string }).socketPath;
		const current = states.get(socketPath);
		if (!current) throw new Error("missing fixture child state");
		socketByRun.set(runId, socketPath);
		if (options.failPrompt === runId) throw new Error("fixture prompt transport failed");
		if (held.has(runId)) {
			states.set(socketPath, { ...current, execution: "running", currentRunId: runId, seq: current.seq + 1 });
			return;
		}
		settle(runId);
	});

	return {
		backend,
		cwd,
		stateForRun(runId) {
			const socketPath = socketByRun.get(runId);
			const state = socketPath && states.get(socketPath);
			if (!state) throw new Error(`No fixture state for ${runId}`);
			return state;
		},
		settle,
		presentationHandles: panes,
	};
}

function processHandle(runId: string): AgentBackendHandle {
	return { kind: "process", handle: runId };
}

describe("closed process backend retention", () => {
	it("compacts a disposed shared child while preserving each assignment's result and transcript access", async () => {
		const harness = retentionHarness({ holdRunIds: ["assignment-1"] });
		const { backend } = harness;
		const handle = await backend.launch(launchInput("assignment-1", harness.cwd));
		const internals = backendInternals(backend);
		const childId = harness.stateForRun("assignment-1").childId;
		const child = internals.children.get(childId) as unknown as {
			client: ChildRpcClient;
			snapshot?: ChildState;
			viewerHandle?: LauncherHandle;
			reconnectTimer?: NodeJS.Timeout;
			unlisten: unknown[];
			focusListeners: Set<unknown>;
			assignmentListeners: Set<unknown>;
			presentationListeners: Set<unknown>;
		};
		const listener = vi.fn();
		const focusListener = vi.fn();
		const assignmentListener = vi.fn();
		const presentationListener = vi.fn();
		const unsubscribeRun = backend.subscribe(handle, listener);
		const unsubscribeFocus = backend.subscribeFocus(handle, focusListener);
		const unsubscribeAssignments = backend.subscribeAssignments(handle, assignmentListener);
		const unsubscribePresentation = backend.subscribePresentation(handle, presentationListener);
		try {
			expect(await backend.hasViewer(handle)).toBe(true);
			expect(child.viewerHandle).toBeDefined();
			await expect(backend.dispose(handle)).rejects.toThrow(/running another run/);
			expect(() => backend.forgetRuns(["assignment-1"])).toThrow(/attached or unresolved/);
			expect(internals.children.size).toBe(1);
			expect(internals.runs.get("assignment-1")?.child).toBe(child);
			expect(internals.closedTranscripts.size).toBe(0);

			harness.settle("assignment-1");
			await backend.status(handle);
			const second = await backend.assign(handle, { runId: "assignment-2", prompt: "continue" });
			const third = await backend.assign(handle, { runId: "assignment-3", prompt: "continue again" });
			const transcript = await backend.readTranscript(third);
			expect(transcript.items.map((item) => item.text)).toEqual([
				"transcript:assignment-1",
				"transcript:assignment-2",
				"transcript:assignment-3",
			]);

			await backend.dispose(handle);
			expect(internals.children.size).toBe(0);
			expect(internals.attachedRuns.size).toBe(0);
			expect(internals.pendingChildren.size).toBe(0);
			expect(internals.closedTranscripts.size).toBe(1);
			for (const runId of ["assignment-1", "assignment-2", "assignment-3"]) {
				const run = internals.runs.get(runId);
				expect(run?.child).toBeUndefined();
				expect(run?.history?.focusState).not.toHaveProperty("transcript");
				expect(run?.listeners.size).toBe(0);
				expect(await backend.readTranscript(processHandle(runId))).toEqual(transcript);
			}
			expect(await backend.status(handle)).toMatchObject({ state: "completed", result: "result:assignment-1" });
			expect(await backend.status(second)).toMatchObject({ state: "completed", result: "result:assignment-2" });
			expect(await backend.status(third)).toMatchObject({ state: "completed", result: "result:assignment-3" });
			expect(await backend.readFocusState(handle)).toMatchObject({
				focus: { model: { provider: "fixture", id: "model" } },
				transcript: { items: [] },
			});
			expect(await backend.hasViewer(handle)).toBe(false);
			expect(await backend.attach(handle)).toBe(false);
			expect(backend.serializeHandle(handle)).toBeUndefined();
			expect(harness.presentationHandles.size).toBe(0);
			expect(child.viewerHandle).toBeUndefined();
			expect(child.snapshot).toBeUndefined();
			expect(child.reconnectTimer).toBeUndefined();
			expect(child.unlisten).toHaveLength(0);
			expect(child.focusListeners.size).toBe(0);
			expect(child.assignmentListeners.size).toBe(0);
			expect(child.presentationListeners.size).toBe(0);
			expect(backend.forgetRuns(["assignment-1", "assignment-2", "assignment-3"])).toBe(3);
			expect(internals.runs.size).toBe(0);
			expect(internals.closedTranscripts.size).toBe(0);
			expect(backend.forgetRuns(["assignment-1"])).toBe(0);
			const client = child.client as unknown as {
				socket?: unknown;
				listeners: Set<unknown>;
				connectionListeners: Set<unknown>;
			};
			expect(client.socket).toBeUndefined();
			expect(client.listeners.size).toBe(0);
			expect(client.connectionListeners.size).toBe(0);
		} finally {
			unsubscribeRun();
			unsubscribeFocus();
			unsubscribeAssignments();
			unsubscribePresentation();
		}
	});

	it("bounds transcript snapshots and lazily reloads each continuation from its original session prefix", async () => {
		const harness = retentionHarness();
		const { backend } = harness;
		const { cwd } = harness;
		let handle = await backend.launch(launchInput("continuation-1", cwd));
		const firstSessionFile = (await backend.status(handle)).sessionFile;
		if (!firstSessionFile) throw new Error("Fixture launch omitted its native session file");
		await backend.dispose(handle);

		const closedHandles = [handle];
		for (let index = 2; index <= 6; index++) {
			handle = await backend.resume({
				runId: `continuation-${index}`,
				sessionFile: firstSessionFile,
				prompt: `continue ${index}`,
				cwd,
				background: true,
			});
			closedHandles.push(handle);
			await backend.dispose(handle);
		}

		const internals = backendInternals(backend);
		expect(internals.closedTranscripts.size).toBe(4);
		expect(internals.children.size).toBe(0);
		expect(internals.attachedRuns.size).toBe(0);
		// Native display names are not filenames; unrelated siblings must never enter a fallback read.
		appendFileSync(firstSessionFile, `${JSON.stringify({ type: "session_info", name: "native display title" })}\n`);
		writeFileSync(
			join(dirname(firstSessionFile), "000-sibling.jsonl"),
			`${JSON.stringify({
				type: "message",
				message: { role: "assistant", content: "unrelated sibling" },
			})}\n`,
		);
		await expect(backend.readTranscript(closedHandles[0] as AgentBackendHandle)).resolves.toMatchObject({
			cursor: 1,
			items: [expect.objectContaining({ text: "transcript:continuation-1" })],
		});
		await expect(backend.readTranscript(closedHandles[1] as AgentBackendHandle)).resolves.toMatchObject({
			cursor: 2,
			items: [
				expect.objectContaining({ text: "transcript:continuation-1" }),
				expect.objectContaining({ text: "transcript:continuation-2" }),
			],
		});

		const separate = await backend.launch(launchInput("session-switch", cwd));
		await backend.dispose(separate);
		const switchedTranscript = await backend.readTranscript(separate);
		expect(switchedTranscript.items.map((item) => item.text)).toEqual(["transcript:session-switch"]);
		expect((await backend.status(closedHandles[0] as AgentBackendHandle)).result).toBe("result:continuation-1");

		rmSync(firstSessionFile);
		await expect(backend.readTranscript(closedHandles[0] as AgentBackendHandle)).rejects.toThrow(/collected/);
	});

	it("does not replace a recorded run identity or scan closed history on a new child", async () => {
		const harness = retentionHarness();
		const { backend } = harness;
		const first = await backend.launch(launchInput("recorded", harness.cwd));
		await backend.dispose(first);
		await expect(backend.launch(launchInput("recorded", harness.cwd))).rejects.toMatchObject({ code: "duplicate_run" });
		const internals = backendInternals(backend);
		const scan = vi.spyOn(internals.runs, "values").mockImplementation(() => {
			throw new Error("closed history scan");
		});
		try {
			const next = await backend.launch(launchInput("next", harness.cwd));
			await expect(backend.assign(next, { runId: "recorded", prompt: "duplicate" })).rejects.toMatchObject({
				code: "duplicate_run",
			});
			await backend.dispose(next);
			expect(internals.attachedRuns.size).toBe(0);
			expect((await backend.status(first)).result).toBe("result:recorded");
		} finally {
			scan.mockRestore();
		}
	});

	it("does not retain an attached run after a failed launch with verified cleanup", async () => {
		const harness = retentionHarness({ failPrompt: "failed-clean", allowFailureCleanup: true });
		await expect(harness.backend.launch(launchInput("failed-clean", harness.cwd))).rejects.toThrow(
			/fixture prompt transport failed/,
		);
		const internals = backendInternals(harness.backend);
		expect(internals.children.size).toBe(0);
		expect(internals.attachedRuns.size).toBe(0);
		expect(internals.runs.size).toBe(0);
		expect(internals.pendingLaunches.size).toBe(0);
	});

	it("retains uncertain launch receipts instead of compacting them as disposed history", async () => {
		const harness = retentionHarness({ failPrompt: "uncertain-run" });
		const backend = harness.backend;
		const failure = await backend.launch(launchInput("uncertain-run", harness.cwd)).catch((error: unknown) => error);
		expect(failure).toMatchObject({ name: "AgentLaunchCleanupPendingError" });
		const internals = backendInternals(backend);
		expect(internals.pendingLaunches.size).toBe(1);
		expect(() => backend.forgetRuns(["uncertain-run"])).toThrow(/attached or unresolved/);
		expect(internals.children.size).toBe(1);
		expect(internals.runs.get("uncertain-run")?.child).toBeDefined();
		expect(internals.runs.get("uncertain-run")?.history).toBeUndefined();
		expect(internals.closedTranscripts.size).toBe(0);
	});
});
