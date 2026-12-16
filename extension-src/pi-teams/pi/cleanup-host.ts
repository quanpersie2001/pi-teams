// Filesystem adapter for project-local cleanup metadata. It never probes or
// signals child processes; callers inject identity/disposal/reference proofs.

import { randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import {
	chmodSync,
	closeSync,
	existsSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	opendirSync,
	openSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmdirSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ProjectCleanupHost, ProjectCleanupTransactionResult } from "../app/project-cleanup-service.js";
import {
	assertProjectCleanupCatalog,
	type CleanupCollectionActionV1,
	type CleanupDirectoryRef,
	type CleanupFileIdentity,
	type CleanupHostIdentity,
	type CleanupLegacyCandidate,
	type CleanupOwnerProof,
	type CleanupPathInspection,
	type CleanupRuntimeUnitV1,
	type CleanupTransactionV1,
	emptyProjectCleanupCatalog,
	isCleanupHostIdentity,
	isSafeCleanupId,
	isSafeCleanupRelativePath,
	PROJECT_CLEANUP_MAX_CATALOG_BYTES,
	PROJECT_CLEANUP_MAX_TREE_ENTRIES,
	type ProjectCleanupCatalogV1,
	ProjectCleanupMetadataError,
	parseProjectCleanupCatalog,
	runDirPath,
	sessionDirPath,
} from "../domain/project-cleanup.js";
import { findNearestPiDir } from "./artifacts.js";
import { withRunStoreLock } from "./run-store-lock.js";

const CATALOG_FILE = "catalog.v1.json";
const LOCK_DIR = "lock";
const LOCK_RECOVERY_DIR = "lock-recovery";
const LOCK_WAIT_MS = 250;

interface LockRecord {
	version: 1;
	token: string;
	identity: CleanupHostIdentity;
}

export interface CleanupLockHandle {
	token: string;
	identity: CleanupHostIdentity;
}

export class ProjectCleanupLockError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ProjectCleanupLockError";
	}
}

export interface ProjectCleanupHostOptions {
	configCwd: string;
	/** Current host process identity, supplied by the platform integration. */
	getLockIdentity: () => CleanupHostIdentity | undefined;
	/** Original synchronous native lifetime assertion; never reconstructed from catalog data. */
	assertCurrent?: () => void;
	/** Positive dead proof is required before any stale lock can be reclaimed. */
	proveLockOwner?: (identity: CleanupHostIdentity) => Promise<CleanupOwnerProof>;
	/** Fresh positive ACL/root proof required before every Windows metadata mutation. */
	assertMetadataWritable?: () => void;
	/** Native evidence may be reused only inside this synchronous phase. */
	withMetadataProof?: <T>(operation: () => T, paths?: readonly string[]) => T;
	/** Only for entries this adapter has just exclusively created. */
	recordMetadataCreation?: (path: string, stats: Stats) => void;
	/** Supported Windows hosts must inject a reparse-point probe. */
	isReparsePoint?: (path: string, stats: Stats) => boolean | undefined;
	platform?: string;
	lockWaitMs?: number;
}

function parseLockRecord(value: unknown): LockRecord | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const row = value as Record<string, unknown>;
	const identity = row.identity;
	if (
		row.version !== 1 ||
		typeof row.token !== "string" ||
		!/^[a-f0-9-]{16,128}$/i.test(row.token) ||
		!isCleanupHostIdentity(identity)
	)
		return undefined;
	return {
		version: 1,
		token: row.token,
		identity: { ...identity },
	};
}

function fileIdentity(stats: Stats): CleanupFileIdentity {
	return { dev: String(stats.dev), ino: String(stats.ino) };
}

function sameIdentity(a: CleanupFileIdentity, b: CleanupFileIdentity): boolean {
	return a.dev === b.dev && a.ino === b.ino;
}

function isWithin(root: string, path: string): boolean {
	const rel = relative(root, path);
	return rel.length > 0 && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function isMissing(error: unknown): boolean {
	return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function safeIdentifierSegment(segment: string): boolean {
	return (
		segment.length > 0 &&
		segment.length <= 128 &&
		segment !== "." &&
		segment !== ".." &&
		/^[A-Za-z0-9._-]+$/.test(segment)
	);
}

function lstatOrMissing(path: string): Stats | undefined {
	try {
		return lstatSync(path);
	} catch (error) {
		if (isMissing(error)) return undefined;
		throw error;
	}
}

export class ProjectCleanupHostAdapter implements ProjectCleanupHost {
	readonly root: string;
	readonly gcDirectory: string;
	private readonly options: ProjectCleanupHostOptions;
	private readonly provisionalRootId = randomUUID();
	private readonly platform: string;
	private readonly lockWaitMs: number;
	private rootIdentity: CleanupFileIdentity | undefined;
	private rootCreatedByHost = false;
	private readonly assertScope: (() => void) | undefined;

	constructor(options: ProjectCleanupHostOptions) {
		this.options = options;
		const scope = options.assertCurrent;
		this.assertScope = scope ? () => scope.call(options) : undefined;
		this.platform = options.platform ?? process.platform;
		this.lockWaitMs = options.lockWaitMs ?? LOCK_WAIT_MS;
		if (!Number.isSafeInteger(this.lockWaitMs) || this.lockWaitMs < 0 || this.lockWaitMs > LOCK_WAIT_MS)
			throw new RangeError(`lockWaitMs must be between 0 and ${LOCK_WAIT_MS}.`);
		let canonicalCwd: string;
		try {
			canonicalCwd = resolve(options.configCwd);
			if (existsSync(canonicalCwd)) canonicalCwd = realpathSync(canonicalCwd);
		} catch (error) {
			throw new Error(`Cannot resolve cleanup configCwd: ${String(error)}`, { cause: error });
		}
		const nearestPi = findNearestPiDir(canonicalCwd);
		let canonicalPi = resolve(nearestPi);
		if (existsSync(canonicalPi)) canonicalPi = realpathSync(canonicalPi);
		this.root = join(canonicalPi, "teams");
		this.gcDirectory = join(this.root, ".gc-v1");
		this.captureRootIdentityIfPresent();
	}

	async readCatalog(): Promise<ProjectCleanupCatalogV1> {
		return this.withMetadataProof(() => {
			this.assertRootBinding(false);
			const path = join(this.gcDirectory, CATALOG_FILE);
			let serialized: string;
			try {
				this.assertSafeDirectoryPath(this.gcDirectory, false);
				this.assertRegularMetadataFile(path);
				const stats = lstatSync(path);
				if (stats.size > PROJECT_CLEANUP_MAX_CATALOG_BYTES)
					throw new ProjectCleanupMetadataError("Project cleanup catalog exceeds the 4 MiB bound.");
				serialized = readFileSync(path, "utf8");
			} catch (error) {
				if (isMissing(error)) return emptyProjectCleanupCatalog(this.provisionalRootId, false);
				throw error;
			}
			let value: unknown;
			try {
				value = JSON.parse(serialized);
			} catch (error) {
				throw new ProjectCleanupMetadataError(`Project cleanup catalog is corrupt; preserving it (${String(error)}).`);
			}
			return parseProjectCleanupCatalog(value);
		});
	}

	async transact<T>(operation: (catalog: ProjectCleanupCatalogV1) => ProjectCleanupTransactionResult<T>): Promise<T> {
		const lock = await this.acquireLock();
		try {
			return this.withMetadataProof(() => {
				this.assertScope?.();
				const initializeFresh = this.rootCreatedByHost && this.catalogMissingSync();
				// Fresh bootstrap is one-use, including uncertain or failed initial writes.
				const original = this.readCatalogSync(initializeFresh);
				if (initializeFresh) this.rootCreatedByHost = false;
				const working = structuredClone(original);
				const result = operation(working);
				this.assertScope?.();
				if (result.changed || initializeFresh) {
					working.generation = original.generation + (result.changed ? 1 : 0);
					this.assertCatalogFenceMonotonic(original, working);
					assertProjectCleanupCatalog(working);
					this.writeCatalog(working);
				}
				return result.value;
			});
		} finally {
			await this.releaseLock(lock);
		}
	}

	/**
	 * Claims collection under catalog -> shared run-store lock order. The
	 * synchronous callback and durable catalog write both stay inside the
	 * existing reference-publication gate; no awaited work belongs in callback.
	 */
	async transactFencedClaim<T>(
		operation: (catalog: ProjectCleanupCatalogV1) => ProjectCleanupTransactionResult<T>,
	): Promise<T> {
		const lock = await this.acquireLock();
		try {
			this.assertScope?.();
			return this.withMetadataProof(() => {
				this.assertRootBinding(false);
				return withRunStoreLock(this.root, () => {
					this.assertRootBinding(false);
					const initializeFresh = this.rootCreatedByHost && this.catalogMissingSync();
					const original = this.readCatalogSync(initializeFresh);
					if (initializeFresh) this.rootCreatedByHost = false;
					const working = structuredClone(original);
					const result = operation(working);
					this.assertScope?.();
					if (typeof result === "object" && result !== null && typeof Reflect.get(result, "then") === "function")
						throw new TypeError("Fenced cleanup claim callbacks must be synchronous.");
					if (result.changed || initializeFresh) {
						working.generation = original.generation + (result.changed ? 1 : 0);
						this.assertCatalogFenceMonotonic(original, working);
						assertProjectCleanupCatalog(working);
						this.writeCatalog(working);
					}
					return result.value;
				});
			});
		} finally {
			await this.releaseLock(lock);
		}
	}

	async scanLegacy(
		knownPaths: ReadonlySet<string>,
		limit: number,
	): Promise<{ candidates: CleanupLegacyCandidate[]; truncated: boolean }> {
		if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError("Legacy scan limit must be non-negative.");
		const sessionsDir = join(this.root, "sessions");
		try {
			this.assertRootBinding(false);
			this.assertSafeDirectoryPath(sessionsDir, false);
		} catch (error) {
			if (isMissing(error)) return { candidates: [], truncated: false };
			throw error;
		}
		const candidates: CleanupLegacyCandidate[] = [];
		let truncated = false;
		let inspected = 0;
		const directory = opendirSync(sessionsDir);
		try {
			for (;;) {
				const entry = directory.readSync();
				if (!entry) break;
				if (++inspected > PROJECT_CLEANUP_MAX_TREE_ENTRIES) {
					truncated = true;
					break;
				}
				const rel = `sessions/${entry.name}`;
				if (knownPaths.has(rel)) continue;
				if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
				if (candidates.length >= limit) {
					truncated = true;
					break;
				}
				candidates.push({
					name: entry.name,
					path: rel,
					reason: entry.isSymbolicLink()
						? "unindexed symbolic-link/reparse candidate; explicit inspection required"
						: "directory has no strict v1 cleanup-unit record",
				});
			}
		} finally {
			directory.closeSync();
		}
		return { candidates, truncated };
	}

	async inspectDirectory(ref: CleanupDirectoryRef): Promise<CleanupPathInspection | undefined> {
		const path = this.directoryPath(ref);
		return this.withMetadataProof(() => {
			this.assertRootBinding(false);
			let stats: Stats;
			try {
				stats = this.safeLstat(path);
			} catch (error) {
				if (isMissing(error)) return undefined;
				throw error;
			}
			if (!stats.isDirectory()) throw new Error("Cleanup candidate is not a plain directory.");
			const canonical = realpathSync(path);
			if (!isWithin(this.root, canonical)) throw new Error("Cleanup candidate escapes canonical project root.");
			const measured = this.measureTree(path);
			return { identity: fileIdentity(stats), bytes: measured.bytes, entries: measured.entries };
		}, [path]);
	}

	async inspectArtifact(unit: CleanupRuntimeUnitV1, path: string): Promise<{ bytes: number } | undefined> {
		const ownerDirectory = this.resolveCatalogPath(sessionDirPath(unit.sessionDirId));
		if (!isSafeCleanupRelativePath(path) || !path.startsWith(`${sessionDirPath(unit.sessionDirId)}/`))
			throw new Error("Artifact path is outside its catalog-owned sessionDir.");
		const absolute = this.resolveCatalogPath(path);
		return this.withMetadataProof(() => {
			this.assertRootBinding(false);
			try {
				const ownerStats = this.assertSafeDirectoryPath(ownerDirectory, false);
				if (!ownerStats.isDirectory()) throw new Error("Owning catalog sessionDir is not a directory.");
				const ownerCanonical = realpathSync(ownerDirectory);
				this.assertSafeDirectoryPath(dirname(absolute), false);
				const stats = this.safeLstat(absolute);
				if (!stats.isFile()) throw new Error("Pinned artifact must be a regular file.");
				const canonical = realpathSync(absolute);
				if (!isWithin(ownerCanonical, canonical))
					throw new Error("Pinned artifact escapes its catalog-owned sessionDir.");
				return { bytes: stats.size };
			} catch (error) {
				if (isMissing(error)) return undefined;
				throw error;
			}
		}, [absolute]);
	}

	/** A handle is exposed for bounded locking tests and integration diagnostics. */
	async acquireLock(): Promise<CleanupLockHandle> {
		const identity = this.options.getLockIdentity();
		if (!isCleanupHostIdentity(identity))
			throw new ProjectCleanupLockError(
				"Cannot acquire project cleanup lock without a verified host process identity.",
			);
		this.withMetadataProof(() => this.ensureStorageDirectories());
		// Lock waits use a monotonic clock, independent of an injected/frozen catalog clock.
		const deadline = performance.now() + this.lockWaitMs;
		for (;;) {
			this.assertScope?.();
			const handle = { token: randomUUID(), identity: { ...identity } };
			if (this.tryCreateLock(join(this.gcDirectory, LOCK_DIR), handle)) return handle;
			if (await this.tryReclaimDeadLock(handle, deadline)) {
				this.assertScope?.();
				if (this.tryCreateLock(join(this.gcDirectory, LOCK_DIR), handle)) return handle;
			}
			if (performance.now() >= deadline)
				throw new ProjectCleanupLockError("Project cleanup lock is busy or its owner is unknown.");
			await new Promise((resolvePromise) =>
				setTimeout(resolvePromise, Math.min(5, Math.max(1, deadline - performance.now()))),
			);
		}
	}

	/** Exact-token/root-checked housekeeping must remain possible after SDK scope loss. */
	async releaseLock(handle: CleanupLockHandle): Promise<boolean> {
		const lockPath = join(this.gcDirectory, LOCK_DIR);
		try {
			return this.withMetadataProof(() => {
				this.assertMetadataMutationSupported();
				this.assertSafeDirectoryPath(lockPath, false);
				const record = this.readLockRecord(lockPath);
				if (!record || record.token !== handle.token) return false;
				this.removeLockDirectory(lockPath, handle.token);
				return true;
			});
		} catch {
			return false;
		}
	}

	/** Executes only a catalog-persisted action and persists quarantine/recovery phases. */
	async executeAction(transactionId: string, actionId: string): Promise<void> {
		this.assertMutationSupported();
		let catalog = await this.readCatalog();
		this.assertScope?.();
		let transaction = catalog.transactions.find((row) => row.transactionId === transactionId);
		let action = transaction?.actions.find((row) => row.actionId === actionId);
		if (!transaction || !action) throw new Error("Unknown project cleanup transaction/action.");
		this.assertActionMatchesCatalog(catalog, transaction, action);
		if (!catalog.pathFenceHistoryComplete)
			throw new Error("Cleanup mutation is unavailable while permanent path-fence history is incomplete.");
		if (action.state === "removed") return;
		const source = this.resolveCatalogPath(action.path);
		const trash = join(this.gcDirectory, "trash", action.trashName);
		this.ensureTrashDirectory();
		this.assertRootBinding(false);
		const sessionsDirectory = join(this.root, "sessions");
		if (lstatOrMissing(sessionsDirectory) !== undefined) this.assertSafeDirectoryPath(sessionsDirectory, false);

		const sourceExists = lstatOrMissing(source) !== undefined;
		const trashExists = lstatOrMissing(trash) !== undefined;
		if (sourceExists && trashExists)
			throw new Error("Both original and quarantine paths exist; retaining recovery state.");
		if (sourceExists) {
			this.assertSafeDirectoryPath(dirname(source), false);
			const sourceStats = this.safeLstat(source);
			if (!sourceStats.isDirectory() || !sameIdentity(fileIdentity(sourceStats), action.expectedIdentity))
				throw new Error("Cleanup source directory identity changed; refusing quarantine.");
			this.measureTree(source);
			renameSync(source, trash);
			const moved = this.safeLstat(trash);
			if (!moved.isDirectory() || !sameIdentity(fileIdentity(moved), action.expectedIdentity))
				throw new Error("Quarantined directory identity changed; preserving it for recovery.");
		} else if (!trashExists) {
			await this.markActionState(transactionId, actionId, "removed");
			return;
		} else {
			const moved = this.safeLstat(trash);
			if (!moved.isDirectory() || !sameIdentity(fileIdentity(moved), action.expectedIdentity))
				throw new Error("Existing quarantine identity does not match the catalog receipt.");
		}

		await this.markActionState(transactionId, actionId, "quarantined");
		try {
			catalog = await this.readCatalog();
			this.assertScope?.();
			transaction = catalog.transactions.find((row) => row.transactionId === transactionId);
			action = transaction?.actions.find((row) => row.actionId === actionId);
			if (!transaction || !action) throw new Error("Cleanup transaction disappeared after quarantine.");
			this.assertActionMatchesCatalog(catalog, transaction, action);
			this.assertSafeDirectoryPath(join(this.gcDirectory, "trash"), false);
			const moved = this.safeLstat(trash);
			if (!moved.isDirectory() || !sameIdentity(fileIdentity(moved), action.expectedIdentity))
				throw new Error("Quarantine identity changed before deletion.");
			this.removeTreeNoFollow(trash, action.expectedIdentity);
			await this.markActionState(transactionId, actionId, "removed");
		} catch (error) {
			await this.markRecovery(transactionId).catch(() => {});
			throw error;
		}
	}

	/** Detached, validated snapshot for synchronous policy reads; never grants collection authority. */
	readCatalogSnapshotSync(): Readonly<ProjectCleanupCatalogV1> {
		return this.withMetadataProof(() => structuredClone(this.readCatalogSync()));
	}

	private catalogMissingSync(): boolean {
		return lstatOrMissing(join(this.gcDirectory, CATALOG_FILE)) === undefined;
	}

	private assertCatalogFenceMonotonic(before: ProjectCleanupCatalogV1, after: ProjectCleanupCatalogV1): void {
		const nextFences = new Set(after.pathFences);
		if (
			before.pathFences.some((path) => !nextFences.has(path)) ||
			before.pathFenceHistoryComplete !== after.pathFenceHistoryComplete
		)
			throw new ProjectCleanupMetadataError(
				"Project cleanup rewrites cannot remove fences or change history completeness.",
			);
	}

	private fsyncDirectory(path: string): void {
		if (this.platform === "win32") return;
		const fd = openSync(path, "r");
		try {
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
	}

	private readCatalogSync(allowFreshBootstrap = false): ProjectCleanupCatalogV1 {
		this.assertRootBinding(false);
		const path = join(this.gcDirectory, CATALOG_FILE);
		try {
			this.assertRegularMetadataFile(path);
			const stats = lstatSync(path);
			if (stats.size > PROJECT_CLEANUP_MAX_CATALOG_BYTES)
				throw new ProjectCleanupMetadataError("Project cleanup catalog exceeds the 4 MiB bound.");
			const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
			return parseProjectCleanupCatalog(parsed);
		} catch (error) {
			if (isMissing(error))
				return emptyProjectCleanupCatalog(this.provisionalRootId, allowFreshBootstrap && this.rootCreatedByHost);
			if (error instanceof ProjectCleanupMetadataError) throw error;
			throw new ProjectCleanupMetadataError(`Cannot read project cleanup catalog safely (${String(error)}).`);
		}
	}

	private writeCatalog(catalog: ProjectCleanupCatalogV1): void {
		this.ensureStorageDirectories();
		const path = join(this.gcDirectory, CATALOG_FILE);
		const temporary = join(this.gcDirectory, `.catalog-${randomUUID()}.tmp`);
		const serialized = `${JSON.stringify(catalog)}\n`;
		if (Buffer.byteLength(serialized, "utf8") > PROJECT_CLEANUP_MAX_CATALOG_BYTES)
			throw new ProjectCleanupMetadataError("Project cleanup catalog would exceed the 4 MiB bound.");
		let fd: number | undefined;
		try {
			fd = openSync(temporary, "wx", 0o600);
			writeFileSync(fd, serialized, { encoding: "utf8" });
			fsyncSync(fd);
			closeSync(fd);
			fd = undefined;
			this.recordMetadataCreation(temporary);
			if (this.platform !== "win32") chmodSync(temporary, 0o600);
			this.assertMetadataMutationSupported();
			this.assertRootBinding(false);
			if (lstatOrMissing(path) !== undefined) this.assertRegularMetadataFile(path);
			else this.assertSafeDirectoryPath(this.gcDirectory, false);
			renameSync(temporary, path);
			this.fsyncDirectory(this.gcDirectory);
		} catch (error) {
			if (fd !== undefined) closeSync(fd);
			try {
				this.assertMetadataMutationSupported();
				unlinkSync(temporary);
			} catch {
				// A leftover random temp is not authoritative metadata.
			}
			throw error;
		}
	}

	private ensureStorageDirectories(): void {
		this.assertMetadataMutationSupported();
		this.assertRootBinding(true);
		if (this.platform !== "win32") mkdirSync(this.gcDirectory, { recursive: true, mode: 0o700 });
		this.assertSafeDirectoryPath(this.gcDirectory, false);
		if (this.platform !== "win32") chmodSync(this.gcDirectory, 0o700);
	}

	private ensureTrashDirectory(): void {
		this.assertMutationSupported();
		const trash = join(this.gcDirectory, "trash");
		mkdirSync(trash, { recursive: true, mode: 0o700 });
		this.assertSafeDirectoryPath(trash, false);
	}

	private recordMetadataCreation(path: string): void {
		if (this.platform === "win32") this.options.recordMetadataCreation?.(path, lstatSync(path));
	}

	private withMetadataProof<T>(operation: () => T, paths?: readonly string[]): T {
		if (this.platform === "win32" && this.options.withMetadataProof)
			return this.options.withMetadataProof(operation, paths);
		return operation();
	}

	private assertMetadataMutationSupported(): void {
		if (this.platform !== "win32") return;
		if (!this.options.assertMetadataWritable) this.assertMutationSupported();
		this.options.assertMetadataWritable?.();
	}

	private assertMutationSupported(): void {
		if (this.platform === "win32")
			throw new Error("Windows cleanup mutations are disabled until owner-only ACL proof is supported.");
	}

	private captureRootIdentityIfPresent(): void {
		try {
			const stats = lstatSync(this.root);
			if (stats.isSymbolicLink() || !stats.isDirectory())
				throw new Error("Project teams root is not a plain directory.");
			this.rootIdentity = fileIdentity(stats);
		} catch (error) {
			if (!isMissing(error)) throw error;
		}
	}

	private assertRootBinding(create: boolean): void {
		let stats: Stats | undefined;
		let createdRoot = false;
		try {
			stats = lstatSync(this.root);
		} catch (error) {
			if (!isMissing(error)) throw error;
			if (!create) return;
			mkdirSync(dirname(this.root), { recursive: true, mode: 0o700 });
			try {
				mkdirSync(this.root, { mode: 0o700 });
				createdRoot = true;
			} catch (createError) {
				if ((createError as NodeJS.ErrnoException).code !== "EEXIST") throw createError;
			}
			stats = lstatSync(this.root);
		}
		const reparse = stats ? this.isReparsePoint(this.root, stats) : undefined;
		if (stats && reparse === undefined) throw new Error("Platform reparse-point proof is unavailable.");
		if (!stats || stats.isSymbolicLink() || !stats.isDirectory() || reparse !== false)
			throw new Error("Canonical project teams root is a symlink, reparse point, or non-directory.");
		const canonical = realpathSync(this.root);
		if (resolve(canonical) !== resolve(this.root)) throw new Error("Project teams root canonical identity changed.");
		const current = fileIdentity(stats);
		if (this.rootIdentity && !sameIdentity(this.rootIdentity, current))
			throw new Error("Project teams root directory identity changed; refusing cleanup.");
		this.rootIdentity ??= current;
		if (createdRoot) this.rootCreatedByHost = true;
	}

	private assertRegularMetadataFile(path: string): void {
		this.assertSafeDirectoryPath(dirname(path), false);
		const stats = this.safeLstat(path);
		if (!stats.isFile()) throw new ProjectCleanupMetadataError("Cleanup metadata path is not a regular file.");
		if (this.platform !== "win32" && (stats.mode & 0o077) !== 0)
			throw new ProjectCleanupMetadataError("Cleanup metadata permissions are not owner-only.");
	}

	private isReparsePoint(path: string, stats: Stats): boolean | undefined {
		if (stats.isSymbolicLink()) return true;
		if (this.options.isReparsePoint) return this.options.isReparsePoint(path, stats);
		return this.platform === "win32" ? undefined : false;
	}

	private safeLstat(path: string): Stats {
		const stats = lstatSync(path);
		const reparse = this.isReparsePoint(path, stats);
		if (stats.isSymbolicLink() || reparse !== false)
			throw new Error(
				reparse === undefined
					? "Platform reparse-point proof is unavailable."
					: "Symlink/reparse point is not allowed.",
			);
		return stats;
	}

	private assertSafeDirectoryPath(path: string, allowRoot: boolean): Stats {
		const absolute = resolve(path);
		if (absolute === this.root) {
			if (!allowRoot) return this.assertPlainRoot();
			return this.assertPlainRoot();
		}
		if (!isWithin(this.root, absolute)) throw new Error("Filesystem path escapes canonical project root.");
		this.assertPlainRoot();
		const rel = relative(this.root, absolute);
		let current = this.root;
		for (const segment of rel.split(sep)) {
			if (!safeIdentifierSegment(segment)) throw new Error("Unsafe cleanup path component.");
			current = join(current, segment);
			const stats = this.safeLstat(current);
			if (!stats.isDirectory()) throw new Error("Cleanup path contains a non-directory component.");
		}
		const canonical = realpathSync(absolute);
		if (!isWithin(this.root, canonical)) throw new Error("Resolved cleanup path escapes canonical project root.");
		return this.safeLstat(absolute);
	}

	private assertPlainRoot(): Stats {
		this.assertRootBinding(false);
		const stats = this.safeLstat(this.root);
		if (!stats.isDirectory()) throw new Error("Project teams root is not a directory.");
		return stats;
	}

	private resolveCatalogPath(path: string): string {
		if (!isSafeCleanupRelativePath(path)) throw new Error("Unsafe catalog-relative cleanup path.");
		const absolute = resolve(this.root, ...path.split("/"));
		if (!isWithin(this.root, absolute) || relative(this.root, absolute).split(sep).join("/") !== path)
			throw new Error("Catalog path is not canonically contained by project root.");
		return absolute;
	}

	private directoryPath(ref: CleanupDirectoryRef): string {
		if (!isSafeCleanupId(ref.childId)) throw new TypeError("Cleanup path requires a safe child ID.");
		if (ref.kind === "runDir") return this.resolveCatalogPath(runDirPath(ref.childId));
		if (!ref.sessionDirId || !isSafeCleanupId(ref.sessionDirId))
			throw new TypeError("sessionDir inspection requires a safe sessionDirId.");
		return this.resolveCatalogPath(sessionDirPath(ref.sessionDirId));
	}

	private measureTree(path: string): { entries: number; bytes: number } {
		let entries = 0;
		let bytes = 0;
		const visit = (directory: string): void => {
			const parentCanonical = realpathSync(directory);
			if (!isWithin(this.root, parentCanonical)) throw new Error("Cleanup tree escaped canonical project root.");
			const handle = opendirSync(directory);
			try {
				for (;;) {
					const entry = handle.readSync();
					if (!entry) break;
					entries += 1;
					if (entries > PROJECT_CLEANUP_MAX_TREE_ENTRIES)
						throw new Error("Cleanup directory exceeds the 4,096-entry traversal bound.");
					const child = join(directory, entry.name);
					const stats = this.safeLstat(child);
					if (stats.isDirectory()) visit(child);
					else if (stats.isFile()) bytes += stats.size;
					else throw new Error("Cleanup tree contains an unexpected filesystem entry.");
				}
			} finally {
				handle.closeSync();
			}
		};
		visit(path);
		return { entries, bytes };
	}

	private removeTreeNoFollow(path: string, expectedRootIdentity: CleanupFileIdentity): void {
		const rootStats = this.safeLstat(path);
		if (!rootStats.isDirectory() || !sameIdentity(fileIdentity(rootStats), expectedRootIdentity))
			throw new Error("Quarantine root identity changed; retaining recovery data.");
		let entries = 0;
		const remove = (directory: string): void => {
			const canonical = realpathSync(directory);
			if (!isWithin(this.root, canonical)) throw new Error("Quarantined cleanup tree escaped canonical root.");
			const handle = opendirSync(directory);
			const children: string[] = [];
			try {
				for (;;) {
					const entry = handle.readSync();
					if (!entry) break;
					entries += 1;
					if (entries > PROJECT_CLEANUP_MAX_TREE_ENTRIES)
						throw new Error("Quarantine exceeds the 4,096-entry deletion bound.");
					children.push(join(directory, entry.name));
				}
			} finally {
				handle.closeSync();
			}
			for (const child of children) {
				const stats = this.safeLstat(child);
				if (stats.isDirectory()) remove(child);
				else if (stats.isFile()) unlinkSync(child);
				else throw new Error("Quarantine contains an unexpected filesystem entry.");
			}
			rmdirSync(directory);
		};
		remove(path);
	}

	private tryCreateLock(path: string, handle: CleanupLockHandle): boolean {
		return this.withMetadataProof(() => this.tryCreateLockSync(path, handle));
	}

	private tryCreateLockSync(path: string, handle: CleanupLockHandle): boolean {
		this.assertMetadataMutationSupported();
		this.assertSafeDirectoryPath(this.gcDirectory, false);
		try {
			mkdirSync(path, { mode: 0o700 });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
			throw error;
		}
		try {
			this.recordMetadataCreation(path);
			if (this.platform !== "win32") chmodSync(path, 0o700);
			this.assertMetadataMutationSupported();
			writeFileSync(
				join(path, "owner.json"),
				JSON.stringify({ version: 1, token: handle.token, identity: handle.identity } satisfies LockRecord),
				{ encoding: "utf8", mode: 0o600, flag: "wx" },
			);
			this.recordMetadataCreation(join(path, "owner.json"));
			return true;
		} catch (error) {
			try {
				this.assertMetadataMutationSupported();
				rmdirSync(path);
			} catch {
				// Partial lock is intentionally fail-closed and needs manual recovery.
			}
			if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
			throw error;
		}
	}

	private async proveDeadLockOwner(identity: CleanupHostIdentity, deadline: number): Promise<boolean> {
		const probe = this.options.proveLockOwner;
		if (!probe) return false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			return (
				(await Promise.race([
					Promise.resolve().then(() => probe(identity)),
					new Promise<CleanupOwnerProof>((resolveProof) => {
						timer = setTimeout(() => resolveProof("unknown"), Math.max(0, deadline - performance.now()));
					}),
				])) === "dead"
			);
		} catch {
			return false;
		} finally {
			if (timer !== undefined) clearTimeout(timer);
		}
	}

	private async tryReclaimDeadLock(handle: CleanupLockHandle, deadline: number): Promise<boolean> {
		const recovery = join(this.gcDirectory, LOCK_RECOVERY_DIR);
		if (!this.tryCreateLock(recovery, handle)) return false;
		try {
			const lockPath = join(this.gcDirectory, LOCK_DIR);
			let existing: LockRecord | undefined;
			try {
				existing = this.readLockRecord(lockPath);
			} catch {
				return false;
			}
			if (!existing || !this.options.proveLockOwner) return false;
			if (!(await this.proveDeadLockOwner(existing.identity, deadline))) return false;
			const reread = this.readLockRecord(lockPath);
			if (!reread || reread.token !== existing.token) return false;
			if (!(await this.proveDeadLockOwner(reread.identity, deadline))) return false;
			const names = readdirSync(lockPath);
			if (names.length !== 1 || names[0] !== "owner.json") return false;
			this.assertMetadataMutationSupported();
			const stale = join(this.gcDirectory, `lock-stale-${randomUUID()}`);
			renameSync(lockPath, stale);
			const staleRecord = this.readLockRecord(stale);
			if (!staleRecord || staleRecord.token !== existing.token) return false;
			this.assertMetadataMutationSupported();
			unlinkSync(join(stale, "owner.json"));
			this.assertMetadataMutationSupported();
			rmdirSync(stale);
			return true;
		} finally {
			try {
				this.removeLockDirectory(recovery, handle.token);
			} catch {
				// A stranded recovery marker fails closed on later lock attempts.
			}
		}
	}

	private readLockRecord(directory: string): LockRecord | undefined {
		this.assertSafeDirectoryPath(directory, false);
		const ownerPath = join(directory, "owner.json");
		const stats = this.safeLstat(ownerPath);
		if (!stats.isFile()) return undefined;
		if (this.platform !== "win32" && (stats.mode & 0o077) !== 0) return undefined;
		try {
			return parseLockRecord(JSON.parse(readFileSync(ownerPath, "utf8")));
		} catch {
			return undefined;
		}
	}

	private removeLockDirectory(directory: string, token: string): void {
		this.assertMetadataMutationSupported();
		const record = this.readLockRecord(directory);
		if (!record || record.token !== token) return;
		const names = readdirSync(directory);
		if (names.length !== 1 || names[0] !== "owner.json") return;
		unlinkSync(join(directory, "owner.json"));
		this.assertMetadataMutationSupported();
		rmdirSync(directory);
	}

	private async markActionState(
		transactionId: string,
		actionId: string,
		state: "quarantined" | "removed",
	): Promise<void> {
		await this.transact((catalog) => {
			const transaction = catalog.transactions.find((row) => row.transactionId === transactionId);
			const action = transaction?.actions.find((row) => row.actionId === actionId);
			if (!transaction || !action) throw new Error("Cleanup action disappeared while updating its durable state.");
			if (state === "removed" || action.state !== "removed") action.state = state;
			return { value: undefined, changed: true };
		});
	}

	private async markRecovery(transactionId: string): Promise<void> {
		await this.transact((catalog) => {
			const transaction = catalog.transactions.find((row) => row.transactionId === transactionId);
			if (!transaction) return { value: undefined };
			transaction.state = "recovery";
			for (const action of transaction.actions) {
				for (const childId of action.unitIds) {
					const unit = catalog.units.find((row) => row.childId === childId);
					if (unit) unit.phase = "recovery";
				}
			}
			return { value: undefined, changed: true };
		});
	}

	private assertActionMatchesCatalog(
		catalog: ProjectCleanupCatalogV1,
		transaction: CleanupTransactionV1,
		action: CleanupCollectionActionV1,
	): void {
		if (transaction.state !== "collecting" && transaction.state !== "recovery")
			throw new Error("Cleanup transaction is not active.");
		const units = action.unitIds.map((id) => catalog.units.find((unit) => unit.childId === id));
		if (units.some((unit) => !unit || (unit.phase !== "collecting" && unit.phase !== "recovery")))
			throw new Error("Cleanup action does not own all referenced catalog units.");
		if (action.kind === "runDir") {
			if (units.length !== 1 || action.path !== runDirPath(units[0]?.childId ?? ""))
				throw new Error("runDir cleanup action is not derived from its catalog unit.");
		} else if (
			units.some(
				(unit) =>
					action.path !== sessionDirPath(unit?.sessionDirId ?? "") && action.path !== runDirPath(unit?.childId ?? ""),
			)
		) {
			throw new Error("sessionDir cleanup action is not derived from every affected catalog unit.");
		}
		for (const unit of units) {
			if (!unit) continue;
			const identity = action.path === runDirPath(unit.childId) ? unit.runDirIdentity : unit.sessionDirIdentity;
			if ((action.kind === "runDir" && unit.runDirRemoved) || (action.kind === "sessionDir" && unit.sessionDirRemoved))
				throw new Error("Cleanup action targets a catalog path already marked removed.");
			if (!identity || !sameIdentity(identity, action.expectedIdentity))
				throw new Error("Cleanup action identity does not match its catalog unit.");
		}
		if (!isSafeCleanupRelativePath(action.path) || !isSafeCleanupId(action.trashName))
			throw new Error("Cleanup action path or quarantine name is unsafe.");
	}
}
