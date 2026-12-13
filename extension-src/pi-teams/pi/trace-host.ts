// Project-owned, owner-only JSONL sink for causal metadata. GC receives inventory only; this host never sweeps files.

import { createHash, randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { chmod, lstat, mkdir, open, opendir, realpath, unlink } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type {
	CausalTraceSink,
	CausalTraceSinkAppendResult,
	CausalTraceSinkUsage,
	CausalTraceStorageLimits,
} from "../app/causal-trace-service.js";
import {
	type CausalTraceRecordV1,
	DEFAULT_CAUSAL_TRACE_MAX_BYTES_PER_SESSION,
	DEFAULT_CAUSAL_TRACE_MAX_RECORDS_PER_SESSION,
	MAX_CAUSAL_TRACE_RECORD_BYTES,
	parseCausalTraceRecord,
	validateCausalTraceId,
} from "../domain/causal-trace.js";

const HARD_MAX_TRACE_RECORDS = DEFAULT_CAUSAL_TRACE_MAX_RECORDS_PER_SESSION;
const TRACE_DIRECTORY = "traces";
const TRACE_VERSION_DIRECTORY = "v1";
const FILE_LOCK_RETRIES = 50;
const FILE_LOCK_RETRY_MS = 5;
const MAX_TRACE_GC_INVENTORY_ENTRIES = 4096;
const MAX_TRACE_GC_INVENTORY_BYTES = 16 * 1024 * 1024;
const HARD_MAX_PROJECT_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_PROJECT_BYTES = HARD_MAX_PROJECT_BYTES;
const LOCK_FILE_BYTES = 37;
const PROJECT_LOCK_FILE = ".causal-trace-project.lock";
const localLocks = new Map<string, Promise<void>>();

type FileIdentity = { dev: number; ino: number };
type TeamsRootIdentity = { piDirectory: FileIdentity; teamsDirectory: FileIdentity };
type TraceTreeIdentity = TeamsRootIdentity & { traceDirectory: FileIdentity; versionDirectory: FileIdentity };

type ParsedTraceFile = CausalTraceSinkUsage & { sessionId?: string };

export interface CausalTraceFileSinkOptions {
	/** Canonical project `.pi/teams` directory supplied by the host. */
	teamsRoot: string;
	sessionId: string;
	/** Native scopes isolate their ownership epoch; legacy callers retain the session-hash path. */
	fileKey?: string;
	assertWritable?: () => void;
	maxProjectBytes?: number;
	withProjectLock?: <T>(operation: (usage?: { bytes: number }) => Promise<T>) => Promise<T>;
}

/** Restricted inventory for the project GC integration; no file path or trace payload is returned. */
export interface OwnedCausalTraceFile {
	fileKey: string;
	sessionId?: string;
	bytes: number;
	records: number;
	modifiedAt: number;
	active: boolean;
	invalid: boolean;
}

function genericTraceError(): Error {
	return new Error("Causal trace storage is unavailable");
}

function sha256(value: string): string {
	return createHash("sha256").update(value, "utf8").digest("hex");
}

function isMissing(error: unknown): boolean {
	return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

async function lstatOrMissing(path: string) {
	try {
		return await lstat(path);
	} catch (error) {
		if (isMissing(error)) return undefined;
		throw genericTraceError();
	}
}

async function withLocalLock<T>(key: string, operation: () => Promise<T>): Promise<T> {
	const previous = localLocks.get(key) ?? Promise.resolve();
	let release = (): void => {};
	const current = new Promise<void>((resolveLock) => {
		release = resolveLock;
	});
	localLocks.set(key, current);
	await previous;
	try {
		return await operation();
	} finally {
		release();
		if (localLocks.get(key) === current) localLocks.delete(key);
	}
}

function boundedStorageLimits(limits: CausalTraceStorageLimits): CausalTraceStorageLimits {
	if (
		!Number.isSafeInteger(limits.maxBytes) ||
		limits.maxBytes < 1 ||
		!Number.isSafeInteger(limits.maxRecords) ||
		limits.maxRecords < 1
	)
		throw genericTraceError();
	return {
		maxBytes: Math.min(limits.maxBytes, DEFAULT_CAUSAL_TRACE_MAX_BYTES_PER_SESSION),
		maxRecords: Math.min(limits.maxRecords, DEFAULT_CAUSAL_TRACE_MAX_RECORDS_PER_SESSION),
	};
}

function parseTraceContent(contents: Buffer, expectedSessionId?: string): ParsedTraceFile {
	if (contents.byteLength > DEFAULT_CAUSAL_TRACE_MAX_BYTES_PER_SESSION) throw genericTraceError();
	if (contents.byteLength === 0) return { bytes: 0, records: 0, lastSequence: 0 };
	const serialized = contents.toString("utf8");
	if (!serialized.endsWith("\n")) throw genericTraceError();
	const lines = serialized.slice(0, -1).split("\n");
	if (lines.length > HARD_MAX_TRACE_RECORDS) throw genericTraceError();
	let lastSequence = 0;
	let sessionId: string | undefined;
	for (const line of lines) {
		if (Buffer.byteLength(`${line}\n`, "utf8") > MAX_CAUSAL_TRACE_RECORD_BYTES) throw genericTraceError();
		let record: CausalTraceRecordV1;
		try {
			record = parseCausalTraceRecord(JSON.parse(line));
		} catch {
			throw genericTraceError();
		}
		if (
			(expectedSessionId !== undefined && record.sessionId !== expectedSessionId) ||
			(sessionId !== undefined && record.sessionId !== sessionId) ||
			record.sequence <= lastSequence
		)
			throw genericTraceError();
		sessionId = record.sessionId;
		lastSequence = record.sequence;
	}
	return { bytes: contents.byteLength, records: lines.length, lastSequence, ...(sessionId ? { sessionId } : {}) };
}

function identityOf(metadata: Stats): FileIdentity {
	return { dev: metadata.dev, ino: metadata.ino };
}

function sameIdentity(left: FileIdentity, right: FileIdentity): boolean {
	return left.dev === right.dev && left.ino === right.ino;
}

function checkGuard(check: () => void): void {
	try {
		check();
	} catch {
		throw genericTraceError();
	}
}

function isPrivateDirectory(metadata: Stats): boolean {
	return (
		!metadata.isSymbolicLink() &&
		metadata.isDirectory() &&
		(process.platform === "win32" || (metadata.mode & 0o077) === 0)
	);
}

function isPrivateRegularFile(metadata: Stats): boolean {
	return (
		!metadata.isSymbolicLink() &&
		metadata.isFile() &&
		metadata.nlink === 1 &&
		Number.isSafeInteger(metadata.size) &&
		metadata.size >= 0 &&
		(process.platform === "win32" || (metadata.mode & 0o077) === 0)
	);
}

async function readBounded(
	handle: Awaited<ReturnType<typeof open>>,
	maximumBytes: number,
	check: () => void = () => {},
): Promise<Buffer> {
	const contents = Buffer.alloc(maximumBytes + 1);
	let bytesRead = 0;
	while (bytesRead < contents.byteLength) {
		checkGuard(check);
		const result = await handle.read(contents, bytesRead, contents.byteLength - bytesRead, bytesRead);
		checkGuard(check);
		bytesRead += result.bytesRead;
		if (result.bytesRead === 0) break;
	}
	if (bytesRead > maximumBytes) throw genericTraceError();
	return contents.subarray(0, bytesRead);
}

async function readTraceFile(
	path: string,
	expectedSessionId?: string,
	check: () => void = () => {},
	validateTree?: () => Promise<void>,
): Promise<ParsedTraceFile> {
	const validate = async (): Promise<void> => {
		checkGuard(check);
		await validateTree?.();
		checkGuard(check);
	};
	await validate();
	const metadata = await lstatOrMissing(path);
	await validate();
	if (!metadata) return { bytes: 0, records: 0, lastSequence: 0 };
	if (!isPrivateRegularFile(metadata) || metadata.size > DEFAULT_CAUSAL_TRACE_MAX_BYTES_PER_SESSION)
		throw genericTraceError();

	let handle: Awaited<ReturnType<typeof open>> | undefined;
	try {
		const noFollow = constants.O_NOFOLLOW ?? 0;
		handle = await open(path, constants.O_RDONLY | noFollow);
		await validate();
		const opened = await handle.stat();
		await validate();
		if (
			!opened.isFile() ||
			opened.nlink !== 1 ||
			opened.size > DEFAULT_CAUSAL_TRACE_MAX_BYTES_PER_SESSION ||
			opened.dev !== metadata.dev ||
			opened.ino !== metadata.ino ||
			(process.platform !== "win32" && (opened.mode & 0o077) !== 0)
		)
			throw genericTraceError();
		const contents = await readBounded(handle, DEFAULT_CAUSAL_TRACE_MAX_BYTES_PER_SESSION, check);
		return parseTraceContent(contents, expectedSessionId);
	} catch {
		throw genericTraceError();
	} finally {
		await handle?.close().catch(() => undefined);
	}
}

async function inspectTeamsRoot(
	root: string,
	check: () => void = () => {},
): Promise<{
	canonicalPath: string;
	identity: TeamsRootIdentity;
}> {
	checkGuard(check);
	const canonicalPath = resolve(root);
	if (basename(canonicalPath) !== "teams" || basename(dirname(canonicalPath)) !== ".pi") throw genericTraceError();
	try {
		const [canonical, teams, piDirectory] = await Promise.all([
			realpath(canonicalPath),
			lstat(canonicalPath),
			lstat(dirname(canonicalPath)),
		]);
		checkGuard(check);
		if (
			canonical !== canonicalPath ||
			teams.isSymbolicLink() ||
			!teams.isDirectory() ||
			piDirectory.isSymbolicLink() ||
			!piDirectory.isDirectory()
		)
			throw genericTraceError();
		return {
			canonicalPath,
			identity: { piDirectory: identityOf(piDirectory), teamsDirectory: identityOf(teams) },
		};
	} catch {
		throw genericTraceError();
	}
}

async function validateTeamsRoot(root: string): Promise<string> {
	return (await inspectTeamsRoot(root)).canonicalPath;
}

async function ensurePrivateDirectory(path: string, check: () => void, expected?: FileIdentity): Promise<FileIdentity> {
	checkGuard(check);
	let metadata = await lstatOrMissing(path);
	checkGuard(check);
	if (!metadata) {
		if (expected) throw genericTraceError();
		checkGuard(check);
		try {
			await mkdir(path, { mode: 0o700 });
		} catch (error) {
			if (
				!isMissing(error) &&
				!(typeof error === "object" && error !== null && "code" in error && error.code === "EEXIST")
			)
				throw genericTraceError();
		}
		checkGuard(check);
		metadata = await lstatOrMissing(path);
		checkGuard(check);
	}
	if (!metadata || metadata.isSymbolicLink() || !metadata.isDirectory()) throw genericTraceError();
	const initialIdentity = identityOf(metadata);
	if (expected && !sameIdentity(initialIdentity, expected)) throw genericTraceError();
	checkGuard(check);
	try {
		await chmod(path, 0o700);
		checkGuard(check);
		const after = await lstat(path);
		checkGuard(check);
		if (
			!isPrivateDirectory(after) ||
			!sameIdentity(initialIdentity, identityOf(after)) ||
			(expected !== undefined && !sameIdentity(identityOf(after), expected))
		)
			throw genericTraceError();
		return identityOf(after);
	} catch {
		throw genericTraceError();
	}
}

async function ensureTraceDirectory(
	root: string,
	check: () => void,
	expectedBase?: TeamsRootIdentity,
	expectedTraceDirectory?: FileIdentity,
	expectedVersionDirectory?: FileIdentity,
): Promise<{ directory: string; identity: TraceTreeIdentity }> {
	const inspected = await inspectTeamsRoot(root, check);
	if (
		expectedBase &&
		(!sameIdentity(inspected.identity.piDirectory, expectedBase.piDirectory) ||
			!sameIdentity(inspected.identity.teamsDirectory, expectedBase.teamsDirectory))
	)
		throw genericTraceError();
	const traceDirectory = join(inspected.canonicalPath, TRACE_DIRECTORY);
	const versionDirectory = join(traceDirectory, TRACE_VERSION_DIRECTORY);
	const traceIdentity = await ensurePrivateDirectory(traceDirectory, check, expectedTraceDirectory);
	const versionIdentity = await ensurePrivateDirectory(versionDirectory, check, expectedVersionDirectory);
	const identity: TraceTreeIdentity = {
		...inspected.identity,
		traceDirectory: traceIdentity,
		versionDirectory: versionIdentity,
	};
	return { directory: versionDirectory, identity };
}

async function checkTraceTree(root: string, expected: TraceTreeIdentity, check: () => void): Promise<void> {
	const inspected = await inspectTeamsRoot(root, check);
	if (
		!sameIdentity(inspected.identity.piDirectory, expected.piDirectory) ||
		!sameIdentity(inspected.identity.teamsDirectory, expected.teamsDirectory)
	)
		throw genericTraceError();
	try {
		const [traceDirectory, versionDirectory] = await Promise.all([
			lstat(join(inspected.canonicalPath, TRACE_DIRECTORY)),
			lstat(join(inspected.canonicalPath, TRACE_DIRECTORY, TRACE_VERSION_DIRECTORY)),
		]);
		checkGuard(check);
		if (
			!isPrivateDirectory(traceDirectory) ||
			!isPrivateDirectory(versionDirectory) ||
			!sameIdentity(identityOf(traceDirectory), expected.traceDirectory) ||
			!sameIdentity(identityOf(versionDirectory), expected.versionDirectory)
		)
			throw genericTraceError();
	} catch {
		throw genericTraceError();
	}
}

async function readOwnedToken(
	path: string,
	token: string,
	identity?: FileIdentity,
	allowPartial = false,
	check: () => void = () => {},
): Promise<boolean> {
	let handle: Awaited<ReturnType<typeof open>> | undefined;
	try {
		const metadata = await lstatOrMissing(path);
		checkGuard(check);
		if (!metadata || !isPrivateRegularFile(metadata) || metadata.size > Buffer.byteLength(`${token}\n`)) return false;
		if (identity && !sameIdentity(identity, identityOf(metadata))) return false;
		handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
		checkGuard(check);
		const opened = await handle.stat();
		checkGuard(check);
		if (
			!isPrivateRegularFile(opened) ||
			opened.dev !== metadata.dev ||
			opened.ino !== metadata.ino ||
			(identity && !sameIdentity(identity, identityOf(opened)))
		)
			return false;
		const content = (await readBounded(handle, Buffer.byteLength(`${token}\n`), check)).toString("utf8");
		checkGuard(check);
		return content === `${token}\n` || (allowPartial && `${token}\n`.startsWith(content));
	} catch {
		return false;
	} finally {
		await handle?.close().catch(() => undefined);
	}
}

async function releaseFileLock(
	path: string,
	token: string,
	identity: FileIdentity,
	allowPartial = false,
): Promise<void> {
	try {
		if (!(await readOwnedToken(path, token, identity, allowPartial))) return;
		const current = await lstatOrMissing(path);
		if (!current || !isPrivateRegularFile(current) || !sameIdentity(identity, identityOf(current))) return;
		await unlink(path);
	} catch {
		// A lost lock only stops future tracing; never remove an unverified replacement.
	}
}

async function acquireFileLock(
	path: string,
	check: () => void = () => {},
): Promise<{ token: string; bytes: number; release: () => Promise<void> }> {
	for (let attempt = 0; attempt < FILE_LOCK_RETRIES; attempt++) {
		checkGuard(check);
		const token = randomUUID();
		let handle: Awaited<ReturnType<typeof open>> | undefined;
		let identity: FileIdentity | undefined;
		try {
			handle = await open(path, "wx", 0o600);
			const opened = await handle.stat();
			identity = identityOf(opened);
			checkGuard(check);
			if (!isPrivateRegularFile(opened)) throw genericTraceError();
			checkGuard(check);
			await handle.writeFile(`${token}\n`, "utf8");
			checkGuard(check);
			await handle.sync();
			checkGuard(check);
			if (process.platform !== "win32") {
				checkGuard(check);
				await handle.chmod(0o600);
				checkGuard(check);
				const privateMetadata = await handle.stat();
				checkGuard(check);
				if ((privateMetadata.mode & 0o077) !== 0) throw genericTraceError();
			}
			const completed = await handle.stat();
			checkGuard(check);
			if (
				!isPrivateRegularFile(completed) ||
				completed.size !== LOCK_FILE_BYTES ||
				!sameIdentity(identity, identityOf(completed))
			)
				throw genericTraceError();
			await handle.close();
			handle = undefined;
			checkGuard(check);
			return {
				token,
				bytes: Buffer.byteLength(`${token}\n`, "utf8"),
				release: () => releaseFileLock(path, token, identity as FileIdentity),
			};
		} catch (error) {
			await handle?.close().catch(() => undefined);
			if (identity) await releaseFileLock(path, token, identity, true);
			if (typeof error === "object" && error !== null && "code" in error && error.code === "EEXIST") {
				const metadata = await lstatOrMissing(path);
				checkGuard(check);
				if (metadata && !isPrivateRegularFile(metadata)) throw genericTraceError();
				await new Promise((resolveDelay) => setTimeout(resolveDelay, FILE_LOCK_RETRY_MS));
				checkGuard(check);
				continue;
			}
			throw genericTraceError();
		}
	}
	throw genericTraceError();
}

/** Filesystem sink bound to one session's hashed path under `.pi/teams/traces/v1`. */
export class CausalTraceFileSink implements CausalTraceSink {
	readonly #root: string;
	readonly #sessionId: string;
	readonly #fileKey: string;
	readonly #filePath: string;
	readonly #lockPath: string;
	readonly #projectLockPath: string;
	readonly #markerPath: string;
	readonly #markerToken = randomUUID();
	readonly #assertWritable: (() => void) | undefined;
	readonly #maxProjectBytes: number;
	readonly #withProjectLock: CausalTraceFileSinkOptions["withProjectLock"];
	#baseIdentity: TeamsRootIdentity | undefined;
	#treeIdentity: TraceTreeIdentity | undefined;
	#traceDirectoryIdentity: FileIdentity | undefined;
	#versionDirectoryIdentity: FileIdentity | undefined;
	#markerIdentity: FileIdentity | undefined;
	#prepared = false;
	#disposed = false;

	constructor(options: CausalTraceFileSinkOptions) {
		if (typeof options.teamsRoot !== "string" || options.teamsRoot.length === 0 || options.teamsRoot.length > 4096)
			throw genericTraceError();
		try {
			this.#root = resolve(options.teamsRoot);
		} catch {
			throw genericTraceError();
		}
		this.#sessionId = validateCausalTraceId(options.sessionId);
		if (options.fileKey !== undefined && !/^[a-f0-9]{64}$/.test(options.fileKey)) throw genericTraceError();
		this.#fileKey = options.fileKey ?? sha256(this.#sessionId);
		const directory = join(this.#root, TRACE_DIRECTORY, TRACE_VERSION_DIRECTORY);
		this.#filePath = join(directory, `${this.#fileKey}.jsonl`);
		this.#lockPath = `${this.#filePath}.lock`;
		this.#projectLockPath = join(this.#root, PROJECT_LOCK_FILE);
		this.#markerPath = `${this.#filePath}.active.${process.pid}.${randomUUID()}`;
		const maxProjectBytes = options.maxProjectBytes ?? DEFAULT_MAX_PROJECT_BYTES;
		if (!Number.isSafeInteger(maxProjectBytes) || maxProjectBytes < 1 || maxProjectBytes > HARD_MAX_PROJECT_BYTES)
			throw genericTraceError();
		if (options.assertWritable !== undefined && typeof options.assertWritable !== "function") throw genericTraceError();
		if (options.withProjectLock !== undefined && typeof options.withProjectLock !== "function")
			throw genericTraceError();
		this.#assertWritable = options.assertWritable;
		this.#maxProjectBytes = maxProjectBytes;
		this.#withProjectLock = options.withProjectLock;
	}

	/** Relative identity only; no path/token or cleanup authority is exposed. */
	async ownershipMarker(): Promise<string | undefined> {
		this.checkActive();
		await this.assertCurrentTree();
		return this.#prepared && this.#markerIdentity ? basename(this.#markerPath) : undefined;
	}

	async prepare(): Promise<CausalTraceSinkUsage> {
		return withLocalLock(this.#filePath, async () => {
			this.checkActive();
			return this.withProjectOperation(async (projectLockBytes) => {
				await this.ensureTraceTree();
				if (this.#prepared) await this.verifyMarker();
				else await this.assertMarkerAbsent();
				const beforeLock = await this.inventoryBytes(projectLockBytes, 2);
				const markerBytes = this.#prepared ? 0 : LOCK_FILE_BYTES;
				if (beforeLock + LOCK_FILE_BYTES + markerBytes > this.#maxProjectBytes) throw genericTraceError();

				const lock = await acquireFileLock(this.#lockPath, () => this.checkActive());
				try {
					this.checkActive();
					await this.assertCurrentTree();
					const usage = await readTraceFile(
						this.#filePath,
						this.#sessionId,
						() => this.checkActive(),
						() => this.assertCurrentTree(),
					);
					this.checkActive();
					await this.assertCurrentTree();
					const currentBytes = await this.inventoryBytes(projectLockBytes);
					if (currentBytes > this.#maxProjectBytes) throw genericTraceError();
					if (this.#prepared) {
						await this.verifyMarker();
					} else {
						if (currentBytes + LOCK_FILE_BYTES > this.#maxProjectBytes) throw genericTraceError();
						await this.createMarker();
					}
					if ((await this.inventoryBytes(projectLockBytes)) > this.#maxProjectBytes) throw genericTraceError();
					return { bytes: usage.bytes, records: usage.records, lastSequence: usage.lastSequence };
				} finally {
					await lock.release();
				}
			});
		});
	}

	async append(record: CausalTraceRecordV1, limits: CausalTraceStorageLimits): Promise<CausalTraceSinkAppendResult> {
		let safeRecord: CausalTraceRecordV1;
		try {
			safeRecord = parseCausalTraceRecord(record);
		} catch {
			throw genericTraceError();
		}
		return withLocalLock(this.#filePath, async () => {
			this.checkActive();
			return this.withProjectOperation(async (projectLockBytes) => {
				await this.ensureTraceTree();
				if (this.#prepared) await this.verifyMarker();
				else await this.assertMarkerAbsent();
				const beforeLock = await this.inventoryBytes(projectLockBytes, 3);
				const markerBytes = this.#prepared ? 0 : LOCK_FILE_BYTES;
				if (beforeLock + LOCK_FILE_BYTES + markerBytes > this.#maxProjectBytes)
					return { status: "dropped", reason: "byte_limit" };

				const lock = await acquireFileLock(this.#lockPath, () => this.checkActive());
				try {
					this.checkActive();
					await this.assertCurrentTree();
					const usage = await readTraceFile(
						this.#filePath,
						this.#sessionId,
						() => this.checkActive(),
						() => this.assertCurrentTree(),
					);
					if (safeRecord.sessionId !== this.#sessionId || safeRecord.sequence <= usage.lastSequence)
						return { status: "dropped", reason: "sequence_conflict" };
					const line = `${JSON.stringify(safeRecord)}\n`;
					const lineBytes = Buffer.byteLength(line, "utf8");
					if (lineBytes > MAX_CAUSAL_TRACE_RECORD_BYTES) return { status: "dropped", reason: "record_too_large" };
					const boundedLimits = boundedStorageLimits(limits);
					if (usage.records >= boundedLimits.maxRecords) return { status: "dropped", reason: "record_limit" };
					if (usage.bytes + lineBytes > boundedLimits.maxBytes) return { status: "dropped", reason: "byte_limit" };

					const currentBytes = await this.inventoryBytes(projectLockBytes);
					if (currentBytes > this.#maxProjectBytes) return { status: "dropped", reason: "byte_limit" };
					const markerGrowth = this.#prepared ? 0 : LOCK_FILE_BYTES;
					if (currentBytes + markerGrowth + lineBytes > this.#maxProjectBytes)
						return { status: "dropped", reason: "byte_limit" };
					if (this.#prepared) {
						await this.verifyMarker();
					} else {
						await this.createMarker();
					}
					const beforeAppend = await this.inventoryBytes(projectLockBytes);
					if (beforeAppend + lineBytes > this.#maxProjectBytes) return { status: "dropped", reason: "byte_limit" };
					await this.appendLine(line, usage.bytes);
					return {
						status: "written",
						usage: {
							bytes: usage.bytes + lineBytes,
							records: usage.records + 1,
							lastSequence: safeRecord.sequence,
						},
					};
				} finally {
					await lock.release();
				}
			});
		});
	}

	async flush(): Promise<void> {
		// Every accepted line is fsynced before append resolves.
	}

	async dispose(): Promise<void> {
		await withLocalLock(this.#filePath, async () => {
			if (this.#disposed) return;
			try {
				await this.withProjectOperation(async () => {
					await this.ensureTraceTree();
					if (!this.#prepared || !this.#markerIdentity) return;
					await this.verifyMarker();
					await this.assertCurrentTree();
					this.checkActive();
					await unlink(this.#markerPath);
					this.checkActive();
					await this.assertCurrentTree();
					this.#prepared = false;
					this.#markerIdentity = undefined;
				});
			} catch {
				// A stale or unverified marker remains protected for later inspection.
			} finally {
				this.#disposed = true;
			}
		});
	}

	private checkActive(): void {
		if (this.#disposed) throw genericTraceError();
		try {
			this.#assertWritable?.();
		} catch {
			throw genericTraceError();
		}
	}

	private async captureBaseIdentity(): Promise<TeamsRootIdentity> {
		this.checkActive();
		const inspected = await inspectTeamsRoot(this.#root, () => this.checkActive());
		this.checkActive();
		if (
			this.#baseIdentity &&
			(!sameIdentity(this.#baseIdentity.piDirectory, inspected.identity.piDirectory) ||
				!sameIdentity(this.#baseIdentity.teamsDirectory, inspected.identity.teamsDirectory))
		)
			throw genericTraceError();
		this.#baseIdentity ??= inspected.identity;
		return this.#baseIdentity;
	}

	private async assertBaseIdentity(expected: TeamsRootIdentity): Promise<void> {
		const inspected = await inspectTeamsRoot(this.#root, () => this.checkActive());
		this.checkActive();
		if (
			!sameIdentity(expected.piDirectory, inspected.identity.piDirectory) ||
			!sameIdentity(expected.teamsDirectory, inspected.identity.teamsDirectory)
		)
			throw genericTraceError();
	}

	private async observeTraceIdentities(capture: boolean): Promise<void> {
		await this.assertCurrentBase();
		const tracePath = join(this.#root, TRACE_DIRECTORY);
		const traceDirectory = await lstatOrMissing(tracePath);
		this.checkActive();
		if (!traceDirectory) {
			if (this.#traceDirectoryIdentity || this.#versionDirectoryIdentity) throw genericTraceError();
			return;
		}
		if (traceDirectory.isSymbolicLink() || !traceDirectory.isDirectory()) throw genericTraceError();
		const traceIdentity = identityOf(traceDirectory);
		if (this.#traceDirectoryIdentity && !sameIdentity(this.#traceDirectoryIdentity, traceIdentity))
			throw genericTraceError();
		if (capture) this.#traceDirectoryIdentity ??= traceIdentity;

		const versionPath = join(tracePath, TRACE_VERSION_DIRECTORY);
		const versionDirectory = await lstatOrMissing(versionPath);
		this.checkActive();
		if (!versionDirectory) {
			if (this.#versionDirectoryIdentity) throw genericTraceError();
			return;
		}
		if (versionDirectory.isSymbolicLink() || !versionDirectory.isDirectory()) throw genericTraceError();
		const versionIdentity = identityOf(versionDirectory);
		if (this.#versionDirectoryIdentity && !sameIdentity(this.#versionDirectoryIdentity, versionIdentity))
			throw genericTraceError();
		if (capture) this.#versionDirectoryIdentity ??= versionIdentity;
	}

	private async assertCurrentBase(): Promise<void> {
		const base = this.#baseIdentity;
		if (base) await this.assertBaseIdentity(base);
		else await this.captureBaseIdentity();
	}

	private async ensureTraceTree(): Promise<void> {
		this.checkActive();
		const tree = await ensureTraceDirectory(
			this.#root,
			() => this.checkActive(),
			this.#baseIdentity,
			this.#traceDirectoryIdentity,
			this.#versionDirectoryIdentity,
		);
		this.checkActive();
		if (dirname(this.#filePath) !== tree.directory) throw genericTraceError();
		this.#baseIdentity ??= {
			piDirectory: tree.identity.piDirectory,
			teamsDirectory: tree.identity.teamsDirectory,
		};
		this.#treeIdentity ??= tree.identity;
		this.#traceDirectoryIdentity ??= tree.identity.traceDirectory;
		this.#versionDirectoryIdentity ??= tree.identity.versionDirectory;
	}

	private async assertCurrentTree(): Promise<void> {
		this.checkActive();
		if (this.#treeIdentity) {
			await checkTraceTree(this.#root, this.#treeIdentity, () => this.checkActive());
		} else {
			const base = await this.captureBaseIdentity();
			await this.assertBaseIdentity(base);
		}
		this.checkActive();
	}

	private async withProjectOperation<T>(operation: (projectLockBytes: number) => Promise<T>): Promise<T> {
		const baseIdentity = await this.captureBaseIdentity();
		await this.observeTraceIdentities(true);
		this.checkActive();
		return withLocalLock(this.#projectLockPath, async () => {
			this.checkActive();
			await this.assertBaseIdentity(baseIdentity);
			await this.observeTraceIdentities(false);
			if (this.#withProjectLock) {
				try {
					const result = await this.#withProjectLock(async (usage) => {
						this.checkActive();
						await this.assertBaseIdentity(baseIdentity);
						await this.observeTraceIdentities(false);
						const lockBytes = usage?.bytes ?? 0;
						if (!Number.isSafeInteger(lockBytes) || lockBytes < 0 || lockBytes > 4096) throw genericTraceError();
						return operation(lockBytes);
					});
					this.checkActive();
					await this.assertBaseIdentity(baseIdentity);
					await this.observeTraceIdentities(false);
					return result;
				} catch {
					throw genericTraceError();
				}
			}

			const lock = await acquireFileLock(this.#projectLockPath, () => this.checkActive());
			let result: T;
			try {
				this.checkActive();
				await this.assertBaseIdentity(baseIdentity);
				await this.observeTraceIdentities(false);
				result = await operation(lock.bytes);
			} finally {
				await lock.release();
			}
			this.checkActive();
			await this.assertBaseIdentity(baseIdentity);
			await this.observeTraceIdentities(false);
			return result;
		});
	}

	private async inventoryBytes(projectLockBytes: number, reservedEntries = 0): Promise<number> {
		await this.assertCurrentTree();
		const directoryPath = dirname(this.#filePath);
		let totalBytes = projectLockBytes;
		let entries = projectLockBytes > 0 ? 1 : 0;
		try {
			const directory = await opendir(directoryPath);
			this.checkActive();
			await this.assertCurrentTree();
			for await (const entry of directory) {
				this.checkActive();
				if (entries + reservedEntries >= MAX_TRACE_GC_INVENTORY_ENTRIES) throw genericTraceError();
				entries++;
				const metadata = await lstatOrMissing(join(directoryPath, entry.name));
				this.checkActive();
				await this.assertCurrentTree();
				if (!metadata || !isPrivateRegularFile(metadata)) throw genericTraceError();
				totalBytes += metadata.size;
				if (!Number.isSafeInteger(totalBytes)) throw genericTraceError();
			}
		} catch {
			throw genericTraceError();
		}
		await this.assertCurrentTree();
		return totalBytes;
	}

	private async assertMarkerAbsent(): Promise<void> {
		await this.assertCurrentTree();
		const metadata = await lstatOrMissing(this.#markerPath);
		this.checkActive();
		await this.assertCurrentTree();
		if (metadata) throw genericTraceError();
	}

	private async verifyMarker(): Promise<void> {
		if (!this.#prepared || !this.#markerIdentity) throw genericTraceError();
		await this.assertCurrentTree();
		const owned = await readOwnedToken(this.#markerPath, this.#markerToken, this.#markerIdentity, false, () =>
			this.checkActive(),
		);
		this.checkActive();
		await this.assertCurrentTree();
		if (!owned) throw genericTraceError();
	}

	private async createMarker(): Promise<void> {
		await this.assertMarkerAbsent();
		this.checkActive();
		await this.assertCurrentTree();
		let handle: Awaited<ReturnType<typeof open>> | undefined;
		let identity: FileIdentity | undefined;
		try {
			handle = await open(this.#markerPath, "wx", 0o600);
			const opened = await handle.stat();
			identity = identityOf(opened);
			this.checkActive();
			await this.assertCurrentTree();
			if (!isPrivateRegularFile(opened)) throw genericTraceError();
			this.checkActive();
			await handle.writeFile(`${this.#markerToken}\n`, "utf8");
			this.checkActive();
			await handle.sync();
			this.checkActive();
			if (process.platform !== "win32") {
				await this.assertCurrentTree();
				this.checkActive();
				await handle.chmod(0o600);
				this.checkActive();
			}
			const completed = await handle.stat();
			this.checkActive();
			if (
				!isPrivateRegularFile(completed) ||
				completed.size !== LOCK_FILE_BYTES ||
				!identity ||
				!sameIdentity(identity, identityOf(completed))
			)
				throw genericTraceError();
			await handle.close();
			handle = undefined;
			this.checkActive();
			await this.assertCurrentTree();
			if (!(await readOwnedToken(this.#markerPath, this.#markerToken, identity, false, () => this.checkActive())))
				throw genericTraceError();
			this.checkActive();
			this.#markerIdentity = identity;
			this.#prepared = true;
		} catch {
			await handle?.close().catch(() => undefined);
			// Roll back only the inode/token this attempt created; stale authority never adopts a replacement.
			if (identity) await releaseFileLock(this.#markerPath, this.#markerToken, identity, true);
			throw genericTraceError();
		}
	}

	private async appendLine(line: string, expectedBytes: number): Promise<void> {
		let handle: Awaited<ReturnType<typeof open>> | undefined;
		try {
			await this.assertCurrentTree();
			this.checkActive();
			const noFollow = constants.O_NOFOLLOW ?? 0;
			handle = await open(
				this.#filePath,
				constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | noFollow,
				0o600,
			);
			this.checkActive();
			await this.assertCurrentTree();
			const metadata = await handle.stat();
			this.checkActive();
			const pathMetadata = await lstat(this.#filePath);
			this.checkActive();
			if (
				!isPrivateRegularFile(metadata) ||
				!isPrivateRegularFile(pathMetadata) ||
				metadata.size !== expectedBytes ||
				metadata.dev !== pathMetadata.dev ||
				metadata.ino !== pathMetadata.ino
			)
				throw genericTraceError();
			if (process.platform !== "win32") {
				await this.assertCurrentTree();
				this.checkActive();
				await handle.chmod(0o600);
				this.checkActive();
				const privateMetadata = await handle.stat();
				this.checkActive();
				if ((privateMetadata.mode & 0o077) !== 0) throw genericTraceError();
			}
			await this.assertCurrentTree();
			this.checkActive();
			await handle.writeFile(line, "utf8");
			this.checkActive();
			await handle.sync();
			this.checkActive();
			const written = await handle.stat();
			this.checkActive();
			if (!isPrivateRegularFile(written) || written.size !== expectedBytes + Buffer.byteLength(line, "utf8"))
				throw genericTraceError();
		} catch {
			throw genericTraceError();
		} finally {
			await handle?.close().catch(() => undefined);
		}
	}
}

export function createCausalTraceFileSink(options: CausalTraceFileSinkOptions): CausalTraceFileSink {
	return new CausalTraceFileSink(options);
}

/**
 * Inventory only explicitly owned v1 files for a future GC transaction. No age-based or independent pruning occurs here.
 * Matching active markers and write locks protect files; stale markers remain protected until GC proves them inactive.
 */
export async function listOwnedCausalTraceFilesForGc(teamsRoot: string): Promise<OwnedCausalTraceFile[]> {
	const canonicalRoot = await validateTeamsRoot(teamsRoot);
	const tracePath = join(canonicalRoot, TRACE_DIRECTORY);
	const versionPath = join(tracePath, TRACE_VERSION_DIRECTORY);
	const traceMetadata = await lstatOrMissing(tracePath);
	if (!traceMetadata) return [];
	if (
		traceMetadata.isSymbolicLink() ||
		!traceMetadata.isDirectory() ||
		(process.platform !== "win32" && (traceMetadata.mode & 0o077) !== 0)
	)
		throw genericTraceError();
	const versionMetadata = await lstatOrMissing(versionPath);
	if (!versionMetadata) return [];
	if (
		versionMetadata.isSymbolicLink() ||
		!versionMetadata.isDirectory() ||
		(process.platform !== "win32" && (versionMetadata.mode & 0o077) !== 0)
	)
		throw genericTraceError();

	const entries: string[] = [];
	try {
		const directory = await opendir(versionPath);
		for await (const entry of directory) {
			if (entries.length >= MAX_TRACE_GC_INVENTORY_ENTRIES) throw genericTraceError();
			entries.push(entry.name);
		}
	} catch {
		throw genericTraceError();
	}
	const fileKeys = entries
		.filter((name) => /^[a-f0-9]{64}\.jsonl$/.test(name))
		.map((name) => name.slice(0, -".jsonl".length));
	const result: OwnedCausalTraceFile[] = [];
	let scannedBytes = 0;
	for (const fileKey of fileKeys) {
		const filePath = join(versionPath, `${fileKey}.jsonl`);
		const metadata = await lstatOrMissing(filePath);
		if (!metadata || metadata.isSymbolicLink() || !metadata.isFile() || metadata.nlink !== 1) continue;
		scannedBytes += metadata.size;
		if (scannedBytes > MAX_TRACE_GC_INVENTORY_BYTES) throw genericTraceError();
		const active =
			entries.some((name) => name.startsWith(`${fileKey}.jsonl.active.`) && name.length <= 160) ||
			entries.includes(`${fileKey}.jsonl.lock`);
		let parsed: ParsedTraceFile | undefined;
		try {
			parsed = await readTraceFile(filePath);
			if (parsed.sessionId === undefined || sha256(parsed.sessionId) !== fileKey) parsed = undefined;
		} catch {
			// Invalid content stays opaque and is never made eligible for retention by this inventory.
		}
		result.push({
			fileKey,
			...(parsed?.sessionId !== undefined ? { sessionId: parsed.sessionId } : {}),
			bytes: metadata.size,
			records: parsed?.records ?? 0,
			modifiedAt: metadata.mtimeMs,
			active,
			invalid: parsed === undefined,
		});
	}
	return result;
}
