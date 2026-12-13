import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

interface RunStoreLockRecord {
	version: 1;
	pid: number;
	token: string;
	/** Opaque host/boot/PID-namespace scope; missing legacy scope cannot be reclaimed. */
	hostId?: string;
}

export type RunStoreProcessProbe = (pid: number) => "alive" | "esrch" | "unknown";

export interface RunStoreLockOptions {
	/** Cached positively established host scope. Never perform shell probes per mutation. */
	getHostId?: () => string | undefined;
	/** Only same-scope `esrch` authorizes reclaiming the exact observed lock token. */
	probeProcess?: RunStoreProcessProbe;
}

export class RunStoreConflictError extends Error {
	readonly code = "RUN_STORE_CONFLICT";

	constructor(message = "Run store conflict: another writer holds the shared store lock.") {
		super(message);
		this.name = "RunStoreConflictError";
	}
}

export function runStoreLockPath(teamsDir: string): string {
	return join(teamsDir, "run-store.lock");
}

function recoveryGatePath(lockPath: string): string {
	return `${lockPath}.recovery`;
}

function defaultProbeProcess(pid: number): "alive" | "esrch" | "unknown" {
	try {
		process.kill(pid, 0);
		return "alive";
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ESRCH" ? "esrch" : "unknown";
	}
}

function readLock(lockPath: string): RunStoreLockRecord | undefined {
	try {
		const stats = lstatSync(lockPath);
		if (!stats.isFile() || stats.size > 4096) return undefined;
		const parsed: unknown = JSON.parse(readFileSync(lockPath, "utf8"));
		if (
			typeof parsed !== "object" ||
			parsed === null ||
			Array.isArray(parsed) ||
			!("version" in parsed) ||
			parsed.version !== 1 ||
			!("pid" in parsed) ||
			!Number.isSafeInteger(parsed.pid) ||
			(parsed.pid as number) <= 0 ||
			!("token" in parsed) ||
			typeof parsed.token !== "string" ||
			parsed.token.length === 0 ||
			parsed.token.length > 128 ||
			("hostId" in parsed && (typeof parsed.hostId !== "string" || !/^[a-f0-9]{64}$/.test(parsed.hostId)))
		)
			return undefined;
		return {
			version: 1,
			pid: parsed.pid as number,
			token: parsed.token,
			...("hostId" in parsed ? { hostId: parsed.hostId as string } : {}),
		};
	} catch {
		// Partial and corrupt owners remain blocked; they are never guessed stale.
		return undefined;
	}
}

function createLock(lockPath: string, owner: RunStoreLockRecord): boolean {
	try {
		writeFileSync(lockPath, JSON.stringify(owner), { encoding: "utf8", mode: 0o600, flag: "wx" });
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
		throw error;
	}
}

function withRecoveryGate<T>(
	gatePath: string,
	operation: () => T,
): { acquired: true; value: T; released: boolean } | { acquired: false } {
	try {
		mkdirSync(gatePath, { mode: 0o700 });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") return { acquired: false };
		throw error;
	}
	let value: T;
	try {
		value = operation();
	} catch (error) {
		try {
			rmdirSync(gatePath);
		} catch {
			console.warn(`[pi-teams] Could not release run-store recovery gate ${gatePath}; operations will fail closed.`);
		}
		throw error;
	}
	let released = true;
	try {
		rmdirSync(gatePath);
	} catch {
		released = false;
		console.warn(`[pi-teams] Could not release run-store recovery gate ${gatePath}; operations will fail closed.`);
	}
	return { acquired: true, value, released };
}

function sameOwner(a: RunStoreLockRecord, b: RunStoreLockRecord): boolean {
	return a.token === b.token && a.pid === b.pid && a.hostId === b.hostId;
}

function reclaimDeadLock(lockPath: string, owner: RunStoreLockRecord, probeProcess: RunStoreProcessProbe): boolean {
	const before = readLock(lockPath);
	if (!before || !owner.hostId || before.hostId !== owner.hostId || before.pid === process.pid) return false;
	const guarded = withRecoveryGate(recoveryGatePath(lockPath), () => {
		const observed = readLock(lockPath);
		if (!observed || !sameOwner(observed, before)) return false;
		if (probeProcess(observed.pid) !== "esrch") return false;
		const current = readLock(lockPath);
		if (!current || !sameOwner(current, observed)) return false;
		try {
			unlinkSync(lockPath);
		} catch {
			return false;
		}
		// Keep the recovery gate through exclusive acquisition; a normal writer
		// may win the unlink/create gap, in which case its token is left alone.
		return createLock(lockPath, owner);
	});
	return guarded.acquired && guarded.released && guarded.value;
}

function releaseLock(lockPath: string, owner: RunStoreLockRecord): boolean {
	// A live writer cannot be positively reclaimed. Taking the recovery gate
	// here could strand its lock merely because a contender is inspecting it.
	const current = readLock(lockPath);
	if (!current || owner.pid !== process.pid || !sameOwner(current, owner)) return false;
	try {
		unlinkSync(lockPath);
		return true;
	} catch {
		return false;
	}
}

/** A short synchronous cross-process lock for registry and history transactions. */
export function withRunStoreLock<T>(teamsDir: string, operation: () => T, options: RunStoreLockOptions = {}): T {
	mkdirSync(teamsDir, { recursive: true, mode: 0o700 });
	const lockPath = runStoreLockPath(teamsDir);
	let hostId: string | undefined;
	try {
		const candidate = options.getHostId?.();
		if (candidate && /^[a-f0-9]{64}$/.test(candidate)) hostId = candidate;
	} catch {
		// Unknown host scope permits exclusive writes, never stale-owner reclaim.
	}
	const owner: RunStoreLockRecord = {
		version: 1,
		pid: process.pid,
		token: randomUUID(),
		...(hostId ? { hostId } : {}),
	};
	const acquired =
		createLock(lockPath, owner) || reclaimDeadLock(lockPath, owner, options.probeProcess ?? defaultProbeProcess);
	if (!acquired) throw new RunStoreConflictError();

	try {
		return operation();
	} finally {
		if (!releaseLock(lockPath, owner)) {
			console.warn(`[pi-teams] Could not release run-store lock ${owner.token}; leaving it fail-closed.`);
		}
	}
}
