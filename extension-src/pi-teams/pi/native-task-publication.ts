import { lstatSync, realpathSync, type Stats, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { TaskBoardPublicationPort } from "../app/task-board-service.js";
import {
	type CleanupSessionLeaseV1,
	isSafeCleanupId,
	type ProjectCleanupCatalogV1,
} from "../domain/project-cleanup.js";
import type { BoardTask } from "../domain/task-board.js";
import { ProjectCleanupHostAdapter } from "./cleanup-host.js";
import { extractNativeReferencePaths } from "./native-cleanup-references.js";
import { teamsArtifactDir } from "./registry-host.js";
import { createTaskReferencePublication } from "./task-reference-publication.js";
import { createWindowsCleanupMetadataStorage } from "./windows-cleanup-metadata.js";

const PUBLICATION_SCOPE_ERROR = "Native task publication scope is ambiguous or changed.";

interface DirectoryBinding {
	path: string;
	canonicalPath: string;
	dev: string;
	ino: string;
}

export interface CreateNativeTaskPublicationOptions {
	/** Project config cwd captured by the native composition. */
	configCwd: string;
	/** Original managed team directory from TeamService or native child bootstrap. */
	teamDir: string;
	/** Parent composition's original captured sessionWriteGuard, when present. */
	assertWritable?: () => void;
	/** Parent roster's captured team id; workers derive it from their original teamDir. */
	teamId?: string;
}

function isMissing(error: unknown): boolean {
	return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function directoryBinding(path: string, expectedCanonicalPath: string): DirectoryBinding {
	const absolute = resolve(path);
	const linkStats = lstatSync(absolute);
	if (linkStats.isSymbolicLink() || !linkStats.isDirectory()) throw new Error(PUBLICATION_SCOPE_ERROR);
	const canonicalPath = realpathSync(absolute);
	const stats = statSync(canonicalPath);
	if (canonicalPath !== expectedCanonicalPath || !stats.isDirectory()) throw new Error(PUBLICATION_SCOPE_ERROR);
	return { path: absolute, canonicalPath, dev: String(stats.dev), ino: String(stats.ino) };
}

function assertDirectoryBinding(binding: DirectoryBinding): void {
	try {
		const linkStats = lstatSync(binding.path);
		const canonicalPath = realpathSync(binding.path);
		const stats = statSync(canonicalPath);
		if (
			linkStats.isSymbolicLink() ||
			!linkStats.isDirectory() ||
			canonicalPath !== binding.canonicalPath ||
			!stats.isDirectory() ||
			String(stats.dev) !== binding.dev ||
			String(stats.ino) !== binding.ino
		)
			throw new Error(PUBLICATION_SCOPE_ERROR);
	} catch {
		throw new Error(PUBLICATION_SCOPE_ERROR);
	}
}

function catalogExists(teamsRoot: string): boolean {
	const gcDirectory = join(teamsRoot, ".gc-v1");
	let gcStats: Stats;
	try {
		gcStats = lstatSync(gcDirectory);
	} catch (error) {
		if (isMissing(error)) return false;
		throw error;
	}
	if (gcStats.isSymbolicLink() || !gcStats.isDirectory() || realpathSync(gcDirectory) !== gcDirectory)
		throw new Error(PUBLICATION_SCOPE_ERROR);

	const catalogPath = join(gcDirectory, "catalog.v1.json");
	let catalogStats: Stats;
	try {
		catalogStats = lstatSync(catalogPath);
	} catch (error) {
		if (isMissing(error)) throw new Error(PUBLICATION_SCOPE_ERROR);
		throw error;
	}
	if (catalogStats.isSymbolicLink() || !catalogStats.isFile()) throw new Error(PUBLICATION_SCOPE_ERROR);
	return true;
}

function oneActiveTeamLease(catalog: Readonly<ProjectCleanupCatalogV1>, teamId: string): CleanupSessionLeaseV1 {
	const matching = catalog.sessions.filter((lease) => lease.teamId === teamId && lease.state === "active");
	if (matching.length !== 1) throw new Error(PUBLICATION_SCOPE_ERROR);
	return structuredClone(matching[0] as CleanupSessionLeaseV1);
}

function assertCapturedCatalog(
	catalog: Readonly<ProjectCleanupCatalogV1>,
	rootId: string,
	teamId: string,
	lease: CleanupSessionLeaseV1,
): void {
	const active = catalog.sessions.filter((row) => row.teamId === teamId && row.state === "active");
	const sameLeaseId = catalog.sessions.filter((row) => row.leaseId === lease.leaseId);
	if (
		catalog.rootId !== rootId ||
		active.length !== 1 ||
		sameLeaseId.length !== 1 ||
		!isDeepStrictEqual(active[0], lease) ||
		!isDeepStrictEqual(sameLeaseId[0], lease)
	)
		throw new Error(PUBLICATION_SCOPE_ERROR);
}

/**
 * Returns undefined for generic team directories or namespaces with no cleanup
 * catalog. Those compositions retain ordinary TaskBoard behavior but are not
 * fully fenced or GC-eligible. Existing catalogs, including incomplete legacy
 * history, always use the concrete known-fence guard.
 */
export function createNativeTaskPublication(
	options: CreateNativeTaskPublicationOptions,
): TaskBoardPublicationPort | undefined {
	if (
		typeof options.configCwd !== "string" ||
		typeof options.teamDir !== "string" ||
		!options.configCwd ||
		!options.teamDir
	)
		return undefined;

	const configCwdInput = resolve(options.configCwd);
	const declaredTeamDir = resolve(options.teamDir);
	const teamId = options.teamId ?? basename(declaredTeamDir);
	const declaredTeamsRoot = resolve(teamsArtifactDir(configCwdInput));
	const expectedDeclaredTeamDir = resolve(declaredTeamsRoot, "t", basename(declaredTeamDir));
	// Standalone TaskBoard fixtures and other generic team stores are deliberately
	// unsupported: do not initialize or inspect native cleanup metadata for them.
	if (declaredTeamDir !== expectedDeclaredTeamDir) return undefined;
	if (teamId !== basename(declaredTeamDir) || !isSafeCleanupId(teamId)) throw new Error(PUBLICATION_SCOPE_ERROR);

	const windowsStorage =
		process.platform === "win32" ? createWindowsCleanupMetadataStorage(declaredTeamsRoot) : undefined;
	const host = new ProjectCleanupHostAdapter({
		configCwd: configCwdInput,
		getLockIdentity: () => undefined,
		...(windowsStorage
			? {
					withMetadataProof: (operation, paths) => windowsStorage.withProof(operation, paths),
					isReparsePoint: (path, stats) => windowsStorage.isReparsePoint(path, stats),
				}
			: {}),
	});
	const teamsRoot = host.root;
	const teamRootPath = join(teamsRoot, "t", teamId);
	const teamsRootBinding = directoryBinding(teamsRoot, teamsRoot);
	const teamDirectoryBinding = directoryBinding(declaredTeamDir, teamRootPath);
	if (!catalogExists(teamsRoot)) return undefined;
	windowsStorage?.captureExisting();

	const hostReceiver = host;
	const readCatalogSnapshotSync = host.readCatalogSnapshotSync;
	const readCatalog = (): Readonly<ProjectCleanupCatalogV1> => readCatalogSnapshotSync.call(hostReceiver);
	const originalAssertWritable = options.assertWritable;
	const originalReceiver = options;
	if (originalAssertWritable !== undefined && typeof originalAssertWritable !== "function")
		throw new Error(PUBLICATION_SCOPE_ERROR);

	const initialCatalog = readCatalog();
	const capturedRootId = initialCatalog.rootId;
	const capturedLease = oneActiveTeamLease(initialCatalog, teamId);
	const configCwd = realpathSync(configCwdInput);

	const assertCurrent = (): void => {
		assertDirectoryBinding(teamsRootBinding);
		assertDirectoryBinding(teamDirectoryBinding);
		const result: unknown = originalAssertWritable?.call(originalReceiver);
		if (
			result !== null &&
			(typeof result === "object" || typeof result === "function") &&
			typeof (result as { then?: unknown }).then === "function"
		) {
			void Promise.resolve(result).catch(() => undefined);
			throw new Error(PUBLICATION_SCOPE_ERROR);
		}
		assertCapturedCatalog(readCatalog(), capturedRootId, teamId, capturedLease);
	};
	const referencePaths = (task: Readonly<BoardTask>): readonly string[] =>
		extractNativeReferencePaths(task, { teamsRoot, configCwd });

	return createTaskReferencePublication({
		teamsRoot,
		assertWritable: assertCurrent,
		readCatalog,
		referencePaths,
	});
}
