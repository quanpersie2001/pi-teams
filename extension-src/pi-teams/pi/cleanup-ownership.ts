import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, openSync, readlinkSync, readSync } from "node:fs";
import type { LauncherCommandRunner } from "../domain/process-launcher.js";
import { type CleanupHostIdentity, type CleanupOwnerProof, isCleanupHostIdentity } from "../domain/project-cleanup.js";
import { type ProcessBirthProbe, probeProcessBirth } from "./process-launchers.js";
import { resolveWindowsPowerShellPath } from "./windows-powershell.js";

const MAX_SCOPE_FILE_BYTES = 128;
const MAX_NAMESPACE_LINK_BYTES = 128;
const SCOPE_COMMAND_TIMEOUT_MS = 1_000;
const WINDOWS_SCOPE_COMMAND_TIMEOUT_MS = 5_000;
const SCOPE_COMMAND_MAX_OUTPUT_BYTES = 256;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Resolve CIM only from PowerShell's trusted modules, never cwd/user module paths.
const WINDOWS_SCOPE_COMMAND = [
	"$ErrorActionPreference = 'Stop'",
	"$env:PSModulePath = [IO.Path]::Combine($PSHOME, 'Modules')",
	"Import-Module -Name ([IO.Path]::Combine($env:PSModulePath, 'CimCmdlets', 'CimCmdlets.psd1')) -ErrorAction Stop",
	"$base = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::LocalMachine, [Microsoft.Win32.RegistryView]::Registry64)",
	"try { $key = $base.OpenSubKey('SOFTWARE\\Microsoft\\Cryptography', $false); try { $machineGuid = $key.GetValue('MachineGuid') } finally { if ($null -ne $key) { $key.Dispose() } } } finally { $base.Dispose() }",
	"$os = @(CimCmdlets\\Get-CimInstance -ClassName Win32_OperatingSystem -Property LastBootUpTime -ErrorAction Stop)",
	"if ($os.Count -ne 1 -or $os[0].LastBootUpTime -isnot [datetime]) { throw 'unproved-boot-scope' }",
	"$ticks = $os[0].LastBootUpTime.ToUniversalTime().Ticks.ToString([Globalization.CultureInfo]::InvariantCulture)",
	"[pscustomobject]@{ machineGuid = $machineGuid; bootUtcTicks = $ticks } | ConvertTo-Json -Compress",
].join("; ");

export interface ScopedCleanupIdentity extends CleanupHostIdentity {
	/** Opaque hash of this platform's boot and process-namespace scope; never a raw machine identifier. */
	hostId: string;
}

export type CleanupOwnerIdentity = CleanupHostIdentity;

export interface CleanupScopeCommandRunner {
	run(command: string, args: readonly string[], limits: { timeoutMs: number; maxOutputBytes: number }): Promise<string>;
}

export interface CleanupOwnershipOptions {
	platform?: NodeJS.Platform;
	pid?: number;
	readFile?: (path: string, maxBytes: number) => string | undefined;
	readlink?: (path: string, maxBytes: number) => string | undefined;
	scopeCommandRunner?: CleanupScopeCommandRunner;
	processCommandRunner?: LauncherCommandRunner;
	probeBirth?: typeof probeProcessBirth;
	createNonce?: () => string;
}

export interface CleanupOwnershipAdapter {
	/** Returns the cached identity for this process, or undefined if its scope/birth cannot be proved. */
	getSelfIdentity(): Promise<ScopedCleanupIdentity | undefined>;
	/** Proves owner liveness only after the recorded host scope matches this process's scope. */
	proveOwner(identity: CleanupOwnerIdentity): Promise<CleanupOwnerProof>;
}

function readBoundedFile(path: string, maxBytes: number): string | undefined {
	let descriptor: number | undefined;
	try {
		descriptor = openSync(path, "r");
		const buffer = Buffer.alloc(maxBytes + 1);
		let length = 0;
		while (length < buffer.length) {
			const count = readSync(descriptor, buffer, length, buffer.length - length, null);
			if (count === 0) break;
			length += count;
		}
		if (length > maxBytes) return undefined;
		return buffer.subarray(0, length).toString("utf8");
	} catch {
		return undefined;
	} finally {
		if (descriptor !== undefined) {
			try {
				closeSync(descriptor);
			} catch {
				// A failed close does not make an otherwise unreadable scope usable.
			}
		}
	}
}

function readBoundedLink(path: string, maxBytes: number): string | undefined {
	try {
		const target = readlinkSync(path, "utf8");
		return Buffer.byteLength(target, "utf8") <= maxBytes ? target : undefined;
	} catch {
		return undefined;
	}
}

function readScopeValue(
	reader: (path: string, maxBytes: number) => string | undefined,
	path: string,
	maxBytes: number,
): string | undefined {
	const value = reader(path, maxBytes);
	return value !== undefined && Buffer.byteLength(value, "utf8") <= maxBytes ? value : undefined;
}

function runBoundedCommand(
	command: string,
	args: readonly string[],
	limits: { timeoutMs: number; maxOutputBytes: number },
): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile(
			command,
			[...args],
			{
				encoding: "utf8",
				maxBuffer: limits.maxOutputBytes,
				timeout: limits.timeoutMs,
				windowsHide: true,
			},
			(error, stdout) => {
				if (error) reject(error);
				else resolve(stdout);
			},
		);
	});
}

function hashHostScope(platform: NodeJS.Platform, material: string): string {
	const digest = createHash("sha256")
		.update("pi-teams-cleanup-host-scope-v1\0")
		.update(platform)
		.update("\0")
		.update(material)
		.digest("hex");
	return digest;
}

function createScopeReader(
	options: CleanupOwnershipOptions,
	platform: NodeJS.Platform,
): () => Promise<string | undefined> {
	const readFile = options.readFile ?? readBoundedFile;
	const readlink = options.readlink ?? readBoundedLink;
	const commandRunner = options.scopeCommandRunner ?? { run: runBoundedCommand };

	return async () => {
		try {
			if (platform === "linux") {
				const bootId = readScopeValue(readFile, "/proc/sys/kernel/random/boot_id", MAX_SCOPE_FILE_BYTES)
					?.trim()
					.toLowerCase();
				const pidNamespace = readScopeValue(readlink, "/proc/self/ns/pid", MAX_NAMESPACE_LINK_BYTES)?.trim();
				const namespaceMatch = /^pid:\[(\d+)\]$/.exec(pidNamespace ?? "");
				if (!bootId || !UUID_PATTERN.test(bootId) || !namespaceMatch) return undefined;
				return `boot:${bootId}\0pidns:${namespaceMatch[1]}`;
			}

			if (platform === "win32") {
				const output = await commandRunner.run(
					resolveWindowsPowerShellPath(),
					["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", WINDOWS_SCOPE_COMMAND],
					{ timeoutMs: WINDOWS_SCOPE_COMMAND_TIMEOUT_MS, maxOutputBytes: SCOPE_COMMAND_MAX_OUTPUT_BYTES },
				);
				if (Buffer.byteLength(output, "utf8") > SCOPE_COMMAND_MAX_OUTPUT_BYTES) return undefined;
				const scope: unknown = JSON.parse(output);
				if (typeof scope !== "object" || scope === null || Array.isArray(scope)) return undefined;
				const record = scope as Record<string, unknown>;
				if (
					Object.keys(record).length !== 2 ||
					typeof record.machineGuid !== "string" ||
					record.machineGuid.length !== 36 ||
					!UUID_PATTERN.test(record.machineGuid) ||
					record.machineGuid === "00000000-0000-0000-0000-000000000000" ||
					typeof record.bootUtcTicks !== "string" ||
					record.bootUtcTicks !== record.bootUtcTicks.trim() ||
					!/^[1-9][0-9]{0,18}$/.test(record.bootUtcTicks) ||
					BigInt(record.bootUtcTicks) > 3155378975999999999n
				)
					return undefined;
				return `machine:${record.machineGuid.toLowerCase()}\0boot-utc-ticks:${record.bootUtcTicks}`;
			}

			if (platform === "darwin") {
				const output = await commandRunner.run("sysctl", ["-n", "kern.bootsessionuuid"], {
					timeoutMs: SCOPE_COMMAND_TIMEOUT_MS,
					maxOutputBytes: SCOPE_COMMAND_MAX_OUTPUT_BYTES,
				});
				if (Buffer.byteLength(output, "utf8") > SCOPE_COMMAND_MAX_OUTPUT_BYTES) return undefined;
				const bootSessionId = output.trim().toLowerCase();
				if (!UUID_PATTERN.test(bootSessionId)) return undefined;
				return `bootsession:${bootSessionId}`;
			}
		} catch {
			return undefined;
		}
		return undefined;
	};
}

export function createCleanupOwnership(options: CleanupOwnershipOptions = {}): CleanupOwnershipAdapter {
	const platform = options.platform ?? process.platform;
	const pid = options.pid ?? process.pid;
	const readScope = createScopeReader(options, platform);
	let hostIdPromise: Promise<string | undefined> | undefined;
	let selfIdentityPromise: Promise<ScopedCleanupIdentity | undefined> | undefined;

	const getHostId = (): Promise<string | undefined> => {
		hostIdPromise ??= (async () => {
			const material = await readScope();
			return material === undefined ? undefined : hashHostScope(platform, material);
		})();
		return hostIdPromise;
	};

	const runBirthProbe = async (targetPid: number): Promise<ProcessBirthProbe> => {
		const probe = options.probeBirth ?? probeProcessBirth;
		return probe(targetPid, {
			platform,
			...(options.processCommandRunner ? { runner: options.processCommandRunner } : {}),
		});
	};

	return {
		getSelfIdentity() {
			selfIdentityPromise ??= (async () => {
				try {
					const hostId = await getHostId();
					if (!hostId || !Number.isSafeInteger(pid) || pid <= 0) return undefined;
					const birth = await runBirthProbe(pid);
					if (birth.state !== "live" || typeof birth.birthId !== "string" || birth.birthId.length === 0)
						return undefined;
					const nonce = (options.createNonce ?? randomUUID)();
					const identity = { pid, birthId: birth.birthId, nonce, hostId };
					return isCleanupHostIdentity(identity) ? Object.freeze(identity) : undefined;
				} catch {
					return undefined;
				}
			})();
			return selfIdentityPromise;
		},

		async proveOwner(identity) {
			if (
				!isCleanupHostIdentity(identity) ||
				typeof identity.hostId !== "string" ||
				!/^[0-9a-f]{64}$/.test(identity.hostId)
			)
				return "unknown";

			try {
				const currentHostId = await getHostId();
				if (!currentHostId || identity.hostId !== currentHostId) return "unknown";
				const birth = await runBirthProbe(identity.pid);
				if (birth.state === "dead") return "dead";
				if (birth.state !== "live" || typeof birth.birthId !== "string" || birth.birthId.length === 0) return "unknown";
				return birth.birthId === identity.birthId ? "live" : "dead";
			} catch {
				return "unknown";
			}
		},
	};
}
