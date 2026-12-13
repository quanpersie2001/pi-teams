// Synchronous deletion-sensitive reference policy for the native run-store seam.
// The caller must invoke this under the existing run-store publication gate.

import { lstatSync, realpathSync, type Stats, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { coerceRegistryEntry, isIncompatibleRegistryEntry } from "../app/run-registry.js";
import {
	type CleanupRuntimeUnitV1,
	type CleanupSessionLeaseV1,
	isProjectCleanupCatalog,
	isSafeCleanupId,
	type ProjectCleanupCatalogV1,
} from "../domain/project-cleanup.js";
import type { ReferencePublicationInput } from "./registry-host.js";

const MAX_INCOMING_ROWS = 4096;
const MAX_PATHS_PER_ROW = 16;
const MAX_INCOMING_PATHS = 4096;
const MAX_PATH_LENGTH = 4096;
const MAX_CANONICAL_PROBES_PER_PATH = 32;
const MAX_TARGET_PATHS = 8192;
const MAX_TRANSACTION_ACTIONS = 1024;
const PUBLICATION_ERROR = "Native reference publication refused by captured scope.";

type AssertWritable = (writerId?: string) => void;
type ReadCatalog = () => unknown;

export interface CreateNativeReferencePublicationVerifierOptions {
	/** Existing `.pi/teams` root; captured by canonical path and directory inode. */
	teamsRoot: string;
	/** SDK session identity used as the store's native writer ID. */
	sessionId: string;
	leaseId: string;
	/** Exact lease row captured by the scoped native controller. */
	leaseIdentity: CleanupSessionLeaseV1;
	/** Original captured scope guard; called synchronously for every publication. */
	assertWritable: AssertWritable;
	/** Synchronous strict catalog snapshot reader captured by identity. */
	readCatalog: ReadCatalog;
}

interface CanonicalResolution {
	path: string;
	exists: boolean;
	stats: Stats;
}

interface TargetAssociation {
	unit: CleanupRuntimeUnitV1;
	kind: "runDir" | "sessionDir";
}

interface CatalogTargetPath {
	relativePath: string;
	canonicalPath: string;
	exists: boolean;
	associations: TargetAssociation[];
	fenced: boolean;
}

function deny(): never {
	throw new Error(PUBLICATION_ERROR);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isThenable(value: unknown): boolean {
	if ((typeof value !== "object" || value === null) && typeof value !== "function") return false;
	return typeof (value as { then?: unknown }).then === "function";
}

function assertSynchronousVoid(value: unknown): void {
	if (isThenable(value)) {
		void Promise.resolve(value).catch(() => undefined);
		deny();
	}
}

function isWithin(root: string, candidate: string): boolean {
	const rel = relative(root, candidate);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

// Conservative namespace rule: case-only aliases never bypass deleted generated names.
function isWithinCaseEquivalent(root: string, candidate: string): boolean {
	const asciiFold = (path: string): string => path.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
	return isWithin(asciiFold(root), asciiFold(candidate));
}

function pathIdentity(stats: Stats): { dev: string; ino: string } {
	return { dev: String(stats.dev), ino: String(stats.ino) };
}

/** Resolve a path via at most 32 nearest-existing-ancestor probes. */
function canonicalizePath(path: string): CanonicalResolution {
	if (typeof path !== "string" || path.length === 0 || path.length > MAX_PATH_LENGTH || !isAbsolute(path)) deny();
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

		let canonical: string;
		let canonicalStats: Stats;
		try {
			canonical = realpathSync(candidate);
			canonicalStats = statSync(canonical);
		} catch {
			// A dangling/unresolvable symlink is not a known physical association.
			deny();
		}
		if (missing.length > 0 && !canonicalStats.isDirectory()) deny();
		return {
			path: resolve(canonical, ...missing.reverse()),
			exists: missing.length === 0,
			stats: canonicalStats,
		};
	}
	return deny();
}

function readStrictCatalog(reader: ReadCatalog): ProjectCleanupCatalogV1 {
	const raw = reader();
	assertSynchronousVoid(raw);
	const snapshot = structuredClone(raw);
	if (!isProjectCleanupCatalog(snapshot)) deny();
	return snapshot;
}

function unitRunPath(unit: CleanupRuntimeUnitV1): string {
	return `sessions/${unit.childId}`;
}

function unitSessionPath(unit: CleanupRuntimeUnitV1): string {
	return `sessions/${unit.sessionDirId}`;
}

function checkedCatalogPaths(
	catalog: ProjectCleanupCatalogV1,
	teamsRoot: string,
): {
	sessionsRoot: string;
	declaredSessionsRoot: string;
	permanentFences: readonly string[];
	historyComplete: boolean;
	targets: Map<string, CatalogTargetPath>;
	unitsByChildId: Map<string, CleanupRuntimeUnitV1>;
	runIdOwners: Map<string, CleanupRuntimeUnitV1[]>;
} {
	const sessions = canonicalizePath(join(teamsRoot, "sessions"));
	const sessionsPath = join(teamsRoot, "sessions");
	if (
		!isWithin(teamsRoot, sessions.path) ||
		(sessions.exists && (!sessions.stats.isDirectory() || sessions.path !== sessionsPath))
	)
		deny();

	const targets = new Map<string, CatalogTargetPath>();
	const unitsByChildId = new Map<string, CleanupRuntimeUnitV1>();
	const runIdOwners = new Map<string, CleanupRuntimeUnitV1[]>();
	const addTarget = (unit: CleanupRuntimeUnitV1, kind: TargetAssociation["kind"], relativePath: string): void => {
		const removed = kind === "runDir" ? unit.runDirRemoved : unit.sessionDirRemoved;
		let target = targets.get(relativePath);
		if (!target) {
			if (targets.size >= MAX_TARGET_PATHS) deny();
			const resolution = canonicalizePath(join(teamsRoot, ...relativePath.split("/")));
			if (!isWithin(sessions.path, resolution.path) || (resolution.exists && !resolution.stats.isDirectory())) deny();
			const identity = kind === "runDir" ? unit.runDirIdentity : unit.sessionDirIdentity;
			if (identity && !removed && (!resolution.exists || !isDeepStrictEqual(pathIdentity(resolution.stats), identity)))
				deny();
			target = {
				relativePath,
				canonicalPath: resolution.path,
				exists: resolution.exists,
				associations: [],
				fenced: false,
			};
			targets.set(relativePath, target);
		} else {
			const identity = kind === "runDir" ? unit.runDirIdentity : unit.sessionDirIdentity;
			if (identity && !removed) {
				const resolution = canonicalizePath(join(teamsRoot, ...relativePath.split("/")));
				if (!resolution.exists || !isDeepStrictEqual(pathIdentity(resolution.stats), identity)) deny();
			}
		}
		target.associations.push({ unit, kind });
	};

	for (const unit of catalog.units) {
		unitsByChildId.set(unit.childId, unit);
		for (const runId of unit.runIds) {
			const owners = runIdOwners.get(runId) ?? [];
			owners.push(unit);
			runIdOwners.set(runId, owners);
		}
		addTarget(unit, "runDir", unitRunPath(unit));
		addTarget(unit, "sessionDir", unitSessionPath(unit));
	}

	let actionCount = 0;
	const transactionByUnit = new Map<string, "collecting" | "recovery">();
	for (const transaction of catalog.transactions) {
		for (const action of transaction.actions) {
			actionCount++;
			if (actionCount > MAX_TRANSACTION_ACTIONS) deny();
			const units = action.unitIds.map((id) => unitsByChildId.get(id));
			if (units.some((unit) => unit === undefined)) deny();
			const associated = units as CleanupRuntimeUnitV1[];
			let actionRelativePath: string;
			if (action.kind === "runDir") {
				if (associated.length !== 1 || action.path !== unitRunPath(associated[0] as CleanupRuntimeUnitV1)) deny();
				actionRelativePath = unitRunPath(associated[0] as CleanupRuntimeUnitV1);
			} else {
				let sessionOwnerFound = false;
				for (const unit of associated) {
					const runPath = unitRunPath(unit);
					const sessionPath = unitSessionPath(unit);
					if (action.path !== runPath && action.path !== sessionPath) deny();
					if (action.path === sessionPath) sessionOwnerFound = true;
				}
				if (!sessionOwnerFound) deny();
				actionRelativePath = action.path;
			}
			const target = targets.get(actionRelativePath);
			if (!target) deny();
			target.fenced = true;
			for (const unit of associated) {
				const previous = transactionByUnit.get(unit.childId);
				if (previous !== undefined && previous !== transaction.state) deny();
				transactionByUnit.set(unit.childId, transaction.state);
			}
		}
	}

	for (const unit of catalog.units) {
		if (unit.runDirRemoved) {
			const target = targets.get(unitRunPath(unit));
			if (!target) deny();
			target.fenced = true;
		}
		if (unit.sessionDirRemoved) {
			const target = targets.get(unitSessionPath(unit));
			if (!target) deny();
			target.fenced = true;
		}
		const transactionState = transactionByUnit.get(unit.childId);
		if (unit.phase === "collecting" || unit.phase === "recovery") {
			if (transactionState !== unit.phase) deny();
		} else if (transactionState !== undefined) {
			deny();
		}
	}

	return {
		sessionsRoot: sessions.path,
		declaredSessionsRoot: sessionsPath,
		permanentFences: catalog.pathFences.map((path) => join(teamsRoot, ...path.split("/"))),
		historyComplete: catalog.pathFenceHistoryComplete,
		targets,
		unitsByChildId,
		runIdOwners,
	};
}

function addPath(paths: string[], container: Record<string, unknown>, key: string): void {
	if (!Object.hasOwn(container, key) || container[key] === undefined) return;
	const value = container[key];
	if (typeof value !== "string") deny();
	paths.push(value);
}

function collectRowPaths(row: Record<string, unknown>): string[] {
	const paths: string[] = [];
	addPath(paths, row, "sessionFile");
	addPath(paths, row, "resultFile");

	if (row.handle !== undefined) {
		if (!isRecord(row.handle)) deny();
		const handle = row.handle;
		addPath(paths, handle, "runDir");
		addPath(paths, handle, "socketPath");
		addPath(paths, handle, "sessionFile");
		if (handle.launcher !== undefined) {
			if (!isRecord(handle.launcher)) deny();
			addPath(paths, handle.launcher, "socketPath");
		}
		if (handle.viewer !== undefined) {
			if (!isRecord(handle.viewer)) deny();
			addPath(paths, handle.viewer, "socketPath");
		}
		if (handle.preChild !== undefined) {
			if (!isRecord(handle.preChild) || !isRecord(handle.preChild.context)) deny();
			addPath(paths, handle.preChild.context, "runDir");
			addPath(paths, handle.preChild.context, "sessionDir");
		}
	}

	if (row.worktree !== undefined) {
		if (!isRecord(row.worktree)) deny();
		for (const key of ["baseRepo", "path", "checkoutRoot"]) addPath(paths, row.worktree, key);
	}
	if (row.worktreeResult !== undefined) {
		if (!isRecord(row.worktreeResult)) deny();
		addPath(paths, row.worktreeResult, "path");
	}
	if (paths.length > MAX_PATHS_PER_ROW) deny();
	return paths;
}

function assertIncomingReferences(
	input: ReferencePublicationInput,
	sessionId: string,
	catalogPaths: ReturnType<typeof checkedCatalogPaths>,
): void {
	if (!isRecord(input) || (input.source !== "registry" && input.source !== "history")) deny();
	if (input.writerId !== sessionId || !Array.isArray(input.entries) || input.entries.length > MAX_INCOMING_ROWS) deny();
	let pathCount = 0;
	for (const raw of input.entries) {
		const parsed = coerceRegistryEntry(raw);
		if (isIncompatibleRegistryEntry(parsed) || parsed.nativeWriterId !== sessionId) deny();
		if (
			input.source === "history" &&
			(typeof parsed.completedAt !== "number" || !Number.isFinite(parsed.completedAt) || parsed.completedAt < 0)
		)
			deny();
		const row = parsed as unknown as Record<string, unknown>;
		const paths = collectRowPaths(row);
		pathCount += paths.length;
		if (pathCount > MAX_INCOMING_PATHS) deny();
		const indexedOwners = catalogPaths.runIdOwners.get(parsed.id) ?? [];
		let ownerUnit: CleanupRuntimeUnitV1 | undefined;
		for (const path of paths) {
			const declared = resolve(path);
			if (catalogPaths.permanentFences.some((fence) => isWithinCaseEquivalent(fence, declared))) deny();
			const canonical = canonicalizePath(path).path;
			if (
				isWithinCaseEquivalent(catalogPaths.declaredSessionsRoot, declared) &&
				!isWithin(catalogPaths.sessionsRoot, canonical)
			)
				deny();
			if (!isWithin(catalogPaths.sessionsRoot, canonical)) continue;
			if (
				!catalogPaths.historyComplete ||
				catalogPaths.permanentFences.some((fence) => isWithinCaseEquivalent(fence, canonical))
			)
				deny();
			const matches: CatalogTargetPath[] = [];
			for (const target of catalogPaths.targets.values()) {
				if (isWithin(target.canonicalPath, canonical)) matches.push(target);
			}
			if (matches.length !== 1 || !matches[0]?.exists) deny();
			if (indexedOwners.length > 1) deny();
			if (indexedOwners.length === 1) {
				ownerUnit = indexedOwners[0];
				if (
					!ownerUnit ||
					!matches.some((target) =>
						target.associations.some((association) => association.unit.childId === ownerUnit?.childId),
					)
				)
					deny();
			}
			if (matches.some((target) => target.fenced)) deny();
		}
	}
}

/**
 * Capture a synchronous, fail-closed publication policy for `assertReferencePublication`.
 * It only blocks deletion-sensitive references; it does not establish inventory,
 * adoption, process death, disposal, or sandbox authority.
 */
export function createNativeReferencePublicationVerifier(
	options: CreateNativeReferencePublicationVerifierOptions,
): (input: ReferencePublicationInput) => void {
	try {
		const teamsRootInput = options.teamsRoot;
		const sessionId = options.sessionId;
		const leaseId = options.leaseId;
		const capturedLease = structuredClone(options.leaseIdentity);
		const assertWritable = options.assertWritable;
		const readCatalog = options.readCatalog;
		if (
			typeof teamsRootInput !== "string" ||
			!isAbsolute(teamsRootInput) ||
			!isSafeCleanupId(sessionId) ||
			!isSafeCleanupId(leaseId) ||
			typeof assertWritable !== "function" ||
			typeof readCatalog !== "function" ||
			!isRecord(capturedLease) ||
			capturedLease.sessionId !== sessionId ||
			capturedLease.leaseId !== leaseId
		)
			return deny();

		const canonicalRoot = realpathSync(teamsRootInput);
		const rootStats = statSync(canonicalRoot);
		if (!rootStats.isDirectory()) deny();
		const rootIdentity = pathIdentity(rootStats);
		const assertRootBinding = (): void => {
			const currentCanonical = realpathSync(teamsRootInput);
			const currentStats = statSync(currentCanonical);
			if (
				currentCanonical !== canonicalRoot ||
				!currentStats.isDirectory() ||
				!isDeepStrictEqual(pathIdentity(currentStats), rootIdentity)
			)
				deny();
		};
		const callWritable = (): void => assertSynchronousVoid(assertWritable(sessionId));
		const initialCatalog = readStrictCatalog(readCatalog);
		if (initialCatalog.sessions.filter((lease) => lease.leaseId === leaseId).length !== 1) deny();
		const initialLease = initialCatalog.sessions.find((lease) => lease.leaseId === leaseId);
		if (!initialLease || !isDeepStrictEqual(initialLease, capturedLease)) deny();
		const seenRemovedPaths = new Set<string>();
		const retainRemovedPaths = (catalog: ProjectCleanupCatalogV1): void => {
			const current = new Set(catalog.pathFences);
			for (const unit of catalog.units) {
				if (unit.runDirRemoved) current.add(unitRunPath(unit));
				if (unit.sessionDirRemoved) current.add(unitSessionPath(unit));
			}
			if (current.size > MAX_TARGET_PATHS || [...seenRemovedPaths].some((path) => !current.has(path))) deny();
			for (const path of current) seenRemovedPaths.add(path);
		};
		retainRemovedPaths(initialCatalog);
		const capturedRootId = initialCatalog.rootId;
		callWritable();
		assertRootBinding();

		return (input: ReferencePublicationInput): void => {
			try {
				callWritable();
				assertRootBinding();
				const catalog = readStrictCatalog(readCatalog);
				if (catalog.rootId !== capturedRootId) deny();
				const matchingLeases = catalog.sessions.filter((lease) => lease.leaseId === leaseId);
				if (matchingLeases.length !== 1 || !isDeepStrictEqual(matchingLeases[0], capturedLease)) deny();
				retainRemovedPaths(catalog);
				const paths = checkedCatalogPaths(catalog, canonicalRoot);
				assertIncomingReferences(input, sessionId, paths);
				assertRootBinding();
			} catch {
				throw new Error(PUBLICATION_ERROR);
			}
		};
	} catch {
		throw new Error(PUBLICATION_ERROR);
	}
}
