// Read-only, synchronous reference inventory for native cleanup callers.
// This is evidence only: callers must already hold the shared run-store gate
// and separately prove every publisher and runtime resource participates.

import { createHash } from "node:crypto";
import { lstatSync, opendirSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, types } from "node:util";
import { coerceRegistryEntry, isIncompatibleRegistryEntry, isValidNativeWriterId } from "../app/run-registry.js";
import {
	type CleanupOutputProof,
	type CleanupReferenceProof,
	type CleanupRuntimeUnitV1,
	hasCompleteNativeCleanupRunIndexReceipt,
	isProjectCleanupCatalog,
	isSafeCleanupId,
	PROJECT_CLEANUP_MAX_CATALOG_BYTES,
	type ProjectCleanupCatalogV1,
} from "../domain/project-cleanup.js";
import { type BoardTask, parseBoardTask } from "../domain/task-board.js";
import { parseWorkflowArtifactManifestV1 } from "../domain/workflow-artifact.js";
import { readArtifactNoFollow } from "./artifact-io.js";

const MAX_STORE_ROWS = 4096;
const MAX_RUNTIME_ROWS = 4096;
const MAX_TEAM_DIRS = 512;
const MAX_TASKS = 4096;
const MAX_TASK_BYTES = 1024 * 1024;
const MAX_TOTAL_TASK_BYTES = 16 * 1024 * 1024;
const MAX_JSON_DEPTH = 32;
const MAX_INVENTORY_JSON_BYTES = 32 * 1024 * 1024;
const MAX_VISITED_FIELDS = 65_536;
const MAX_PATH_LENGTH = 4096;
const MAX_ANCESTOR_PROBES = 32;
const MAX_CANDIDATE_PATHS = 8192;
const MAX_TOTAL_OUTPUT_BYTES = 64 * 1024 * 1024;
const MAX_TASK_DIRECTORY_ENTRIES = MAX_TASKS + 16;

export interface NativeCleanupReferenceEvidence {
	runDir: CleanupReferenceProof;
	sessionDir: CleanupReferenceProof;
	outputs: CleanupOutputProof;
}

export interface NativeCleanupRuntimeInventory {
	state: "complete" | "unknown";
	/** Full captured runtime state, including queued admissions and resume intents. */
	records: readonly unknown[];
}

/**
 * Concrete native ports. Callback identities are captured once; missing or
 * asynchronous ports fail closed. readRunStoreSnapshot must retain raw rows.
 */
export interface CreateNativeCleanupReferenceReaderOptions {
	teamsRoot?: string;
	configCwd?: string;
	assertCurrent?: () => unknown;
	readCatalog?: () => unknown;
	readRunStoreSnapshot?: () => unknown;
	readRuntimeInventory?: () => unknown;
	readWorkflowSync?: (runId: string) => unknown;
}

interface ReaderBindings {
	teamsRootInput: string;
	teamsRoot: string;
	teamsIdentity: FileIdentity;
	configCwdInput: string;
	configCwd: string;
	configIdentity: FileIdentity;
}

interface FileIdentity {
	dev: string;
	ino: string;
}

interface CanonicalPath {
	path: string;
	exists: boolean;
}

interface PathRoleTarget {
	role: "runDir" | "sessionDir";
	path: string;
}

interface Bounds {
	inventoryBytes: number;
	visited: number;
	candidatePaths: number;
	taskBytes: number;
	outputBytes: number;
}

class UnknownEvidenceError extends Error {}

function unknownEvidence(): NativeCleanupReferenceEvidence {
	return { runDir: "unknown", sessionDir: "unknown", outputs: "unknown" };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	if (!isRecord(value)) return false;
	const prototype = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
	return Object.keys(value).every((key) => allowed.includes(key));
}

function isThenable(value: unknown): boolean {
	if ((typeof value !== "object" || value === null) && typeof value !== "function") return false;
	if (types.isProxy(value)) throw new UnknownEvidenceError("Proxy evidence is not a JSON snapshot");
	const descriptor = Object.getOwnPropertyDescriptor(value, "then");
	if (types.isPromise(value)) {
		// Never assimilate through source.then/catch (including subclass overrides).
		// Both outcomes discard payloads instead of adopting another source value.
		void Reflect.apply(Promise.prototype.then, value, [() => undefined, () => undefined]);
		return true;
	}
	if (descriptor && !Object.hasOwn(descriptor, "value"))
		throw new UnknownEvidenceError("Accessor evidence is not a JSON snapshot");
	return typeof descriptor?.value === "function";
}

function invokeSync<T>(callback: (() => T) | undefined, receiver: unknown): T {
	if (typeof callback !== "function") throw new UnknownEvidenceError("Missing native cleanup evidence source");
	let value: unknown;
	try {
		value = callback.call(receiver);
	} catch {
		throw new UnknownEvidenceError("Native cleanup evidence source threw");
	}
	if (isThenable(value)) throw new UnknownEvidenceError("Native cleanup evidence source was asynchronous");
	return value as T;
}

function invokeWorkflowSync(
	callback: ((runId: string) => unknown) | undefined,
	receiver: unknown,
	runId: string,
): unknown {
	if (typeof callback !== "function") throw new UnknownEvidenceError("Missing workflow output reader");
	let value: unknown;
	try {
		value = callback.call(receiver, runId);
	} catch {
		throw new UnknownEvidenceError("Workflow output reader threw");
	}
	if (isThenable(value)) throw new UnknownEvidenceError("Workflow output reader was asynchronous");
	return value;
}

function chargeInventoryString(value: string, bounds: Bounds): void {
	const remaining = MAX_INVENTORY_JSON_BYTES - bounds.inventoryBytes;
	// Reject by code-unit length first, before scanning/duplicating an oversized string.
	if (value.length > remaining) throw new UnknownEvidenceError("Inventory byte bound exceeded");
	bounds.inventoryBytes += Buffer.byteLength(value, "utf8") + 2;
	if (bounds.inventoryBytes > MAX_INVENTORY_JSON_BYTES) throw new UnknownEvidenceError("Inventory byte bound exceeded");
}

function assertJsonBounds(value: unknown, bounds: Bounds, depth = 0, ancestors = new Set<object>()): void {
	if (depth > MAX_JSON_DEPTH) throw new UnknownEvidenceError("JSON inventory depth bound exceeded");
	if (typeof value === "string") {
		chargeInventoryString(value, bounds);
		return;
	}
	if (++bounds.inventoryBytes > MAX_INVENTORY_JSON_BYTES)
		throw new UnknownEvidenceError("Inventory byte bound exceeded");
	if (value === null || typeof value === "boolean") return;
	if (typeof value === "number") {
		if (!Number.isFinite(value)) throw new UnknownEvidenceError("Non-finite JSON inventory value");
		return;
	}
	if (value === undefined) return;
	if (typeof value !== "object") throw new UnknownEvidenceError("Non-JSON inventory value");
	if (ancestors.has(value)) throw new UnknownEvidenceError("Cyclic inventory value");
	ancestors.add(value);
	if (types.isProxy(value)) throw new UnknownEvidenceError("Proxy inventory object");
	if (Array.isArray(value)) {
		if (value.length > MAX_VISITED_FIELDS) throw new UnknownEvidenceError("Inventory array bound exceeded");
	} else if (!isPlainRecord(value)) throw new UnknownEvidenceError("Opaque inventory object");
	for (const key in value) {
		if (!Object.hasOwn(value, key)) continue;
		const descriptor = Object.getOwnPropertyDescriptor(value, key);
		if (!descriptor || !Object.hasOwn(descriptor, "value"))
			throw new UnknownEvidenceError("Accessor inventory property");
		chargeInventoryString(key, bounds);
		if (++bounds.visited > MAX_VISITED_FIELDS) throw new UnknownEvidenceError("Inventory field bound exceeded");
		assertJsonBounds(descriptor.value, bounds, depth + 1, ancestors);
	}

	ancestors.delete(value);
}

function cloneJson<T>(value: T): T {
	try {
		return structuredClone(value);
	} catch {
		throw new UnknownEvidenceError("Inventory could not be detached");
	}
}

function fileIdentity(path: string): FileIdentity {
	const stats = statSync(path);
	return { dev: String(stats.dev), ino: String(stats.ino) };
}

function captureDirectory(
	pathValue: unknown,
	requirePlainFinal: boolean,
): {
	input: string;
	canonical: string;
	identity: FileIdentity;
} {
	if (typeof pathValue !== "string" || !isAbsolute(pathValue) || pathValue.length > MAX_PATH_LENGTH)
		throw new UnknownEvidenceError("Invalid captured cleanup root");
	const input = resolve(pathValue);
	const linkStats = lstatSync(input);
	if (requirePlainFinal && (linkStats.isSymbolicLink() || !linkStats.isDirectory()))
		throw new UnknownEvidenceError("Captured cleanup root is not a plain directory");
	const canonical = realpathSync(input);
	const stats = statSync(canonical);
	if (!stats.isDirectory()) throw new UnknownEvidenceError("Captured cleanup scope is not a directory");
	return { input, canonical, identity: { dev: String(stats.dev), ino: String(stats.ino) } };
}

function assertDirectoryBinding(
	input: string,
	canonical: string,
	identity: FileIdentity,
	requirePlainFinal: boolean,
): void {
	const linkStats = lstatSync(input);
	if (requirePlainFinal && (linkStats.isSymbolicLink() || !linkStats.isDirectory()))
		throw new UnknownEvidenceError("Cleanup root binding changed");
	if (realpathSync(input) !== canonical) throw new UnknownEvidenceError("Cleanup canonical scope changed");
	const current = fileIdentity(canonical);
	if (current.dev !== identity.dev || current.ino !== identity.ino)
		throw new UnknownEvidenceError("Cleanup scope inode changed");
}

function safeCaptureBindings(options: CreateNativeCleanupReferenceReaderOptions): ReaderBindings {
	const teams = captureDirectory(options.teamsRoot, true);
	const config = captureDirectory(options.configCwd, false);
	return {
		teamsRootInput: teams.input,
		teamsRoot: teams.canonical,
		teamsIdentity: teams.identity,
		configCwdInput: config.input,
		configCwd: config.canonical,
		configIdentity: config.identity,
	};
}

function assertBindings(bindings: ReaderBindings): void {
	assertDirectoryBinding(bindings.teamsRootInput, bindings.teamsRoot, bindings.teamsIdentity, true);
	assertDirectoryBinding(bindings.configCwdInput, bindings.configCwd, bindings.configIdentity, false);
}

function callCurrentScope(callback: (() => unknown) | undefined, receiver: unknown): void {
	const result = invokeSync(callback, receiver);
	if (result === false) throw new UnknownEvidenceError("Captured native scope is no longer current");
}

function readStrictCatalog(
	callback: (() => unknown) | undefined,
	receiver: unknown,
	bounds: Bounds,
): ProjectCleanupCatalogV1 {
	const raw = invokeSync(callback, receiver);
	assertJsonBounds(raw, bounds);
	const detached = cloneJson(raw);
	let serialized: string;
	try {
		serialized = JSON.stringify(detached);
	} catch {
		throw new UnknownEvidenceError("Catalog could not be serialized");
	}
	if (typeof serialized !== "string" || Buffer.byteLength(serialized, "utf8") > PROJECT_CLEANUP_MAX_CATALOG_BYTES)
		throw new UnknownEvidenceError("Cleanup catalog exceeds its 4 MiB bound");
	let parsed: unknown;
	try {
		parsed = JSON.parse(serialized);
	} catch {
		throw new UnknownEvidenceError("Cleanup catalog is not strict JSON");
	}
	if (!isProjectCleanupCatalog(parsed)) throw new UnknownEvidenceError("Cleanup catalog is not current and strict");
	return parsed;
}

function canonicalizePath(pathValue: string): CanonicalPath {
	if (pathValue.length === 0 || pathValue.length > MAX_PATH_LENGTH || !isAbsolute(pathValue))
		throw new UnknownEvidenceError("Invalid reference path");
	let candidate = resolve(pathValue);
	const missing: string[] = [];
	for (let probe = 0; probe < MAX_ANCESTOR_PROBES; probe++) {
		try {
			lstatSync(candidate);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "ENOENT" && code !== "ENOTDIR") throw new UnknownEvidenceError("Reference path is unresolved");
			const parent = resolve(candidate, "..");
			if (parent === candidate) throw new UnknownEvidenceError("Reference path has no resolvable ancestor");
			const segment = candidate.slice(parent.length + (parent.endsWith(sep) ? 0 : sep.length));
			if (!segment || segment === "." || segment === "..")
				throw new UnknownEvidenceError("Reference path has an invalid missing component");
			missing.push(segment);
			candidate = parent;
			continue;
		}
		let canonical: string;
		let stats: ReturnType<typeof statSync>;
		try {
			canonical = realpathSync(candidate);
			stats = statSync(canonical);
		} catch {
			throw new UnknownEvidenceError("Reference path contains a dangling or cyclic symlink");
		}
		if (missing.length > 0 && !stats.isDirectory())
			throw new UnknownEvidenceError("Reference path descends through a non-directory");
		const path = resolve(canonical, ...missing.reverse());
		if (path.length > MAX_PATH_LENGTH) throw new UnknownEvidenceError("Canonical reference path exceeds its bound");
		return { path, exists: missing.length === 0 };
	}
	throw new UnknownEvidenceError("Reference ancestor probe bound exceeded");
}

function withinOrEqual(root: string, candidate: string): boolean {
	const rel = relative(root, candidate);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function asciiFold(value: string): string {
	return value.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

function relatedByPath(a: string, b: string): boolean {
	return withinOrEqual(a, b) || withinOrEqual(b, a);
}

function asciiCaseRelated(a: string, b: string): boolean {
	return relatedByPath(asciiFold(a), asciiFold(b));
}

function literalPathCandidates(literal: string, teamsRoot: string, configCwd: string, bounds: Bounds): string[] {
	if (typeof literal !== "string" || literal.length === 0 || literal.length > MAX_PATH_LENGTH)
		throw new UnknownEvidenceError("Invalid literal path reference");
	let candidates: string[];
	if (/^file:/i.test(literal)) {
		let parsed: URL;
		try {
			parsed = new URL(literal);
			if (parsed.protocol !== "file:") throw new Error("Not file URL");
			candidates = [fileURLToPath(parsed)];
		} catch {
			throw new UnknownEvidenceError("Invalid file URL reference");
		}
	} else {
		if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(literal))
			throw new UnknownEvidenceError("Non-file URL used as a filesystem path");
		candidates = isAbsolute(literal) ? [resolve(literal)] : [resolve(teamsRoot, literal), resolve(configCwd, literal)];
	}
	for (const candidate of candidates) {
		if (candidate.length === 0 || candidate.length > MAX_PATH_LENGTH)
			throw new UnknownEvidenceError("Resolved reference path exceeds its bound");
		if (++bounds.candidatePaths > MAX_CANDIDATE_PATHS) throw new UnknownEvidenceError("Candidate path bound exceeded");
	}
	return [...new Set(candidates)];
}

const TASK_TOP_KEYS = [
	"schemaVersion",
	"id",
	"workUnitId",
	"recoveryBudget",
	"code",
	"title",
	"description",
	"status",
	"dependencies",
	"owner",
	"ownerMembershipId",
	"ownerReservationId",
	"assignee",
	"reviewRequested",
	"executionPlan",
	"requirementRevision",
	"spec",
	"context",
	"outcome",
	"attempts",
	"createdAt",
	"updatedAt",
] as const;
const SPEC_KEYS = ["acceptanceCriteria", "scope", "constraints", "expectedOutput"] as const;
const SCOPE_KEYS = ["paths", "outOfScope"] as const;
const CONTEXT_KEYS = ["background", "decisions", "references"] as const;
const REFERENCE_KEYS = ["kind", "target", "note"] as const;
const OUTCOME_KEYS = ["summary", "artifacts", "verification", "remainingIssues"] as const;
const VERIFICATION_KEYS = ["check", "outcome", "evidence"] as const;
const ATTEMPT_KEYS = [
	"runId",
	"workUnitId",
	"reservationKind",
	"teammateName",
	"membershipId",
	"reservationId",
	"startedAt",
	"settledAt",
	"status",
	"resultFile",
	"error",
	"partialResult",
	"requirementRevision",
	"requirementSnapshot",
	"result",
] as const;
const SNAPSHOT_KEYS = ["title", "description", "dependencies", "executionPlan", "spec", "context"] as const;
const EXECUTION_PLAN_KEYS = ["type", "name", "color", "model", "maxTurns"] as const;
const RECOVERY_BUDGET_KEYS = [
	"version",
	"reservationBaseline",
	"initialReserved",
	"correctiveReserved",
	"grants",
] as const;
const GRANT_KEYS = ["grantId", "grantedAt", "reason", "source"] as const;

function strictTaskShape(raw: unknown): raw is Record<string, unknown> {
	if (!isPlainRecord(raw) || !hasOnlyKeys(raw, TASK_TOP_KEYS)) return false;
	const checkSpec = (value: unknown): boolean =>
		isPlainRecord(value) &&
		hasOnlyKeys(value, SPEC_KEYS) &&
		(value.scope === undefined || (isPlainRecord(value.scope) && hasOnlyKeys(value.scope, SCOPE_KEYS)));
	const checkContext = (value: unknown): boolean =>
		isPlainRecord(value) &&
		hasOnlyKeys(value, CONTEXT_KEYS) &&
		(value.references === undefined ||
			(Array.isArray(value.references) &&
				value.references.every((reference) => isPlainRecord(reference) && hasOnlyKeys(reference, REFERENCE_KEYS))));
	const checkOutcome = (value: unknown): boolean =>
		isPlainRecord(value) &&
		hasOnlyKeys(value, OUTCOME_KEYS) &&
		(value.verification === undefined ||
			(Array.isArray(value.verification) &&
				value.verification.every((item) => isPlainRecord(item) && hasOnlyKeys(item, VERIFICATION_KEYS))));
	const checkPlan = (value: unknown): boolean => isPlainRecord(value) && hasOnlyKeys(value, EXECUTION_PLAN_KEYS);
	if (
		(raw.spec !== undefined && !checkSpec(raw.spec)) ||
		(raw.context !== undefined && !checkContext(raw.context)) ||
		(raw.outcome !== undefined && !checkOutcome(raw.outcome)) ||
		(raw.executionPlan !== undefined && !checkPlan(raw.executionPlan)) ||
		(raw.attempts !== undefined &&
			(!Array.isArray(raw.attempts) ||
				!raw.attempts.every((attempt) => {
					if (!isPlainRecord(attempt) || !hasOnlyKeys(attempt, ATTEMPT_KEYS)) return false;
					const snapshot = attempt.requirementSnapshot;
					if (
						!isPlainRecord(snapshot) ||
						!hasOnlyKeys(snapshot, SNAPSHOT_KEYS) ||
						!checkSpec(snapshot.spec) ||
						!checkContext(snapshot.context) ||
						(snapshot.executionPlan !== undefined && !checkPlan(snapshot.executionPlan))
					)
						return false;
					return attempt.result === undefined || checkOutcome(attempt.result);
				}))) ||
		(raw.recoveryBudget !== undefined &&
			(!isPlainRecord(raw.recoveryBudget) ||
				!hasOnlyKeys(raw.recoveryBudget, RECOVERY_BUDGET_KEYS) ||
				!Array.isArray(raw.recoveryBudget.grants) ||
				!raw.recoveryBudget.grants.every((grant) => isPlainRecord(grant) && hasOnlyKeys(grant, GRANT_KEYS))))
	)
		return false;
	return true;
}

function addTaskPathTargets(
	task: BoardTask,
	options: { teamsRoot: string; configCwd: string },
	bounds: Bounds,
): readonly string[] {
	const paths = extractNativeReferencePaths(task, options);
	bounds.candidatePaths += paths.length;
	if (bounds.candidatePaths > MAX_CANDIDATE_PATHS) throw new UnknownEvidenceError("Candidate path bound exceeded");
	return paths;
}

/**
 * Extract only structured task path fields, resolving absolute, teams-root,
 * workspace-relative and local file:// values. Prose is never searched.
 */
export function extractNativeReferencePaths(
	value: unknown,
	options: { teamsRoot: string; configCwd: string },
): readonly string[] {
	if (!isPlainRecord(value)) throw new TypeError("Task reference source must be a plain object");
	if (
		typeof options?.teamsRoot !== "string" ||
		typeof options.configCwd !== "string" ||
		!isAbsolute(options.teamsRoot) ||
		!isAbsolute(options.configCwd)
	)
		throw new TypeError("Task reference roots must be absolute paths");
	const targets: Array<{ value: string; mode: "path" | "url" }> = [];
	const addList = (parent: unknown, key: string): void => {
		if (!isPlainRecord(parent) || !Object.hasOwn(parent, key) || parent[key] === undefined) return;
		const value = parent[key];
		if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string"))
			throw new TypeError(`Malformed structured task path field: ${key}`);
		for (const entry of value) targets.push({ value: entry, mode: "path" });
	};
	const addPath = (parent: unknown, key: string): void => {
		if (!isPlainRecord(parent) || !Object.hasOwn(parent, key) || parent[key] === undefined) return;
		const value = parent[key];
		if (typeof value !== "string") throw new TypeError(`Malformed structured task path field: ${key}`);
		targets.push({ value, mode: "path" });
	};
	const addContext = (context: unknown): void => {
		if (!isPlainRecord(context) || context.references === undefined) return;
		if (!Array.isArray(context.references)) throw new TypeError("Malformed task references");
		for (const reference of context.references) {
			if (!isPlainRecord(reference) || typeof reference.kind !== "string" || typeof reference.target !== "string")
				throw new TypeError("Malformed task reference");
			if (reference.kind === "file" || reference.kind === "artifact")
				targets.push({ value: reference.target, mode: "path" });
			else if (reference.kind === "url" && /^file:/i.test(reference.target))
				targets.push({ value: reference.target, mode: "url" });
		}
	};
	const addSpec = (spec: unknown): void => {
		if (!isPlainRecord(spec) || spec.scope === undefined) return;
		if (!isPlainRecord(spec.scope)) throw new TypeError("Malformed task scope");
		addList(spec.scope, "paths");
		addList(spec.scope, "outOfScope");
	};
	const addOutcome = (outcome: unknown): void => addList(outcome, "artifacts");

	addContext(value.context);
	addSpec(value.spec);
	addOutcome(value.outcome);
	if (value.attempts !== undefined) {
		if (!Array.isArray(value.attempts)) throw new TypeError("Malformed task attempts");
		for (const attempt of value.attempts) {
			if (!isPlainRecord(attempt)) throw new TypeError("Malformed task attempt");
			addPath(attempt, "resultFile");
			addOutcome(attempt.result);
			const snapshot = attempt.requirementSnapshot;
			if (snapshot !== undefined) {
				if (!isPlainRecord(snapshot)) throw new TypeError("Malformed historical task requirements");
				addContext(snapshot.context);
				addSpec(snapshot.spec);
			}
		}
	}

	const result: string[] = [];
	const seen = new Set<string>();
	for (const target of targets) {
		if (target.mode === "url" && !/^file:/i.test(target.value)) continue;
		let candidates: string[];
		if (target.mode === "url") {
			try {
				candidates = [fileURLToPath(new URL(target.value))];
			} catch {
				throw new TypeError("Invalid local file URL in task reference");
			}
		} else {
			const localBounds: Bounds = { inventoryBytes: 0, visited: 0, candidatePaths: 0, taskBytes: 0, outputBytes: 0 };
			candidates = literalPathCandidates(
				target.value,
				resolve(options.teamsRoot),
				resolve(options.configCwd),
				localBounds,
			);
		}
		for (const candidate of candidates) {
			if (candidate.length > MAX_PATH_LENGTH) throw new TypeError("Task reference path exceeds its bound");
			if (!seen.has(candidate)) {
				seen.add(candidate);
				result.push(candidate);
				if (result.length > MAX_CANDIDATE_PATHS) throw new TypeError("Task reference path bound exceeded");
			}
		}
	}
	return result;
}

function identityOfLstat(path: string): { dev: string; ino: string; size: number; mtimeMs: number; ctimeMs: number } {
	const stats = lstatSync(path);
	return {
		dev: String(stats.dev),
		ino: String(stats.ino),
		size: stats.size,
		mtimeMs: stats.mtimeMs,
		ctimeMs: stats.ctimeMs,
	};
}

function sameSnapshot(a: ReturnType<typeof identityOfLstat>, b: ReturnType<typeof identityOfLstat>): boolean {
	return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

function listDirectory(path: string, maxEntries: number): string[] {
	const directory = opendirSync(path);
	const names: string[] = [];
	try {
		for (;;) {
			const entry = directory.readSync();
			if (!entry) break;
			if (names.length >= maxEntries) throw new UnknownEvidenceError("Directory listing bound exceeded");
			names.push(entry.name);
		}
	} finally {
		directory.closeSync();
	}
	return names.sort();
}

function isMissing(error: unknown): boolean {
	return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

function assertPlainDirectory(path: string): boolean {
	try {
		const stats = lstatSync(path);
		if (!stats.isDirectory() || stats.isSymbolicLink())
			throw new UnknownEvidenceError("Task inventory contains a symlink");
		return true;
	} catch (error) {
		if (isMissing(error)) return false;
		if (error instanceof UnknownEvidenceError) throw error;
		throw new UnknownEvidenceError("Task directory is not safely readable");
	}
}

function checkTaskDirEntries(path: string, names: readonly string[]): string[] {
	const taskFiles: string[] = [];
	for (const name of names) {
		const absolute = resolve(path, name);
		let stats: ReturnType<typeof lstatSync>;
		try {
			stats = lstatSync(absolute);
		} catch {
			throw new UnknownEvidenceError("Task directory listing changed");
		}
		if (stats.isSymbolicLink()) throw new UnknownEvidenceError("Task inventory contains a symlink");
		if (name === "board.json") {
			if (!stats.isFile() || stats.size > MAX_TASK_BYTES)
				throw new UnknownEvidenceError("Task board counter is not a bounded regular file");
			continue;
		}
		if (name === "board.lock" || name === "board.lock.mutation")
			throw new UnknownEvidenceError("Task board writer lock makes inventory uncertain");
		if (name.startsWith(".") || name.endsWith(".tmp"))
			throw new UnknownEvidenceError("Task board temporary file makes inventory uncertain");
		if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.json$/.test(name) || !stats.isFile())
			throw new UnknownEvidenceError("Unexpected task directory entry");
		if (stats.size > MAX_TASK_BYTES) throw new UnknownEvidenceError("Task file exceeds its 1 MiB bound");
		taskFiles.push(name);
		if (taskFiles.length > MAX_TASKS) throw new UnknownEvidenceError("Task inventory row bound exceeded");
	}
	return taskFiles;
}

function readTaskBytes(teamsRoot: string, relativePath: string, absolutePath: string, maxBytes: number): Buffer {
	let before: ReturnType<typeof identityOfLstat>;
	try {
		before = identityOfLstat(absolutePath);
	} catch {
		throw new UnknownEvidenceError("Task file disappeared before no-follow read");
	}
	const initialStats = lstatSync(absolutePath);
	if (!initialStats.isFile() || initialStats.isSymbolicLink())
		throw new UnknownEvidenceError("Task path is not a regular no-follow file");
	let bytes: Buffer;
	try {
		bytes = readArtifactNoFollow(teamsRoot, relativePath, maxBytes, "Task board file");
	} catch {
		throw new UnknownEvidenceError("Task file no-follow read failed");
	}
	let after: ReturnType<typeof identityOfLstat>;
	try {
		after = identityOfLstat(absolutePath);
	} catch {
		throw new UnknownEvidenceError("Task file changed during inventory");
	}
	if (!sameSnapshot(before, after)) throw new UnknownEvidenceError("Task file changed during inventory");
	return bytes;
}

function utf8Json(bytes: Buffer): unknown {
	let text: string;
	try {
		text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
		return JSON.parse(text);
	} catch {
		throw new UnknownEvidenceError("Task file is not strict UTF-8 JSON");
	}
}

function scanTaskInventory(
	teamsRoot: string,
	configCwd: string,
	bounds: Bounds,
	runIds: ReadonlySet<string>,
	markPaths: (paths: readonly string[]) => void,
): { activeAttempt: boolean } {
	const teamRoot = resolve(teamsRoot, "t");
	if (!assertPlainDirectory(teamRoot)) return { activeAttempt: false };
	const teamRootBefore = identityOfLstat(teamRoot);
	const teams = listDirectory(teamRoot, MAX_TEAM_DIRS);
	if (teams.length > MAX_TEAM_DIRS) throw new UnknownEvidenceError("Team directory bound exceeded");
	let totalTasks = 0;
	let activeAttempt = false;
	const directorySnapshots: Array<{ path: string; names: string[]; identity: ReturnType<typeof identityOfLstat> }> = [];
	const teamSnapshots: Array<{ path: string; identity: ReturnType<typeof identityOfLstat> }> = [];
	for (const teamId of teams) {
		if (!isSafeCleanupId(teamId)) throw new UnknownEvidenceError("Unexpected project team directory");
		const teamDir = resolve(teamRoot, teamId);
		if (!assertPlainDirectory(teamDir)) throw new UnknownEvidenceError("Team directory disappeared");
		teamSnapshots.push({ path: teamDir, identity: identityOfLstat(teamDir) });
		const tasksDir = resolve(teamDir, "tasks");
		if (!assertPlainDirectory(tasksDir)) continue;
		const tasksBefore = identityOfLstat(tasksDir);
		const names = listDirectory(tasksDir, MAX_TASK_DIRECTORY_ENTRIES);
		const files = checkTaskDirEntries(tasksDir, names);
		totalTasks += files.length;
		if (totalTasks > MAX_TASKS) throw new UnknownEvidenceError("Total task inventory bound exceeded");
		directorySnapshots.push({ path: tasksDir, names, identity: tasksBefore });
		for (const filename of files) {
			const id = filename.slice(0, -".json".length);
			const absolutePath = resolve(tasksDir, filename);
			const relativePath = relative(teamsRoot, absolutePath).split(sep).join("/");
			const remainingBytes = MAX_TOTAL_TASK_BYTES - bounds.taskBytes;
			if (remainingBytes <= 0) throw new UnknownEvidenceError("Total task bytes bound exceeded");
			const bytes = readTaskBytes(teamsRoot, relativePath, absolutePath, Math.min(MAX_TASK_BYTES, remainingBytes));
			bounds.taskBytes += bytes.byteLength;
			if (bounds.taskBytes > MAX_TOTAL_TASK_BYTES) throw new UnknownEvidenceError("Total task bytes bound exceeded");
			const raw = utf8Json(bytes);
			assertJsonBounds(raw, bounds);
			if (!strictTaskShape(raw)) throw new UnknownEvidenceError("Task contains an opaque or unexpected field");
			const task = parseBoardTask(raw);
			if (!task || task.id !== id || !isSafeCleanupId(id))
				throw new UnknownEvidenceError("Task filename and strict parsed identity disagree");
			markPaths(addTaskPathTargets(task, { teamsRoot, configCwd }, bounds));
			for (const attempt of task.attempts) {
				if (attempt.status === "running" && runIds.has(attempt.runId)) activeAttempt = true;
			}
		}
	}
	if (listDirectory(teamRoot, MAX_TEAM_DIRS).join("\0") !== teams.join("\0"))
		throw new UnknownEvidenceError("Project team directory listing changed");
	if (!sameSnapshot(teamRootBefore, identityOfLstat(teamRoot)))
		throw new UnknownEvidenceError("Project team directory changed during inventory");
	for (const snapshot of teamSnapshots) {
		if (!sameSnapshot(snapshot.identity, identityOfLstat(snapshot.path)))
			throw new UnknownEvidenceError("Team directory changed during inventory");
	}
	for (const snapshot of directorySnapshots) {
		if (listDirectory(snapshot.path, MAX_TASK_DIRECTORY_ENTRIES).join("\0") !== snapshot.names.join("\0"))
			throw new UnknownEvidenceError("Task listing changed during inventory");
		if (!sameSnapshot(snapshot.identity, identityOfLstat(snapshot.path)))
			throw new UnknownEvidenceError("Task directory changed during inventory");
	}
	return { activeAttempt };
}

const REGISTRY_TOP_KEYS = [
	"id",
	"type",
	"description",
	"teammateName",
	"membershipId",
	"nativeWriterId",
	"teammateColor",
	"status",
	"backend",
	"handle",
	"model",
	"modelFallback",
	"sessionFile",
	"resultFile",
	"result",
	"resultTruncated",
	"resultOriginalLength",
	"error",
	"recoveryError",
	"cleanupProof",
	"cwd",
	"configCwd",
	"owner",
	"delivery",
	"startedAt",
	"completedAt",
	"parentSession",
	"toolUses",
	"turns",
	"usage",
	"isBackground",
	"resultConsumed",
	"worktreeReleased",
	"worktree",
	"worktreeResult",
	"budgetTimeout",
	"budgetIdleTimeout",
	"budgetStartedAt",
	"budgetLastOutputAt",
	"budgetExhausted",
	"budgetSeconds",
] as const;
const HANDLE_KEYS = [
	"kind",
	"childId",
	"socketPath",
	"token",
	"runDir",
	"launcher",
	"preChild",
	"viewer",
	"sessionFile",
] as const;
const LAUNCHER_KEYS = ["kind", "childId", "pid", "paneId", "terminalId", "socketPath", "identity"] as const;
const PRE_CHILD_KEYS = ["version", "context", "launchInvoked", "observationRequired", "observation"] as const;
const PRE_CHILD_CONTEXT_KEYS = ["childId", "runId", "runDir", "sessionDir", "membershipId"] as const;
const WORKTREE_KEYS = ["baseRepo", "path", "checkoutRoot", "baseSha", "branch"] as const;
const WORKTREE_RESULT_KEYS = [
	"branch",
	"hasChanges",
	"baseSha",
	"commitSha",
	"commits",
	"cherryPickCommand",
	"path",
] as const;

function requirePathField(container: Record<string, unknown>, key: string, output: string[]): void {
	if (!Object.hasOwn(container, key) || container[key] === undefined) return;
	if (typeof container[key] !== "string") throw new UnknownEvidenceError(`Malformed explicit path field ${key}`);
	output.push(container[key] as string);
}

function registryRowPaths(row: Record<string, unknown>): string[] {
	if (!hasOnlyKeys(row, REGISTRY_TOP_KEYS)) throw new UnknownEvidenceError("Run-store row has unknown fields");
	const output: string[] = [];
	requirePathField(row, "sessionFile", output);
	requirePathField(row, "resultFile", output);
	if (row.handle !== undefined) {
		if (!isPlainRecord(row.handle) || !hasOnlyKeys(row.handle, HANDLE_KEYS))
			throw new UnknownEvidenceError("Run-store handle is opaque");
		const handle = row.handle;
		for (const key of ["runDir", "socketPath", "sessionFile"] as const) requirePathField(handle, key, output);
		for (const key of ["launcher", "viewer"] as const) {
			if (handle[key] === undefined) continue;
			const launcher = handle[key];
			if (!isPlainRecord(launcher) || !hasOnlyKeys(launcher, LAUNCHER_KEYS))
				throw new UnknownEvidenceError("Run-store launcher handle is opaque");
			requirePathField(launcher, "socketPath", output);
		}
		if (handle.preChild !== undefined) {
			const preChild = handle.preChild;
			if (!isPlainRecord(preChild) || !hasOnlyKeys(preChild, PRE_CHILD_KEYS) || !isPlainRecord(preChild.context))
				throw new UnknownEvidenceError("Run-store pre-child handle is opaque");
			if (!hasOnlyKeys(preChild.context, PRE_CHILD_CONTEXT_KEYS))
				throw new UnknownEvidenceError("Run-store pre-child context is opaque");
			requirePathField(preChild.context, "runDir", output);
			requirePathField(preChild.context, "sessionDir", output);
		}
	}
	if (row.worktree !== undefined) {
		if (!isPlainRecord(row.worktree) || !hasOnlyKeys(row.worktree, WORKTREE_KEYS))
			throw new UnknownEvidenceError("Run-store worktree metadata is opaque");
		for (const key of ["baseRepo", "path", "checkoutRoot"] as const) requirePathField(row.worktree, key, output);
	}
	if (row.worktreeResult !== undefined) {
		if (!isPlainRecord(row.worktreeResult) || !hasOnlyKeys(row.worktreeResult, WORKTREE_RESULT_KEYS))
			throw new UnknownEvidenceError("Run-store worktree result is opaque");
		requirePathField(row.worktreeResult, "path", output);
	}
	return output;
}

function validOptionalString(row: Record<string, unknown>, key: string): boolean {
	return row[key] === undefined || typeof row[key] === "string";
}

function validOptionalNumber(row: Record<string, unknown>, key: string, integer = false): boolean {
	const value = row[key];
	return (
		value === undefined ||
		(typeof value === "number" && Number.isFinite(value) && value >= 0 && (!integer || Number.isSafeInteger(value)))
	);
}

function validNonnegativeInteger(value: unknown): boolean {
	return Number.isSafeInteger(value) && (value as number) >= 0;
}

function validPreChildObservation(value: unknown): boolean {
	if (!isPlainRecord(value) || typeof value.kind !== "string") return false;
	if (value.kind === "run-index")
		return (
			hasOnlyKeys(value, ["kind", "runId", "source"]) &&
			typeof value.runId === "string" &&
			(value.source === "retained-assign" || value.source === "mailbox")
		);
	if (value.kind === "run-index-closed") {
		if (!hasOnlyKeys(value, ["kind", "closure", "producerProof"]) || !isPlainRecord(value.closure)) return false;
		const closure = value.closure;
		if (closure.state === "complete")
			return (
				hasOnlyKeys(closure, ["state", "runIds", "closedAt"]) &&
				Array.isArray(closure.runIds) &&
				closure.runIds.every((runId) => typeof runId === "string") &&
				validNonnegativeInteger(closure.closedAt)
			);
		return (
			closure.state === "incomplete" &&
			hasOnlyKeys(closure, ["state", "reason", "closedAt"]) &&
			typeof closure.reason === "string" &&
			validNonnegativeInteger(closure.closedAt)
		);
	}
	if (value.kind === "process-exited")
		return (
			hasOnlyKeys(value, ["kind", "proof", "verifiedAt"]) &&
			typeof value.proof === "string" &&
			validNonnegativeInteger(value.verifiedAt)
		);
	if (value.kind === "never-launched")
		return (
			hasOnlyKeys(value, ["kind", "proof", "observedAt"]) &&
			typeof value.proof === "string" &&
			validNonnegativeInteger(value.observedAt)
		);
	return false;
}

function validRegistryOwner(value: unknown): boolean {
	if (!isPlainRecord(value)) return false;
	if (value.kind === "conversation")
		return (
			hasOnlyKeys(value, ["kind", "sessionId"]) && typeof value.sessionId === "string" && value.sessionId.length > 0
		);
	return (
		value.kind === "extension" &&
		hasOnlyKeys(value, ["kind", "id", "ref"]) &&
		typeof value.id === "string" &&
		value.id.length > 0 &&
		(value.ref === undefined || typeof value.ref === "string")
	);
}

function validOptionalRecord(
	parent: Record<string, unknown>,
	key: string,
	allowed: readonly string[],
): Record<string, unknown> | undefined {
	if (parent[key] === undefined) return undefined;
	if (!isPlainRecord(parent[key]) || !hasOnlyKeys(parent[key], allowed))
		throw new UnknownEvidenceError(`Malformed run-store ${key}`);
	return parent[key];
}

function validateRegistryRow(
	raw: unknown,
	source: "registry" | "history",
): {
	row: Record<string, unknown>;
	paths: string[];
} {
	const coerced = coerceRegistryEntry(raw);
	if (isIncompatibleRegistryEntry(coerced)) throw new UnknownEvidenceError("Opaque or incompatible run-store row");
	const row = coerced as unknown as Record<string, unknown>;
	if (!isPlainRecord(row) || !hasOnlyKeys(row, REGISTRY_TOP_KEYS))
		throw new UnknownEvidenceError("Malformed run-store row");
	if (
		typeof row.id !== "string" ||
		row.id.length === 0 ||
		row.id.length > MAX_PATH_LENGTH ||
		typeof row.type !== "string" ||
		typeof row.description !== "string" ||
		row.backend !== "process" ||
		!["queued", "starting", "running", "completed", "aborted", "stopped", "error"].includes(String(row.status)) ||
		typeof row.cwd !== "string" ||
		typeof row.configCwd !== "string" ||
		!validRegistryOwner(row.owner) ||
		!["conversation", "event", "both", "none"].includes(String(row.delivery)) ||
		typeof row.startedAt !== "number" ||
		!Number.isFinite(row.startedAt) ||
		row.startedAt < 0 ||
		(row.nativeWriterId !== undefined && !isValidNativeWriterId(row.nativeWriterId))
	)
		throw new UnknownEvidenceError("Malformed run-store identity or required fields");
	for (const key of [
		"teammateName",
		"membershipId",
		"model",
		"modelFallback",
		"result",
		"error",
		"recoveryError",
	] as const) {
		if (!validOptionalString(row, key)) throw new UnknownEvidenceError(`Malformed run-store ${key}`);
	}
	for (const key of [
		"completedAt",
		"budgetTimeout",
		"budgetIdleTimeout",
		"budgetStartedAt",
		"budgetLastOutputAt",
		"budgetSeconds",
	] as const) {
		if (!validOptionalNumber(row, key)) throw new UnknownEvidenceError(`Malformed run-store ${key}`);
	}
	for (const key of ["toolUses", "turns", "resultOriginalLength"] as const) {
		if (!validOptionalNumber(row, key, true)) throw new UnknownEvidenceError(`Malformed run-store ${key}`);
	}
	for (const key of ["resultTruncated", "isBackground", "resultConsumed", "worktreeReleased"] as const) {
		if (row[key] !== undefined && typeof row[key] !== "boolean")
			throw new UnknownEvidenceError(`Malformed run-store ${key}`);
	}
	if (
		(row.membershipId !== undefined && (typeof row.membershipId !== "string" || row.membershipId.length === 0)) ||
		(row.teammateName !== undefined && (typeof row.teammateName !== "string" || row.teammateName.length === 0))
	)
		throw new UnknownEvidenceError("Malformed run-store membership identity");
	if (
		row.teammateColor !== undefined &&
		(typeof row.teammateColor !== "string" || !/^#[0-9a-f]{6}$/i.test(row.teammateColor))
	)
		throw new UnknownEvidenceError("Malformed run-store teammate color");
	if (row.budgetExhausted !== undefined && row.budgetExhausted !== "timeout" && row.budgetExhausted !== "idle_timeout")
		throw new UnknownEvidenceError("Malformed run-store exhausted budget");
	if (row.handle !== undefined) {
		const handle = validOptionalRecord(row, "handle", HANDLE_KEYS);
		if (
			handle?.kind !== "process" ||
			typeof handle.childId !== "string" ||
			typeof handle.socketPath !== "string" ||
			typeof handle.token !== "string" ||
			typeof handle.runDir !== "string" ||
			!isPlainRecord(handle.launcher) ||
			!hasOnlyKeys(handle.launcher, LAUNCHER_KEYS) ||
			!(["herdr", "tmux", "headless"] as unknown[]).includes(handle.launcher.kind) ||
			handle.launcher.childId !== handle.childId ||
			(handle.viewer !== undefined &&
				(!isPlainRecord(handle.viewer) ||
					!hasOnlyKeys(handle.viewer, LAUNCHER_KEYS) ||
					!(["herdr", "tmux"] as unknown[]).includes(handle.viewer.kind) ||
					handle.viewer.childId !== `${handle.childId}-viewer`))
		)
			throw new UnknownEvidenceError("Malformed run-store process handle");
		for (const launcher of [handle.launcher, handle.viewer]) {
			if (launcher === undefined) continue;
			if (
				(launcher.pid !== undefined && !validNonnegativeInteger(launcher.pid)) ||
				!validOptionalString(launcher, "paneId") ||
				!validOptionalString(launcher, "terminalId") ||
				!validOptionalString(launcher, "socketPath") ||
				(launcher.identity !== undefined &&
					(!isPlainRecord(launcher.identity) ||
						Object.values(launcher.identity).some((value) => typeof value !== "string")))
			)
				throw new UnknownEvidenceError("Malformed run-store launcher identity");
		}
		if (handle.preChild !== undefined) {
			const preChild = validOptionalRecord(handle, "preChild", PRE_CHILD_KEYS);
			const context = preChild && validOptionalRecord(preChild, "context", PRE_CHILD_CONTEXT_KEYS);
			if (
				preChild?.version !== 1 ||
				!context ||
				typeof context.childId !== "string" ||
				typeof context.runId !== "string" ||
				typeof context.runDir !== "string" ||
				typeof context.sessionDir !== "string" ||
				!validOptionalString(context, "membershipId") ||
				typeof preChild.launchInvoked !== "boolean" ||
				typeof preChild.observationRequired !== "boolean" ||
				(preChild.observation !== undefined && !validPreChildObservation(preChild.observation))
			)
				throw new UnknownEvidenceError("Malformed run-store pre-child context");
		}
	}
	if (row.worktree !== undefined) {
		const worktree = validOptionalRecord(row, "worktree", WORKTREE_KEYS);
		if (!worktree || typeof worktree.baseRepo !== "string" || typeof worktree.path !== "string")
			throw new UnknownEvidenceError("Malformed run-store worktree");
		for (const key of ["checkoutRoot", "baseSha", "branch"] as const)
			if (!validOptionalString(worktree, key)) throw new UnknownEvidenceError("Malformed run-store worktree field");
	}
	if (row.worktreeResult !== undefined) {
		const result = validOptionalRecord(row, "worktreeResult", WORKTREE_RESULT_KEYS);
		if (
			!result ||
			typeof result.path !== "string" ||
			typeof result.branch !== "string" ||
			typeof result.hasChanges !== "boolean" ||
			typeof result.baseSha !== "string" ||
			typeof result.commitSha !== "string" ||
			!Array.isArray(result.commits) ||
			!result.commits.every((commit) => typeof commit === "string") ||
			!validOptionalString(result, "cherryPickCommand")
		)
			throw new UnknownEvidenceError("Malformed run-store worktree result");
	}
	const parentSession = validOptionalRecord(row, "parentSession", ["sessionId", "leafId"]);
	if (parentSession && (typeof parentSession.sessionId !== "string" || !validOptionalString(parentSession, "leafId")))
		throw new UnknownEvidenceError("Malformed run-store parent session");
	const usage = validOptionalRecord(row, "usage", [
		"inputTokens",
		"outputTokens",
		"cacheReadTokens",
		"cacheWriteTokens",
		"totalTokens",
	]);
	if (
		usage &&
		["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "totalTokens"].some(
			(key) => typeof usage[key] !== "number" || !Number.isFinite(usage[key]) || (usage[key] as number) < 0,
		)
	)
		throw new UnknownEvidenceError("Malformed run-store usage summary");
	if (row.cleanupProof !== undefined) {
		const proof = validOptionalRecord(row, "cleanupProof", ["kind", "runId", "membershipId", "verifiedAt"]);
		if (
			proof?.kind !== "verified-process-disposal" ||
			proof.runId !== row.id ||
			proof.membershipId !== row.membershipId ||
			typeof proof.verifiedAt !== "number" ||
			!Number.isFinite(proof.verifiedAt) ||
			proof.verifiedAt < 0
		)
			throw new UnknownEvidenceError("Malformed run-store cleanup receipt");
	}
	if (source === "history") {
		if (row.handle !== undefined)
			throw new UnknownEvidenceError("Completed history unexpectedly contains a process handle");
		if (
			!Number.isSafeInteger(row.completedAt) ||
			(row.completedAt as number) < 0 ||
			!["completed", "stopped", "aborted", "error"].includes(String(row.status))
		)
			throw new UnknownEvidenceError("History row is not a completed-history record");
	}
	return { row, paths: registryRowPaths(row) };
}

function snapshotRunStore(
	callback: (() => unknown) | undefined,
	receiver: unknown,
	bounds: Bounds,
): { registry: unknown[]; history: unknown[] } {
	const raw = invokeSync(callback, receiver);
	assertJsonBounds(raw, bounds);
	const detached = cloneJson(raw);
	if (
		!isPlainRecord(detached) ||
		!hasOnlyKeys(detached, ["registry", "history"]) ||
		!Array.isArray(detached.registry) ||
		!Array.isArray(detached.history) ||
		detached.registry.length > MAX_STORE_ROWS ||
		detached.history.length > MAX_STORE_ROWS
	)
		throw new UnknownEvidenceError("Raw run-store snapshot is incomplete or oversized");
	return { registry: detached.registry, history: detached.history };
}

function collectRegistryReferences(
	snapshot: { registry: unknown[]; history: unknown[] },
	unit: CleanupRuntimeUnitV1,
	roles: Set<"runDir" | "sessionDir">,
	bounds: Bounds,
	teamsRoot: string,
	configCwd: string,
	markPaths: (paths: readonly string[]) => void,
	markDirectory: (path: unknown) => void,
): { outputBlocked: boolean } {
	const indexedRuns = new Set(unit.runIds);
	const matchedRows = new Set<string>();
	let outputBlocked = false;
	for (const source of ["registry", "history"] as const) {
		const rows = source === "registry" ? snapshot.registry : snapshot.history;
		const seen = new Set<string>();
		for (const raw of rows) {
			const { row, paths } = validateRegistryRow(raw, source);
			markDirectory(row.cwd);
			markDirectory(row.configCwd);
			const runId = row.id as string;
			if (seen.has(runId)) throw new UnknownEvidenceError("Duplicate run-store row identity");
			seen.add(runId);
			const pathCandidates: string[] = [];
			for (const path of paths) pathCandidates.push(...literalPathCandidates(path, teamsRoot, configCwd, bounds));
			markPaths(pathCandidates);
			if (!indexedRuns.has(runId)) continue;
			if (matchedRows.has(runId)) throw new UnknownEvidenceError("Ambiguous indexed run-store history");
			matchedRows.add(runId);
			if (row.nativeWriterId !== unit.sessionId)
				throw new UnknownEvidenceError("Indexed run-store row is foreign or legacy");
			if (["queued", "starting", "running"].includes(String(row.status))) {
				roles.add("runDir");
				roles.add("sessionDir");
				outputBlocked = true;
			}
			if (row.handle !== undefined || row.worktree !== undefined || row.worktreeResult !== undefined) {
				roles.add("runDir");
				roles.add("sessionDir");
				outputBlocked = true;
			}
		}
	}
	return { outputBlocked };
}

function runtimeHandleProjectionPaths(value: unknown, hasCanonicalProjection = false): string[] {
	// Original manager rows retain raw opaque identity as well as the full canonical
	// projection. Raw identity alone can never establish complete path coverage.
	if (
		hasCanonicalProjection &&
		isPlainRecord(value) &&
		value.kind === "process" &&
		typeof value.handle === "string" &&
		value.handle.length > 0 &&
		hasOnlyKeys(value, ["kind", "handle"])
	)
		return [];
	if (!isPlainRecord(value)) throw new UnknownEvidenceError("Runtime process handle is opaque");
	const validated = validateRegistryRow(
		{
			id: "runtime-projection",
			type: "runtime",
			description: "",
			status: "running",
			backend: "process",
			cwd: "/",
			configCwd: "/",
			owner: { kind: "extension", id: "runtime-inventory" },
			delivery: "none",
			startedAt: 0,
			handle: value,
		},
		"registry",
	);
	return validated.paths;
}

function explicitRuntimePaths(
	value: unknown,
	output: string[],
	seen = new Set<object>(),
	hasCanonicalProjection = false,
	directories: string[] = [],
): boolean {
	if (value === null || typeof value !== "object") return false;
	if (seen.has(value)) throw new UnknownEvidenceError("Runtime inventory contains a cycle");
	seen.add(value);
	let hasHandle = false;
	if (Array.isArray(value)) {
		for (const item of value)
			hasHandle = explicitRuntimePaths(item, output, seen, hasCanonicalProjection, directories) || hasHandle;
	} else {
		if (!isPlainRecord(value)) throw new UnknownEvidenceError("Runtime inventory contains an opaque object");
		for (const [key, child] of Object.entries(value)) {
			if ((key === "cwd" || key === "configCwd") && child !== undefined) {
				if (typeof child !== "string") throw new UnknownEvidenceError("Malformed runtime directory");
				directories.push(child);
				continue;
			}
			if (
				[
					"sessionFile",
					"resultFile",
					"runDir",
					"sessionDir",
					"socketPath",
					"baseRepo",
					"checkoutRoot",
					"path",
				].includes(key)
			) {
				if (child !== undefined) {
					if (typeof child !== "string") throw new UnknownEvidenceError(`Malformed runtime path field ${key}`);
					output.push(child);
				}
			}
			if (key === "handle" && child !== undefined) {
				hasHandle = true;
				output.push(...runtimeHandleProjectionPaths(child, hasCanonicalProjection));
				continue;
			}
			if (child !== null && typeof child === "object")
				hasHandle = explicitRuntimePaths(child, output, seen, hasCanonicalProjection, directories) || hasHandle;
		}
	}
	seen.delete(value);
	return hasHandle;
}

function snapshotRuntimeInventory(callback: (() => unknown) | undefined, receiver: unknown, bounds: Bounds): unknown[] {
	const raw = invokeSync(callback, receiver);
	assertJsonBounds(raw, bounds);
	const detached = cloneJson(raw);
	if (
		!isPlainRecord(detached) ||
		!hasOnlyKeys(detached, ["state", "records"]) ||
		detached.state !== "complete" ||
		!Array.isArray(detached.records) ||
		detached.records.length > MAX_RUNTIME_ROWS
	)
		throw new UnknownEvidenceError("Runtime inventory is incomplete or oversized");
	return detached.records;
}

function collectRuntimeReferences(
	records: unknown[],
	unit: CleanupRuntimeUnitV1,
	roles: Set<"runDir" | "sessionDir">,
	bounds: Bounds,
	teamsRoot: string,
	configCwd: string,
	markPaths: (paths: readonly string[]) => void,
	markDirectory: (path: unknown) => void,
): { outputBlocked: boolean } {
	const indexedRuns = new Set(unit.runIds);
	let outputBlocked = false;
	for (const record of records) {
		if (!isPlainRecord(record)) throw new UnknownEvidenceError("Runtime record is opaque");
		const scope = record.scope === undefined ? record : record.scope;
		if (
			!isPlainRecord(scope) ||
			(scope !== record && !hasOnlyKeys(scope, ["sessionId", "teamId"])) ||
			typeof scope.sessionId !== "string" ||
			scope.sessionId.length === 0 ||
			typeof scope.teamId !== "string" ||
			scope.teamId.length === 0
		)
			throw new UnknownEvidenceError("Runtime record scope is uncertain");
		const rawIds = ["runId", "id", "currentRunId"].filter((key) => Object.hasOwn(record, key));
		if (rawIds.some((key) => typeof record[key] !== "string"))
			throw new UnknownEvidenceError("Runtime record run identity is malformed");
		const ids = rawIds.map((key) => record[key] as string);
		if (ids.length === 0 || ids.some((id) => id.length === 0 || id.length > MAX_PATH_LENGTH || id !== ids[0]))
			throw new UnknownEvidenceError("Runtime record run identity is ambiguous");
		const runId = ids[0] as string;
		if (
			(record.status !== undefined &&
				!["queued", "starting", "running", "completed", "aborted", "stopped", "error"].includes(
					String(record.status),
				)) ||
			(record.state !== undefined && !["queued", "starting", "busy", "idle", "released"].includes(String(record.state)))
		)
			throw new UnknownEvidenceError("Runtime record state is opaque");
		const directories: string[] = [];
		const paths: string[] = [];
		const hasCanonicalProjection = isPlainRecord(record.handle) && typeof record.handle.childId === "string";
		if (hasCanonicalProjection) runtimeHandleProjectionPaths(record.handle);
		const hasHandle = explicitRuntimePaths(record, paths, new Set(), hasCanonicalProjection, directories);
		for (const directory of directories) markDirectory(directory);
		const pathCandidates: string[] = [];
		for (const path of paths) pathCandidates.push(...literalPathCandidates(path, teamsRoot, configCwd, bounds));
		markPaths(pathCandidates);
		const isCandidateRun = indexedRuns.has(runId);
		const sameScope = scope.sessionId === unit.sessionId && scope.teamId === unit.teamId;
		if (isCandidateRun && !sameScope) throw new UnknownEvidenceError("Indexed runtime record has foreign scope");
		const status = record.status;
		const state = record.state;
		const active =
			["queued", "starting", "running"].includes(String(status)) ||
			state === "busy" ||
			state === "queued" ||
			state === "starting";
		if (isCandidateRun && (hasHandle || active)) {
			roles.add("runDir");
			roles.add("sessionDir");
			outputBlocked = true;
		}
		if (isCandidateRun && (record.worktree !== undefined || record.worktreeInfo !== undefined)) {
			roles.add("runDir");
			roles.add("sessionDir");
			outputBlocked = true;
		}
	}
	return { outputBlocked };
}

function assertTaskPathsRooted(teamsRoot: string, roles: PathRoleTarget[], unit: CleanupRuntimeUnitV1): void {
	const runRelative = `sessions/${unit.childId}`;
	const sessionRelative = `sessions/${unit.sessionDirId}`;
	const expected: Array<{ role: "runDir" | "sessionDir"; relativePath: string }> = [
		{ role: "runDir", relativePath: runRelative },
		{ role: "sessionDir", relativePath: sessionRelative },
	];
	for (const item of expected) {
		// Removed roles are already outside the remaining physical deletion set.
		if (item.role === "runDir" ? unit.runDirRemoved : unit.sessionDirRemoved) continue;
		const lexical = resolve(teamsRoot, ...item.relativePath.split("/"));
		let current = teamsRoot;
		for (const component of item.relativePath.split("/")) {
			current = resolve(current, component);
			try {
				const stats = lstatSync(current);
				if (stats.isSymbolicLink() || !stats.isDirectory())
					throw new UnknownEvidenceError("Cleanup target path is not a plain directory");
			} catch (error) {
				if (isMissing(error)) break;
				if (error instanceof UnknownEvidenceError) throw error;
				throw new UnknownEvidenceError("Cleanup target path cannot be inspected");
			}
		}
		const resolved = canonicalizePath(lexical);
		if (!withinOrEqual(teamsRoot, resolved.path)) throw new UnknownEvidenceError("Cleanup target escaped its root");
		roles.push({ role: item.role, path: resolved.path });
	}
}

interface OwnCleanupClaim {
	transactionId?: string;
	actionIds: ReadonlySet<string>;
}

function findOwnCleanupClaim(catalog: ProjectCleanupCatalogV1, unit: CleanupRuntimeUnitV1): OwnCleanupClaim {
	const unitTransactions = catalog.transactions.filter((transaction) =>
		transaction.actions.some((action) => action.unitIds.includes(unit.childId)),
	);
	if (unit.phase === "shutdown_ready" || unit.phase === "private_collected") {
		if (unitTransactions.length > 0)
			throw new UnknownEvidenceError("Eligible unit unexpectedly has a cleanup transaction");
		return { actionIds: new Set() };
	}
	if (unit.phase !== "collecting" && unit.phase !== "recovery")
		throw new UnknownEvidenceError("Unit is not in an evidence-readable cleanup phase");
	if (unitTransactions.length !== 1) throw new UnknownEvidenceError("Cleanup phase has no unique owning transaction");
	const transaction = unitTransactions[0];
	if (!transaction || transaction.state !== unit.phase)
		throw new UnknownEvidenceError("Cleanup transaction does not match the unit phase");
	const runPath = `sessions/${unit.childId}`;
	const sessionPath = `sessions/${unit.sessionDirId}`;
	const ownActions = transaction.actions.filter((action) => action.unitIds.includes(unit.childId));
	if (ownActions.length === 0 || ownActions.some((action) => action.path !== runPath && action.path !== sessionPath))
		throw new UnknownEvidenceError("Cleanup transaction has an ambiguous candidate action");
	return { transactionId: transaction.transactionId, actionIds: new Set(ownActions.map((action) => action.actionId)) };
}

function assertTargetsNotFenced(
	catalog: ProjectCleanupCatalogV1,
	teamsRoot: string,
	targets: readonly PathRoleTarget[],
	ownClaim: OwnCleanupClaim,
	bounds: Bounds,
): void {
	const overlaps = (relativePath: string): boolean => {
		if (++bounds.candidatePaths > MAX_CANDIDATE_PATHS)
			throw new UnknownEvidenceError("Catalog fence path bound exceeded");
		const canonical = canonicalizePath(resolve(teamsRoot, ...relativePath.split("/"))).path;
		return targets.some((target) => relatedByPath(target.path, canonical) || asciiCaseRelated(target.path, canonical));
	};
	for (const relativePath of catalog.pathFences) {
		if (overlaps(relativePath)) throw new UnknownEvidenceError("Cleanup target overlaps a permanent path fence");
	}
	for (const transaction of catalog.transactions) {
		for (const action of transaction.actions) {
			const isOwnAction =
				transaction.transactionId === ownClaim.transactionId && ownClaim.actionIds.has(action.actionId);
			if (!isOwnAction && overlaps(action.path))
				throw new UnknownEvidenceError("Cleanup target overlaps another transaction fence");
		}
	}
}

function markReferencedPaths(
	paths: readonly string[],
	roles: readonly PathRoleTarget[],
	marked: Set<"runDir" | "sessionDir">,
	bounds: Bounds,
	teamsRoot: string,
	configCwd: string,
): void {
	for (const path of paths) {
		const candidates = isAbsolute(path) ? [path] : literalPathCandidates(path, teamsRoot, configCwd, bounds);
		for (const candidate of candidates) {
			const canonical = canonicalizePath(candidate).path;
			for (const target of roles) {
				if (relatedByPath(target.path, canonical) || asciiCaseRelated(target.path, canonical)) marked.add(target.role);
			}
		}
	}
}

function verifyWorkflowOutput(
	result: unknown,
	runId: string,
	unit: CleanupRuntimeUnitV1,
	bounds: Bounds,
): "valid" | "missing" | "invalid" {
	if (result === undefined) return "missing";
	assertJsonBounds(result, bounds);
	if (!isPlainRecord(result) || !hasOnlyKeys(result, ["manifest", "result"])) return "invalid";
	const detached = cloneJson(result);
	if (!isPlainRecord(detached) || typeof detached.result !== "string") return "invalid";
	const bytes = Buffer.from(detached.result, "utf8");
	if (bytes.byteLength > MAX_TOTAL_OUTPUT_BYTES - bounds.outputBytes)
		throw new UnknownEvidenceError("Workflow output verification bound exceeded");
	const manifest = parseWorkflowArtifactManifestV1(detached.manifest);
	if (
		!manifest ||
		manifest.runId !== runId ||
		manifest.sessionId !== unit.sessionId ||
		manifest.teamId !== unit.teamId ||
		manifest.artifact.path !== `artifacts/workflows/v1/${createHash("sha256").update(runId).digest("hex")}/result.md`
	)
		return "invalid";
	let decoded: string;
	try {
		decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch {
		return "invalid";
	}
	if (
		decoded !== detached.result ||
		bytes.byteLength !== manifest.artifact.bytes ||
		createHash("sha256").update(bytes).digest("hex") !== manifest.artifact.sha256
	)
		return "invalid";
	bounds.outputBytes += bytes.byteLength;
	return "valid";
}

/**
 * Capture a native reference/output inventory adapter. It performs no locking,
 * writes, deletion, process/resource proof, or publisher-coverage verification.
 */
export function createNativeCleanupReferenceReader(
	options: CreateNativeCleanupReferenceReaderOptions,
): (unit: CleanupRuntimeUnitV1) => NativeCleanupReferenceEvidence {
	let bindings: ReaderBindings | undefined;
	let captureFailed = false;
	let assertCurrent: (() => unknown) | undefined;
	let readCatalog: (() => unknown) | undefined;
	let readRunStoreSnapshot: (() => unknown) | undefined;
	let readRuntimeInventory: (() => unknown) | undefined;
	let readWorkflowSync: ((runId: string) => unknown) | undefined;
	let receiver: unknown;
	try {
		receiver = options;
		assertCurrent = options.assertCurrent;
		readCatalog = options.readCatalog;
		readRunStoreSnapshot = options.readRunStoreSnapshot;
		readRuntimeInventory = options.readRuntimeInventory;
		readWorkflowSync = options.readWorkflowSync;
		bindings = safeCaptureBindings(options);
	} catch {
		captureFailed = true;
	}

	return (candidate: CleanupRuntimeUnitV1): NativeCleanupReferenceEvidence => {
		if (captureFailed || !bindings) return unknownEvidence();
		try {
			callCurrentScope(assertCurrent, receiver);
			assertBindings(bindings);
			const bounds: Bounds = { inventoryBytes: 0, visited: 0, candidatePaths: 0, taskBytes: 0, outputBytes: 0 };
			const catalog = readStrictCatalog(readCatalog, receiver, bounds);
			if (catalog.pathFenceHistoryComplete !== true) throw new UnknownEvidenceError("Path-fence history is incomplete");
			if (
				!isPlainRecord(candidate) ||
				!isSafeCleanupId(candidate.childId) ||
				!hasCompleteNativeCleanupRunIndexReceipt(candidate)
			)
				throw new UnknownEvidenceError("Candidate has no complete native run-index receipt");
			const catalogMatches = catalog.units.filter((unit) => unit.childId === candidate.childId);
			if (catalogMatches.length !== 1 || !isDeepStrictEqual(catalogMatches[0], candidate))
				throw new UnknownEvidenceError("Candidate no longer exactly matches the strict catalog");
			const unit = catalogMatches[0] as CleanupRuntimeUnitV1;
			if (unit.runIndexReceipt?.state !== "complete")
				throw new UnknownEvidenceError("Candidate cleanup tuple is not currently eligible for evidence");
			const ownClaim = findOwnCleanupClaim(catalog, unit);

			const targetRoles: PathRoleTarget[] = [];
			assertTaskPathsRooted(bindings.teamsRoot, targetRoles, unit);
			assertTargetsNotFenced(catalog, bindings.teamsRoot, targetRoles, ownClaim, bounds);
			const markedRoles = new Set<"runDir" | "sessionDir">();
			const markPaths = (paths: readonly string[]): void =>
				markReferencedPaths(
					paths,
					targetRoles,
					markedRoles,
					bounds,
					bindings?.teamsRoot ?? "",
					bindings?.configCwd ?? "",
				);
			const markDirectory = (path: unknown): void => {
				if (path === undefined) return;
				if (typeof path !== "string") throw new UnknownEvidenceError("Malformed working directory");
				for (const candidate of literalPathCandidates(path, bindings.teamsRoot, bindings.configCwd, bounds)) {
					const canonical = canonicalizePath(candidate).path;
					for (const target of targetRoles)
						if (withinOrEqual(target.path, canonical) || withinOrEqual(asciiFold(target.path), asciiFold(canonical)))
							markedRoles.add(target.role);
				}
			};

			const store = snapshotRunStore(readRunStoreSnapshot, receiver, bounds);
			const registryEvidence = collectRegistryReferences(
				store,
				unit,
				markedRoles,
				bounds,
				bindings.teamsRoot,
				bindings.configCwd,
				markPaths,
				markDirectory,
			);
			const runtimeRecords = snapshotRuntimeInventory(readRuntimeInventory, receiver, bounds);
			const runtimeEvidence = collectRuntimeReferences(
				runtimeRecords,
				unit,
				markedRoles,
				bounds,
				bindings.teamsRoot,
				bindings.configCwd,
				markPaths,
				markDirectory,
			);
			const taskEvidence = scanTaskInventory(
				bindings.teamsRoot,
				bindings.configCwd,
				bounds,
				new Set(unit.runIds),
				markPaths,
			);
			if (taskEvidence.activeAttempt) {
				markedRoles.add("runDir");
				markedRoles.add("sessionDir");
			}

			let outputProof: CleanupOutputProof = "handed_off";
			for (const runId of unit.runIds) {
				const output = invokeWorkflowSync(readWorkflowSync, receiver, runId);
				const verification = verifyWorkflowOutput(output, runId, unit, bounds);
				if (verification === "missing") outputProof = "blocked";
				else if (verification === "invalid" && outputProof !== "blocked") outputProof = "unknown";
			}
			if (registryEvidence.outputBlocked || runtimeEvidence.outputBlocked || taskEvidence.activeAttempt)
				outputProof = "blocked";

			const finalCatalog = readStrictCatalog(readCatalog, receiver, bounds);
			if (!isDeepStrictEqual(finalCatalog, catalog))
				throw new UnknownEvidenceError("Cleanup catalog changed during inventory");
			assertBindings(bindings);
			callCurrentScope(assertCurrent, receiver);
			return {
				runDir: markedRoles.has("runDir") ? "referenced" : "clear",
				sessionDir: markedRoles.has("sessionDir") ? "referenced" : "clear",
				outputs: outputProof,
			};
		} catch {
			try {
				assertBindings(bindings);
				callCurrentScope(assertCurrent, receiver);
			} catch {
				// Preserve the fail-closed unknown result.
			}
			return unknownEvidence();
		}
	};
}
