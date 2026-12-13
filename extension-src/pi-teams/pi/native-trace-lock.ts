import { randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	fsyncSync,
	lstatSync,
	openSync,
	readSync,
	realpathSync,
	type Stats,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { type FileHandle, lstat, open, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { type CleanupHostIdentity, type CleanupOwnerProof, isCleanupHostIdentity } from "../domain/project-cleanup.js";
import type { CleanupOwnershipAdapter, ScopedCleanupIdentity } from "./cleanup-ownership.js";
import { withRunStoreLock } from "./run-store-lock.js";

const LOCK_FILE = ".causal-trace-native.lock";
const MAX_LOCK_BYTES = 4 * 1024;
const LOCK_WAIT_MS = 250;
const MAX_OWNER_PROOFS = 1;
const TOKEN_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HOST_ID_PATTERN = /^[0-9a-f]{64}$/;
const GENERIC_ERROR = "Native causal trace storage is unavailable";

type FileIdentity = { dev: number; ino: number };
type TeamsRootIdentity = {
	canonicalPath: string;
	piDirectory: FileIdentity;
	teamsDirectory: FileIdentity;
};
type ScopedIdentity = CleanupHostIdentity & { hostId: string };
type LockRecord = { version: 1; token: string; identity: ScopedIdentity };
type ReadLockResult =
	| { kind: "missing" }
	| { kind: "protected" }
	| { kind: "file"; identity: FileIdentity; contents: Buffer; record?: LockRecord };
type OwnedLock = { token: string; contents: string; identity: FileIdentity };

export interface NativeTraceProjectLockOptions {
	teamsRoot: string;
	assertWritable: () => void;
	ownership: CleanupOwnershipAdapter;
}

export interface NativeTraceProjectLock {
	withLock<T>(operation: (usage: { bytes: number }) => Promise<T>): Promise<T>;
}

function unavailable(): Error {
	return new Error(GENERIC_ERROR);
}

function isMissing(error: unknown): boolean {
	return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function isCode(error: unknown, code: string): boolean {
	return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

function fileIdentity(stats: Stats): FileIdentity {
	return { dev: stats.dev, ino: stats.ino };
}

function sameIdentity(left: FileIdentity, right: FileIdentity): boolean {
	return left.dev === right.dev && left.ino === right.ino;
}

function sameRootIdentity(left: TeamsRootIdentity, right: TeamsRootIdentity): boolean {
	return (
		left.canonicalPath === right.canonicalPath &&
		sameIdentity(left.piDirectory, right.piDirectory) &&
		sameIdentity(left.teamsDirectory, right.teamsDirectory)
	);
}

function safeParentDirectory(stats: Stats): boolean {
	return !stats.isSymbolicLink() && stats.isDirectory() && (process.platform === "win32" || (stats.mode & 0o022) === 0);
}
function privateDirectory(stats: Stats): boolean {
	return !stats.isSymbolicLink() && stats.isDirectory() && (process.platform === "win32" || (stats.mode & 0o077) === 0);
}

function privateRegularFile(stats: Stats): boolean {
	return (
		!stats.isSymbolicLink() &&
		stats.isFile() &&
		stats.nlink === 1 &&
		Number.isSafeInteger(stats.size) &&
		stats.size >= 0 &&
		stats.size <= MAX_LOCK_BYTES &&
		(process.platform === "win32" || (stats.mode & 0o077) === 0)
	);
}

function cloneScopedIdentity(identity: ScopedCleanupIdentity): ScopedIdentity | undefined {
	if (!isCleanupHostIdentity(identity) || typeof identity.hostId !== "string" || !HOST_ID_PATTERN.test(identity.hostId))
		return undefined;
	return Object.freeze({
		pid: identity.pid,
		birthId: identity.birthId,
		nonce: identity.nonce,
		hostId: identity.hostId,
	});
}

function parseScopedIdentity(value: unknown): ScopedIdentity | undefined {
	if (!isCleanupHostIdentity(value) || typeof value.hostId !== "string" || !HOST_ID_PATTERN.test(value.hostId))
		return undefined;
	return {
		pid: value.pid,
		birthId: value.birthId,
		nonce: value.nonce,
		hostId: value.hostId,
	};
}

function sameScopedIdentity(left: ScopedIdentity, right: ScopedIdentity): boolean {
	return (
		left.pid === right.pid &&
		left.birthId === right.birthId &&
		left.nonce === right.nonce &&
		left.hostId === right.hostId
	);
}

function parseLockRecord(contents: string): LockRecord | undefined {
	try {
		const value: unknown = JSON.parse(contents);
		if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
		const row = value as Record<string, unknown>;
		if (
			Object.keys(row).length !== 3 ||
			!Object.hasOwn(row, "version") ||
			!Object.hasOwn(row, "token") ||
			!Object.hasOwn(row, "identity") ||
			row.version !== 1 ||
			typeof row.token !== "string" ||
			!TOKEN_PATTERN.test(row.token)
		)
			return undefined;
		const identity = parseScopedIdentity(row.identity);
		return identity ? { version: 1, token: row.token, identity } : undefined;
	} catch {
		return undefined;
	}
}

function recordContents(token: string, identity: ScopedIdentity): string {
	return JSON.stringify({ token, version: 1, identity } satisfies LockRecord);
}

function decodeUtf8(contents: Buffer): string | undefined {
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(contents);
	} catch {
		return undefined;
	}
}

function remaining(deadline: number): number {
	return Math.max(0, deadline - performance.now());
}

async function beforeDeadline<T>(promise: Promise<T>, deadline: number): Promise<T> {
	const timeoutMs = remaining(deadline);
	if (timeoutMs <= 0) {
		void promise.catch(() => undefined);
		throw unavailable();
	}
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<T>((_resolve, reject) => {
				timer = setTimeout(() => reject(unavailable()), timeoutMs);
			}),
		]);
	} catch {
		throw unavailable();
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

function assertWritable(assert: () => void): void {
	try {
		assert();
	} catch {
		throw unavailable();
	}
}

async function inspectTeamsRoot(
	root: string,
	assert?: () => void,
	deadline = performance.now() + LOCK_WAIT_MS,
): Promise<TeamsRootIdentity> {
	const check = (): void => {
		if (assert) assertWritable(assert);
		if (remaining(deadline) <= 0) throw unavailable();
	};
	try {
		check();
		const piPath = dirname(root);
		if (basename(root) !== "teams" || basename(piPath) !== ".pi") throw unavailable();

		const piBefore = await beforeDeadline(lstat(piPath), deadline);
		check();
		const teamsBefore = await beforeDeadline(lstat(root), deadline);
		check();
		const canonicalPath = await beforeDeadline(realpath(root), deadline);
		check();
		const piAfter = await beforeDeadline(lstat(piPath), deadline);
		check();
		const teamsAfter = await beforeDeadline(lstat(root), deadline);
		check();

		if (
			canonicalPath !== root ||
			!safeParentDirectory(piBefore) ||
			!privateDirectory(teamsBefore) ||
			!safeParentDirectory(piAfter) ||
			!privateDirectory(teamsAfter) ||
			!sameIdentity(fileIdentity(piBefore), fileIdentity(piAfter)) ||
			!sameIdentity(fileIdentity(teamsBefore), fileIdentity(teamsAfter))
		)
			throw unavailable();

		return {
			canonicalPath,
			piDirectory: fileIdentity(piAfter),
			teamsDirectory: fileIdentity(teamsAfter),
		};
	} catch {
		throw unavailable();
	}
}

async function readBounded(
	handle: FileHandle,
	maximumBytes: number,
	checkpoint: () => Promise<void>,
	deadline: number,
): Promise<Buffer> {
	const buffer = Buffer.alloc(maximumBytes + 1);
	let bytesRead = 0;
	while (bytesRead < buffer.byteLength) {
		const result = await beforeDeadline(
			handle.read(buffer, bytesRead, buffer.byteLength - bytesRead, bytesRead),
			deadline,
		);
		await checkpoint();
		bytesRead += result.bytesRead;
		if (result.bytesRead === 0) break;
	}
	if (bytesRead > maximumBytes) throw unavailable();
	return buffer.subarray(0, bytesRead);
}

async function openLockBeforeDeadline(path: string, deadline: number): Promise<FileHandle> {
	const opening = open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
	try {
		return await beforeDeadline(opening, deadline);
	} catch {
		void opening.then((handle) => handle.close()).catch(() => undefined);
		throw unavailable();
	}
}

function inspectRootSync(root: string): TeamsRootIdentity {
	const piBefore = lstatSync(dirname(root)),
		teamsBefore = lstatSync(root);
	const canonicalPath = realpathSync(root);
	const piAfter = lstatSync(dirname(root)),
		teamsAfter = lstatSync(root);
	if (
		canonicalPath !== root ||
		!safeParentDirectory(piBefore) ||
		!privateDirectory(teamsBefore) ||
		!safeParentDirectory(piAfter) ||
		!privateDirectory(teamsAfter) ||
		!sameIdentity(fileIdentity(piBefore), fileIdentity(piAfter)) ||
		!sameIdentity(fileIdentity(teamsBefore), fileIdentity(teamsAfter))
	)
		throw unavailable();
	return { canonicalPath, piDirectory: fileIdentity(piAfter), teamsDirectory: fileIdentity(teamsAfter) };
}
function readLockSync(path: string, deadline: number): { identity: FileIdentity; contents: Buffer } | undefined {
	let fd: number | undefined;
	try {
		if (remaining(deadline) <= 0) return undefined;
		const before = lstatSync(path);
		if (!privateRegularFile(before)) return undefined;
		if (remaining(deadline) <= 0) return undefined;
		fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
		const opened = fstatSync(fd);
		if (!privateRegularFile(opened) || !sameIdentity(fileIdentity(before), fileIdentity(opened))) return undefined;
		const contents = Buffer.alloc(MAX_LOCK_BYTES + 1);
		let length = 0;
		while (length < contents.length) {
			if (remaining(deadline) <= 0) return undefined;
			const count = readSync(fd, contents, length, contents.length - length, length);
			if (!count) break;
			length += count;
		}
		const after = fstatSync(fd),
			pathAfter = lstatSync(path);
		if (
			remaining(deadline) <= 0 ||
			length > MAX_LOCK_BYTES ||
			length !== after.size ||
			!privateRegularFile(after) ||
			!privateRegularFile(pathAfter) ||
			!sameIdentity(fileIdentity(before), fileIdentity(after)) ||
			!sameIdentity(fileIdentity(before), fileIdentity(pathAfter))
		)
			return undefined;
		return { identity: fileIdentity(after), contents: contents.subarray(0, length) };
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

export function createNativeTraceProjectLock(options: NativeTraceProjectLockOptions): NativeTraceProjectLock {
	if (
		!options ||
		typeof options.teamsRoot !== "string" ||
		options.teamsRoot.length === 0 ||
		options.teamsRoot.length > 4096 ||
		typeof options.assertWritable !== "function" ||
		!options.ownership ||
		typeof options.ownership.getSelfIdentity !== "function" ||
		typeof options.ownership.proveOwner !== "function"
	)
		throw unavailable();

	let root: string;
	try {
		root = resolve(options.teamsRoot);
	} catch {
		throw unavailable();
	}
	if (basename(root) !== "teams" || basename(dirname(root)) !== ".pi") throw unavailable();

	const capturedRoot = root;
	const lockPath = join(capturedRoot, LOCK_FILE);
	const capturedAssertWritable = options.assertWritable;
	const capturedGetSelfIdentity = options.ownership.getSelfIdentity.bind(options.ownership);
	const capturedProveOwner = options.ownership.proveOwner.bind(options.ownership);
	let rootIdentity: TeamsRootIdentity;
	try {
		assertWritable(capturedAssertWritable);
		rootIdentity = inspectRootSync(root);
		assertWritable(capturedAssertWritable);
	} catch {
		throw unavailable();
	}
	let selfIdentity: ScopedIdentity | undefined;
	let selfIdentityPromise: Promise<ScopedIdentity | undefined> | undefined;

	const checkAuthority = (): void => assertWritable(capturedAssertWritable);

	const captureRoot = async (deadline: number): Promise<TeamsRootIdentity> => {
		checkAuthority();
		const observed = await inspectTeamsRoot(capturedRoot, capturedAssertWritable, deadline);
		checkAuthority();
		if (remaining(deadline) <= 0 || (rootIdentity && !sameRootIdentity(rootIdentity, observed))) throw unavailable();
		rootIdentity ??= observed;
		return rootIdentity;
	};

	const assertRoot = async (expected: TeamsRootIdentity, deadline?: number, authority = true): Promise<void> => {
		if (authority) checkAuthority();
		const observed = await inspectTeamsRoot(capturedRoot, authority ? capturedAssertWritable : undefined, deadline);
		if (authority) checkAuthority();
		if ((deadline !== undefined && remaining(deadline) <= 0) || !sameRootIdentity(expected, observed))
			throw unavailable();
	};

	const checkpoint = async (expected: TeamsRootIdentity, deadline?: number, authority = true): Promise<void> => {
		if (authority) checkAuthority();
		await assertRoot(expected, deadline, authority);
		if (authority) checkAuthority();
		if (deadline !== undefined && remaining(deadline) <= 0) throw unavailable();
	};

	const getSelfIdentity = async (deadline: number): Promise<ScopedIdentity> => {
		if (!selfIdentity) {
			selfIdentityPromise ??= Promise.resolve()
				.then(() => capturedGetSelfIdentity())
				.then((identity) => {
					if (!identity) return undefined;
					const verified = cloneScopedIdentity(identity);
					if (verified) selfIdentity = verified;
					return verified;
				})
				.catch(() => undefined)
				.finally(() => {
					selfIdentityPromise = undefined;
				});
		}
		const pending = selfIdentityPromise;
		const identity = selfIdentity ?? (pending ? await beforeDeadline(pending, deadline) : undefined);
		checkAuthority();
		if (!identity || !sameScopedIdentity(identity, selfIdentity ?? identity)) throw unavailable();
		return identity;
	};

	const readLock = async (
		expectedRoot: TeamsRootIdentity,
		deadline = performance.now() + LOCK_WAIT_MS,
		authority = true,
	): Promise<ReadLockResult> => {
		await checkpoint(expectedRoot, deadline, authority);
		let metadata: Stats;
		try {
			metadata = await beforeDeadline(lstat(lockPath), deadline);
		} catch (error) {
			if (authority) checkAuthority();
			if (isMissing(error)) return { kind: "missing" };
			return { kind: "protected" };
		}
		await checkpoint(expectedRoot, deadline, authority);
		if (!privateRegularFile(metadata)) return { kind: "protected" };

		let handle: FileHandle | undefined;
		try {
			try {
				handle = await openLockBeforeDeadline(lockPath, deadline);
			} catch (error) {
				if (authority) checkAuthority();
				if (isMissing(error)) return { kind: "missing" };
				return { kind: "protected" };
			}
			await checkpoint(expectedRoot, deadline, authority);
			const opened = await beforeDeadline(handle.stat(), deadline);
			await checkpoint(expectedRoot, deadline, authority);
			if (
				!privateRegularFile(opened) ||
				!sameIdentity(fileIdentity(metadata), fileIdentity(opened)) ||
				opened.size > MAX_LOCK_BYTES
			)
				return { kind: "protected" };
			const contentsBuffer = await readBounded(
				handle,
				MAX_LOCK_BYTES,
				() => checkpoint(expectedRoot, deadline, authority),
				deadline,
			);
			const afterRead = await beforeDeadline(handle.stat(), deadline);
			await checkpoint(expectedRoot, deadline, authority);
			const pathAfterRead = await beforeDeadline(lstat(lockPath), deadline).catch(() => undefined);
			await checkpoint(expectedRoot, deadline, authority);
			if (
				!pathAfterRead ||
				!privateRegularFile(afterRead) ||
				!privateRegularFile(pathAfterRead) ||
				!sameIdentity(fileIdentity(metadata), fileIdentity(afterRead)) ||
				!sameIdentity(fileIdentity(metadata), fileIdentity(pathAfterRead))
			)
				return { kind: "protected" };
			if (contentsBuffer.byteLength !== afterRead.size) return { kind: "protected" };
			const decoded = decodeUtf8(contentsBuffer);
			const record = decoded === undefined ? undefined : parseLockRecord(decoded);
			return {
				kind: "file",
				identity: fileIdentity(afterRead),
				contents: contentsBuffer,
				...(record ? { record } : {}),
			};
		} catch {
			if (authority) checkAuthority();
			return { kind: "protected" };
		} finally {
			if (handle) {
				await beforeDeadline(handle.close(), deadline).catch(() => undefined);
			}
		}
	};

	// Serialize only short metadata commits, never the awaited trace operation. This closes the
	// dead-reclaimer/create race without holding the GC/catalog mutex on the append path.
	const commit = <T>(expected: TeamsRootIdentity, operation: () => T): T => {
		if (!sameRootIdentity(expected, inspectRootSync(capturedRoot))) throw unavailable();
		return withRunStoreLock(
			capturedRoot,
			() => {
				if (!sameRootIdentity(expected, inspectRootSync(capturedRoot))) throw unavailable();
				return operation();
			},
			{ getHostId: () => selfIdentity?.hostId },
		);
	};

	const releaseOwned = async (
		owned: OwnedLock,
		expectedRoot: TeamsRootIdentity,
		allowPartial = false,
	): Promise<void> => {
		const deadline = performance.now() + LOCK_WAIT_MS;
		try {
			const current = await readLock(expectedRoot, deadline, false);
			if (current.kind !== "file" || !sameIdentity(current.identity, owned.identity)) return;
			const expected = Buffer.from(owned.contents, "utf8");
			const matchesOwn = (contents: Buffer) =>
				contents.equals(expected) ||
				(allowPartial && contents.length <= expected.length && contents.equals(expected.subarray(0, contents.length)));
			if (!matchesOwn(current.contents)) return;
			await checkpoint(expectedRoot, deadline, false);
			const latest = await readLock(expectedRoot, deadline, false);
			if (latest.kind !== "file" || !sameIdentity(latest.identity, owned.identity) || !matchesOwn(latest.contents))
				return;
			await checkpoint(expectedRoot, deadline, false);
			commit(expectedRoot, () => {
				const final = readLockSync(lockPath, deadline);
				if (final && sameIdentity(final.identity, owned.identity) && matchesOwn(final.contents)) unlinkSync(lockPath);
			});
			await checkpoint(expectedRoot, deadline, false);
		} catch {
			// An unverifiable or replaced coordination file is deliberately retained.
		}
	};

	const createLock = async (
		expectedRoot: TeamsRootIdentity,
		identity: ScopedIdentity,
		deadline: number,
	): Promise<OwnedLock | undefined> => {
		const token = randomUUID(),
			contents = recordContents(token, identity);
		if (Buffer.byteLength(contents) > MAX_LOCK_BYTES) throw unavailable();
		let capturedFileIdentity: FileIdentity | undefined;
		try {
			await checkpoint(expectedRoot, deadline);
			return commit(expectedRoot, () => {
				checkAuthority();
				if (remaining(deadline) <= 0) throw unavailable();
				let fd: number;
				try {
					fd = openSync(
						lockPath,
						constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
						0o600,
					);
				} catch (error) {
					if (isCode(error, "EEXIST")) return undefined;
					throw error;
				}
				try {
					const created = fstatSync(fd);
					capturedFileIdentity = fileIdentity(created);
					checkAuthority();
					if (!privateRegularFile(created) || created.size !== 0) throw unavailable();
					writeFileSync(fd, contents, "utf8");
					checkAuthority();
					fsyncSync(fd);
					checkAuthority();
					const completed = fstatSync(fd);
					if (
						!privateRegularFile(completed) ||
						!sameIdentity(capturedFileIdentity, fileIdentity(completed)) ||
						completed.size !== Buffer.byteLength(contents) ||
						remaining(deadline) <= 0
					)
						throw unavailable();
					return { token, contents, identity: capturedFileIdentity };
				} finally {
					closeSync(fd);
				}
			});
		} catch {
			if (capturedFileIdentity) {
				await beforeDeadline(
					releaseOwned({ token, contents, identity: capturedFileIdentity }, expectedRoot, true),
					deadline,
				).catch(() => undefined);
			}
			throw unavailable();
		}
	};

	const proveOwnerWithinBudget = async (identity: ScopedIdentity, deadline: number): Promise<CleanupOwnerProof> => {
		const proof = Promise.resolve().then(() => capturedProveOwner(identity));
		try {
			const result = await beforeDeadline(proof, deadline);
			checkAuthority();
			return result === "dead" || result === "live" ? result : "unknown";
		} catch {
			checkAuthority();
			return "unknown";
		}
	};

	const acquire = async (
		expectedRoot: TeamsRootIdentity,
		identity: ScopedIdentity,
		deadline: number,
	): Promise<OwnedLock> => {
		let proofCount = 0;
		for (;;) {
			checkAuthority();
			await checkpoint(expectedRoot, deadline);
			const owned = await createLock(expectedRoot, identity, deadline);
			if (owned) return owned;
			if (remaining(deadline) <= 0) throw unavailable();

			const existing = await readLock(expectedRoot, deadline);
			if (
				existing.kind === "file" &&
				existing.record &&
				existing.record.identity.hostId === identity.hostId &&
				proofCount < MAX_OWNER_PROOFS &&
				remaining(deadline) > 0
			) {
				proofCount += 1;
				const proof = await proveOwnerWithinBudget(existing.record.identity, deadline);
				checkAuthority();
				await checkpoint(expectedRoot, deadline);
				if (proof === "dead" && remaining(deadline) > 0) {
					const revalidated = await readLock(expectedRoot, deadline);
					if (
						revalidated.kind === "file" &&
						revalidated.record &&
						revalidated.record.token === existing.record.token &&
						revalidated.contents.equals(existing.contents) &&
						sameIdentity(revalidated.identity, existing.identity) &&
						sameScopedIdentity(revalidated.record.identity, existing.record.identity)
					) {
						await checkpoint(expectedRoot, deadline);
						const finalRecord = await readLock(expectedRoot, deadline);
						if (
							finalRecord.kind === "file" &&
							finalRecord.record?.token === existing.record.token &&
							finalRecord.contents.equals(existing.contents) &&
							sameIdentity(finalRecord.identity, existing.identity) &&
							finalRecord.record.identity.hostId === identity.hostId &&
							remaining(deadline) > 0
						) {
							await checkpoint(expectedRoot, deadline);
							commit(expectedRoot, () => {
								checkAuthority();
								if (remaining(deadline) <= 0) throw unavailable();
								const current = readLockSync(lockPath, deadline);
								if (
									current &&
									sameIdentity(current.identity, existing.identity) &&
									current.contents.equals(existing.contents)
								)
									unlinkSync(lockPath);
							});
							await checkpoint(expectedRoot, deadline);
							continue;
						}
					}
				}
			}

			const delay = Math.min(5, remaining(deadline));
			if (delay <= 0) throw unavailable();
			await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, delay));
			checkAuthority();
		}
	};

	return {
		async withLock<T>(operation: (usage: { bytes: number }) => Promise<T>): Promise<T> {
			if (typeof operation !== "function") throw unavailable();
			const deadline = performance.now() + LOCK_WAIT_MS;
			checkAuthority();
			const capturedRootIdentity = await captureRoot(deadline);
			const identity = await getSelfIdentity(deadline);
			checkAuthority();
			await checkpoint(capturedRootIdentity, deadline);
			const owned = await acquire(capturedRootIdentity, identity, deadline);
			let entered = false;
			try {
				checkAuthority();
				await assertRoot(capturedRootIdentity, deadline);
				checkAuthority();
				if (remaining(deadline) <= 0) throw unavailable();
				entered = true;
				const result = await operation({ bytes: Buffer.byteLength(owned.contents, "utf8") });
				checkAuthority();
				await assertRoot(capturedRootIdentity);
				checkAuthority();
				return result;
			} finally {
				const cleanup = releaseOwned(owned, capturedRootIdentity);
				if (entered) await cleanup;
				else await beforeDeadline(cleanup, deadline).catch(() => undefined);
			}
		},
	};
}
