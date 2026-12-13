import { lstatSync, realpathSync, type Stats, statSync } from "node:fs";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import {
	PROJECT_CLEANUP_MAX_CATALOG_BYTES,
	PROJECT_CLEANUP_MAX_PATH_FENCES,
	PROJECT_CLEANUP_MAX_UNITS,
	type ProjectCleanupCatalogV1,
	parseProjectCleanupCatalog,
} from "../domain/project-cleanup.js";
import type { BoardTask } from "../domain/task-board.js";
import { withRunStoreLock } from "./run-store-lock.js";

const MAX_REFERENCE_PATHS = 8192;
const MAX_REFERENCE_PATH_LENGTH = 4096;
const MAX_CANONICAL_PROBES_PER_PATH = 32;
const MAX_TRANSACTION_ACTIONS = 1024;
const MAX_KNOWN_FENCES = PROJECT_CLEANUP_MAX_PATH_FENCES + MAX_TRANSACTION_ACTIONS + 2 * PROJECT_CLEANUP_MAX_UNITS;
const PUBLICATION_ERROR = "Task reference publication refused by captured scope.";

type AssertWritable = () => void;
type ReadCatalog = () => unknown;
type ReferencePaths = (task: Readonly<BoardTask>) => readonly string[];

/** Native composition ports; these callbacks are not task/model/tool arguments. */
export interface CreateTaskReferencePublicationOptions {
	/** Existing canonical `.pi/teams` directory shared with native store writers. */
	teamsRoot: string;
	/** Original captured native writer scope guard. */
	assertWritable: AssertWritable;
	/** Synchronous current catalog snapshot reader. */
	readCatalog: ReadCatalog;
	/** The same structured task-reference extractor used by native inventory. */
	referencePaths: ReferencePaths;
}

/** Structural TaskBoard publication port; intentionally independent of the mutable service. */
export interface TaskReferencePublicationPort {
	transact<T>(operation: () => T): T;
	assertTask(task: Readonly<BoardTask>): void;
}

interface RootIdentity {
	canonicalPath: string;
	dev: string;
	ino: string;
}

interface CanonicalPath {
	path: string;
	stats: Stats;
}

function deny(): never {
	throw new Error(PUBLICATION_ERROR);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rejectThenable(value: unknown): boolean {
	if ((typeof value !== "object" || value === null) && typeof value !== "function") return false;
	try {
		if (typeof (value as { then?: unknown }).then !== "function") return false;
		void Promise.resolve(value).catch(() => undefined);
		return true;
	} catch (error) {
		void Promise.reject(error).catch(() => undefined);
		return true;
	}
}

function assertSynchronous(value: unknown): void {
	if (rejectThenable(value)) deny();
}

function identity(stats: Stats): Pick<RootIdentity, "dev" | "ino"> {
	return { dev: String(stats.dev), ino: String(stats.ino) };
}

function captureRoot(input: unknown): { input: string; identity: RootIdentity } {
	if (typeof input !== "string" || input.length === 0 || input.length > MAX_REFERENCE_PATH_LENGTH || !isAbsolute(input))
		deny();
	const declared = resolve(input);
	const canonicalPath = realpathSync(input);
	const linkStats = lstatSync(input);
	const rootStats = statSync(canonicalPath);
	if (
		canonicalPath !== declared ||
		linkStats.isSymbolicLink() ||
		!linkStats.isDirectory() ||
		!rootStats.isDirectory() ||
		String(linkStats.dev) !== String(rootStats.dev) ||
		String(linkStats.ino) !== String(rootStats.ino)
	)
		deny();
	return { input, identity: { canonicalPath, ...identity(rootStats) } };
}

function canonicalizePath(path: string): CanonicalPath {
	if (typeof path !== "string" || path.length === 0 || path.length > MAX_REFERENCE_PATH_LENGTH || !isAbsolute(path))
		deny();
	let candidate = resolve(path);
	const missing: string[] = [];
	for (let probe = 0; probe < MAX_CANONICAL_PROBES_PER_PATH; probe++) {
		try {
			lstatSync(candidate);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "ENOENT" && code !== "ENOTDIR") deny();
			const parent = dirname(candidate);
			if (parent === candidate) deny();
			const segment = basename(candidate);
			if (!segment || segment === "." || segment === "..") deny();
			missing.push(segment);
			candidate = parent;
			continue;
		}

		let canonicalPath: string;
		let stats: Stats;
		try {
			canonicalPath = realpathSync(candidate);
			stats = statSync(canonicalPath);
		} catch {
			// Dangling, cyclic, or otherwise unresolvable symlinks fail closed.
			deny();
		}
		if (missing.length > 0 && !stats.isDirectory()) deny();
		const resolvedPath = resolve(canonicalPath, ...missing.reverse());
		if (resolvedPath.length > MAX_REFERENCE_PATH_LENGTH) deny();
		return { path: resolvedPath, stats };
	}
	deny();
}

function asciiFold(path: string): string {
	return path.replace(/[A-Z]/g, (letter) => String.fromCharCode(letter.charCodeAt(0) + 32));
}

function containsFence(path: string, fences: ReadonlySet<string>): boolean {
	let candidate = asciiFold(resolve(path));
	while (true) {
		if (fences.has(candidate)) return true;
		const parent = dirname(candidate);
		if (parent === candidate) return false;
		candidate = parent;
	}
}

function fenceRelativePaths(catalog: ProjectCleanupCatalogV1): Set<string> {
	const paths = new Set(catalog.pathFences);
	for (const transaction of catalog.transactions) {
		for (const action of transaction.actions) paths.add(action.path);
	}
	for (const unit of catalog.units) {
		if (unit.runDirRemoved) paths.add(`sessions/${unit.childId}`);
		if (unit.sessionDirRemoved) paths.add(`sessions/${unit.sessionDirId}`);
	}
	if (paths.size > MAX_KNOWN_FENCES) deny();
	return paths;
}

function fenceIndexes(
	catalog: ProjectCleanupCatalogV1,
	teamsRoot: string,
): {
	declared: Set<string>;
	physical: Set<string>;
} {
	const declared = new Set<string>();
	const physical = new Set<string>();
	for (const relativePath of fenceRelativePaths(catalog)) {
		const absolute = resolve(teamsRoot, ...relativePath.split("/"));
		if (absolute.length > MAX_REFERENCE_PATH_LENGTH) deny();
		declared.add(asciiFold(absolute));
		physical.add(asciiFold(canonicalizePath(absolute).path));
	}
	return { declared, physical };
}

function detachedCatalog(
	reader: ReadCatalog,
	receiver: CreateTaskReferencePublicationOptions,
): ProjectCleanupCatalogV1 {
	const raw = reader.call(receiver);
	assertSynchronous(raw);
	const detached: unknown = structuredClone(raw);
	const serialized = JSON.stringify(detached);
	if (typeof serialized !== "string" || Buffer.byteLength(serialized, "utf8") > PROJECT_CLEANUP_MAX_CATALOG_BYTES)
		deny();
	const catalog = parseProjectCleanupCatalog(detached);
	if (catalog.pathFences.length > PROJECT_CLEANUP_MAX_PATH_FENCES) deny();
	return catalog;
}

function detachedReferencePaths(
	extractor: ReferencePaths,
	receiver: CreateTaskReferencePublicationOptions,
	task: Readonly<BoardTask>,
): string[] {
	const detachedTask = structuredClone(task);
	const raw: unknown = extractor.call(receiver, detachedTask);
	assertSynchronous(raw);
	if (!Array.isArray(raw) || raw.length > MAX_REFERENCE_PATHS) deny();
	const paths: unknown = structuredClone(raw);
	if (!Array.isArray(paths) || paths.length > MAX_REFERENCE_PATHS) deny();
	for (const path of paths) {
		if (typeof path !== "string" || path.length === 0 || path.length > MAX_REFERENCE_PATH_LENGTH || !isAbsolute(path))
			deny();
	}
	return paths as string[];
}

/**
 * Serializes TaskBoard commits with the existing native run-store gate and fences
 * references to known cleanup paths. Unfenced references, including future or
 * unmanaged paths, remain publishable. This is not inventory, adoption, ownership,
 * collection, or GC authority; incomplete legacy history remains incomplete.
 */
export function createTaskReferencePublication(
	options: CreateTaskReferencePublicationOptions,
): TaskReferencePublicationPort {
	try {
		if (!isRecord(options)) deny();
		const receiver = options;
		const { input: teamsRootInput, identity: rootIdentity } = captureRoot(options.teamsRoot);
		const assertWritable = options.assertWritable;
		const readCatalog = options.readCatalog;
		const referencePaths = options.referencePaths;
		if (
			typeof assertWritable !== "function" ||
			typeof readCatalog !== "function" ||
			typeof referencePaths !== "function"
		)
			deny();

		const assertCapturedCallbacks = (): void => {
			if (
				options.teamsRoot !== teamsRootInput ||
				options.assertWritable !== assertWritable ||
				options.readCatalog !== readCatalog ||
				options.referencePaths !== referencePaths
			)
				deny();
		};
		const assertRootBinding = (): void => {
			try {
				const canonicalPath = realpathSync(teamsRootInput);
				const linkStats = lstatSync(teamsRootInput);
				const rootStats = statSync(canonicalPath);
				if (
					canonicalPath !== rootIdentity.canonicalPath ||
					linkStats.isSymbolicLink() ||
					!linkStats.isDirectory() ||
					!rootStats.isDirectory() ||
					String(linkStats.dev) !== rootIdentity.dev ||
					String(linkStats.ino) !== rootIdentity.ino ||
					String(rootStats.dev) !== rootIdentity.dev ||
					String(rootStats.ino) !== rootIdentity.ino
				)
					deny();
			} catch {
				deny();
			}
		};
		const callWritable = (): void => {
			assertCapturedCallbacks();
			try {
				assertSynchronous(assertWritable.call(receiver));
			} catch {
				deny();
			}
			assertCapturedCallbacks();
		};
		const assertScope = (): void => {
			assertCapturedCallbacks();
			assertRootBinding();
			callWritable();
			assertRootBinding();
			assertCapturedCallbacks();
		};

		assertScope();
		const initialCatalog = detachedCatalog(readCatalog, receiver);
		const capturedRootId = initialCatalog.rootId;
		assertScope();

		let inTransaction = false;
		const assertTask = (task: Readonly<BoardTask>): void => {
			try {
				if (!inTransaction) deny();
				assertScope();
				const catalog = detachedCatalog(readCatalog, receiver);
				if (catalog.rootId !== capturedRootId) deny();
				assertCapturedCallbacks();
				const paths = detachedReferencePaths(referencePaths, receiver, task);
				if (paths.length === 0) {
					assertScope();
					return;
				}
				const fences = fenceIndexes(catalog, rootIdentity.canonicalPath);
				for (const path of paths) {
					const declaredPath = resolve(path);
					if (containsFence(declaredPath, fences.declared)) deny();
					const canonicalPath = canonicalizePath(path).path;
					if (containsFence(canonicalPath, fences.physical)) deny();
				}
				assertScope();
			} catch {
				deny();
			}
		};

		const transact = <T>(operation: () => T): T => {
			if (typeof operation !== "function" || inTransaction) deny();
			assertScope();
			return withRunStoreLock(rootIdentity.canonicalPath, () => {
				assertScope();
				inTransaction = true;
				let result!: T;
				let operationError: unknown;
				let operationFailed = false;
				try {
					result = operation();
					assertSynchronous(result);
				} catch (error) {
					operationError = error;
					operationFailed = true;
				}
				let scopeFailed = false;
				try {
					assertScope();
				} catch {
					scopeFailed = true;
				} finally {
					inTransaction = false;
				}
				if (scopeFailed) deny();
				if (operationFailed) throw operationError;
				return result;
			});
		};

		return { transact, assertTask };
	} catch {
		deny();
	}
}
