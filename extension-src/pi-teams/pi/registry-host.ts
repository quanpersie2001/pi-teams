// Durable process run registry/history file I/O.
//
// Registry rows carry process-control identity. Incompatible historical rows
// are preserved as raw JSON and never adopted as terminal or SDK controls.
// Every mutation is a short synchronous transaction under one shared lock.

import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type {
	AgentRegistryEntry,
	CompletedRunHistoryEntry,
	ManagedRegistryRowIdentity,
	PersistedRegistryEntry,
	SubagentRunStore,
	TerminalRunPruneExpectations,
	TerminalRunPruneResult,
	TerminalRunPruneSource,
	TerminalRunPruneVerifier,
} from "../app/run-registry.js";
import { coerceRegistryEntry, isIncompatibleRegistryEntry, isValidNativeWriterId } from "../app/run-registry.js";
import type { AgentOwner } from "../domain/delivery.js";
import { findNearestPiDir } from "./artifacts.js";
import { PrivateRunRetirementFences, retirementDigest } from "./private-retirement.js";
import { RunStoreConflictError, type RunStoreLockOptions, withRunStoreLock } from "./run-store-lock.js";

export interface ReferencePublicationInput {
	source: "registry" | "history";
	writerId?: string;
	entries: readonly unknown[];
}

export interface CreateSubagentRunStoreOptions extends RunStoreLockOptions {
	/** Optional native controller fence; legacy standalone adapters remain unchanged. */
	assertWritable?: (writerId?: string) => void;
	/** Optional synchronous fence for publishing registry/history references. */
	assertReferencePublication?: (input: ReferencePublicationInput) => void;
}

export function teamsArtifactDir(cwd: string): string {
	return join(findNearestPiDir(cwd), "teams");
}

export function registryFilePath(cwd: string): string {
	return join(teamsArtifactDir(cwd), "registry.json");
}

export function historyFilePath(cwd: string): string {
	return join(teamsArtifactDir(cwd), "history.json");
}

function warn(message: string): void {
	console.warn(`[pi-teams] ${message}`);
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
	return (
		((typeof value === "object" && value !== null) || typeof value === "function") &&
		typeof (value as { then?: unknown }).then === "function"
	);
}

/** Read a JSON array; strict mutation callers never rewrite corrupt data as empty. */
function readJsonArray(path: string, label: string, strict = false): unknown[] {
	let serialized: string;
	try {
		serialized = readFileSync(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		const detail = error instanceof Error ? error.message : String(error);
		if (strict)
			throw new Error(`Cannot read ${label} at ${path}; refusing to rewrite it (${detail})`, { cause: error });
		warn(`${label} at ${path} could not be read and will be ignored (${detail})`);
		return [];
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(serialized);
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		if (strict) throw new Error(`${label} at ${path} is corrupt; refusing to rewrite it (${detail})`, { cause: error });
		warn(`${label} at ${path} is corrupt and will be ignored (${detail})`);
		return [];
	}
	if (!Array.isArray(parsed)) {
		if (strict) throw new Error(`${label} at ${path} has an unexpected shape; refusing to rewrite it`);
		warn(`${label} at ${path} has an unexpected shape (expected an array) and will be ignored`);
		return [];
	}
	return parsed;
}

/** Atomic full-file write: serialize first, then unique tmp+rename. */
function writeJsonAtomic(path: string, value: unknown): void {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const tmp = `${path}.${randomUUID()}.tmp`;
	try {
		writeFileSync(tmp, `${JSON.stringify(value, null, "\t")}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
		renameSync(tmp, path);
	} catch (error) {
		try {
			unlinkSync(tmp);
		} catch {
			// Keep the original write error; a random temporary file is non-authoritative.
		}
		throw error;
	}
}

function coerceEntries(rawList: unknown[]): PersistedRegistryEntry[] {
	return rawList.map((raw) => coerceRegistryEntry(raw));
}

/** Conversation namespace is derived only from the actual owner. */
function conversationOwnerSessionId(entry: AgentRegistryEntry): string | undefined {
	const owner = (entry as unknown as { owner?: unknown }).owner;
	if (typeof owner !== "object" || owner === null || Array.isArray(owner)) return undefined;
	const candidate = owner as Record<string, unknown>;
	return candidate.kind === "conversation" &&
		typeof candidate.sessionId === "string" &&
		candidate.sessionId.trim().length > 0
		? candidate.sessionId
		: undefined;
}

function isAgentOwner(owner: unknown): owner is AgentOwner {
	if (typeof owner !== "object" || owner === null || Array.isArray(owner)) return false;
	const candidate = owner as Record<string, unknown>;
	if (candidate.kind === "conversation")
		return typeof candidate.sessionId === "string" && candidate.sessionId.trim().length > 0;
	return candidate.kind === "extension" && typeof candidate.id === "string" && candidate.id.trim().length > 0;
}

function isManagedIdentity(entry: AgentRegistryEntry, managedRows: readonly ManagedRegistryRowIdentity[]): boolean {
	return managedRows.some((identity) => identity.id === entry.id && isDeepStrictEqual(identity.owner, entry.owner));
}

function isLegacyWritableRow(entry: AgentRegistryEntry, sessionId: string): boolean {
	return entry.nativeWriterId === undefined && conversationOwnerSessionId(entry) === sessionId;
}

function isStrictNativeWritableRow(
	entry: AgentRegistryEntry,
	writerId: string,
	managedRows: readonly ManagedRegistryRowIdentity[],
): boolean {
	return entry.nativeWriterId === writerId && isManagedIdentity(entry, managedRows);
}

function validateManagedRows(
	managedRows: readonly ManagedRegistryRowIdentity[] | undefined,
): ManagedRegistryRowIdentity[] {
	if (managedRows === undefined) return [];
	if (!Array.isArray(managedRows)) throw new TypeError("Managed registry rows must be an array.");
	const result: ManagedRegistryRowIdentity[] = [];
	for (const identity of managedRows) {
		if (!identity || typeof identity.id !== "string" || identity.id.length === 0 || !isAgentOwner(identity.owner))
			throw new TypeError("Managed registry identities must contain a non-empty id and valid owner.");
		if (!result.some((candidate) => candidate.id === identity.id && isDeepStrictEqual(candidate.owner, identity.owner)))
			result.push({ id: identity.id, owner: structuredClone(identity.owner) });
	}
	return result;
}

function registryRaw(entry: PersistedRegistryEntry): unknown {
	return isIncompatibleRegistryEntry(entry) ? entry.raw : entry;
}

function preserveLatestOpaqueRows(incoming: unknown[], latest: unknown[]): unknown[] {
	const result = [...incoming];
	const missingLatest = latest.filter((raw) => isIncompatibleRegistryEntry(coerceRegistryEntry(raw)));
	for (const raw of result) {
		const match = missingLatest.findIndex((candidate) => isDeepStrictEqual(candidate, raw));
		if (match >= 0) missingLatest.splice(match, 1);
	}
	return [...result, ...missingLatest];
}

function mergeLegacyFullWrite(entries: readonly PersistedRegistryEntry[], latest: unknown[]): unknown[] {
	const incoming = entries.map(registryRaw);
	const incomingIndexesById = new Map<string, number[]>();
	for (let index = 0; index < incoming.length; index++) {
		const id = rawId(incoming[index]);
		if (id === undefined) continue;
		const indexes = incomingIndexesById.get(id) ?? [];
		indexes.push(index);
		incomingIndexesById.set(id, indexes);
	}

	const latestById = new Map<string, unknown[]>();
	const latestNativeRows: unknown[] = [];
	for (const raw of latest) {
		const id = rawId(raw);
		if (id !== undefined) {
			const rows = latestById.get(id) ?? [];
			rows.push(raw);
			latestById.set(id, rows);
		}
		const parsed = coerceRegistryEntry(raw);
		if (!isIncompatibleRegistryEntry(parsed) && parsed.nativeWriterId !== undefined) latestNativeRows.push(raw);
	}

	const readOnlyIndexes = new Set<number>();
	for (const [id, indexes] of incomingIndexesById) {
		const latestRows = latestById.get(id) ?? [];
		if (latestRows.length === 0) {
			for (const index of indexes) {
				const parsed = coerceRegistryEntry(incoming[index]);
				if (!isIncompatibleRegistryEntry(parsed) && parsed.nativeWriterId !== undefined)
					throw new RunStoreConflictError(`Legacy full registry writes cannot add native process receipt "${id}".`);
			}
			continue;
		}

		const includesNativeRow = latestRows.some((raw) => {
			const parsed = coerceRegistryEntry(raw);
			return !isIncompatibleRegistryEntry(parsed) && parsed.nativeWriterId !== undefined;
		});
		const includesOpaqueRow = latestRows.some((raw) => isIncompatibleRegistryEntry(coerceRegistryEntry(raw)));
		const addsNativeRow = indexes.some((index) => {
			const parsed = coerceRegistryEntry(incoming[index]);
			return !isIncompatibleRegistryEntry(parsed) && parsed.nativeWriterId !== undefined;
		});
		if (addsNativeRow && !includesNativeRow)
			throw new RunStoreConflictError(`Legacy full registry writes cannot add native process receipt "${id}".`);
		if (!includesNativeRow && !includesOpaqueRow) continue;
		if (latestRows.length !== 1 || indexes.length !== 1) {
			throw new RunStoreConflictError(`Ambiguous protected latest process receipt collision for "${id}".`);
		}
		const latestRow = latestRows[0];
		const incomingRow = incoming[indexes[0] ?? -1];
		if (latestRow === undefined || !isDeepStrictEqual(latestRow, incomingRow))
			throw new RunStoreConflictError(`Refusing to overwrite protected latest process receipt "${id}".`);
		readOnlyIndexes.add(indexes[0] ?? -1);
	}

	const preservedNativeRows = latestNativeRows.filter((raw) => {
		const parsed = coerceRegistryEntry(raw);
		return !isIncompatibleRegistryEntry(parsed);
	});
	const writableIncoming = incoming.filter((_raw, index) => !readOnlyIndexes.has(index));
	return preserveLatestOpaqueRows([...writableIncoming, ...preservedNativeRows], latest);
}

function isTerminal(entry: AgentRegistryEntry): boolean {
	return (
		entry.status === "completed" || entry.status === "stopped" || entry.status === "aborted" || entry.status === "error"
	);
}

function rawId(raw: unknown): string | undefined {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
	const id = (raw as Record<string, unknown>).id;
	return typeof id === "string" ? id : undefined;
}

function indexExpectedRows<T extends AgentRegistryEntry>(
	rows: readonly T[],
	sessionId: string,
	allowed: ReadonlySet<string>,
	label: string,
): Map<string, T> {
	if (!Array.isArray(rows)) throw new TypeError(`${label} expectations must be an array.`);
	const indexed = new Map<string, T>();
	for (const row of rows) {
		if (!row || typeof row.id !== "string" || !allowed.has(row.id))
			throw new TypeError(`${label} expectation must name an allowed run ID.`);
		if (conversationOwnerSessionId(row) !== sessionId)
			throw new TypeError(`${label} expectation must have a verifiable owner matching the requested session.`);
		if (indexed.has(row.id)) throw new TypeError(`${label} expectations must not repeat run IDs.`);
		indexed.set(row.id, structuredClone(row));
	}
	return indexed;
}

function validatePruneInputs(
	sessionId: string,
	allowedRunIds: readonly string[],
	expected: TerminalRunPruneExpectations,
	verify: TerminalRunPruneVerifier,
): { allowed: Set<string>; registry: Map<string, AgentRegistryEntry>; history: Map<string, CompletedRunHistoryEntry> } {
	if (typeof sessionId !== "string" || sessionId.trim().length === 0)
		throw new TypeError("A non-empty sessionId is required.");
	if (!Array.isArray(allowedRunIds) || allowedRunIds.some((id) => typeof id !== "string" || id.length === 0))
		throw new TypeError("Allowed run IDs must be a list of non-empty strings.");
	if (new Set(allowedRunIds).size !== allowedRunIds.length) throw new TypeError("Allowed run IDs must be unique.");
	if (typeof verify !== "function") throw new TypeError("A synchronous verified-row predicate is required.");
	const allowed = new Set(allowedRunIds);
	return {
		allowed,
		registry: indexExpectedRows(expected.registry, sessionId, allowed, "Registry"),
		history: indexExpectedRows(expected.history, sessionId, allowed, "History"),
	};
}

function isPrunableTerminalRow(entry: AgentRegistryEntry, sessionId: string, source: TerminalRunPruneSource): boolean {
	return (
		conversationOwnerSessionId(entry) === sessionId &&
		isTerminal(entry) &&
		entry.handle === undefined &&
		entry.recoveryError === undefined &&
		(source !== "history" ||
			(typeof entry.completedAt === "number" && Number.isFinite(entry.completedAt) && entry.completedAt >= 0))
	);
}

function collectVerifiedExpectations(
	expected: TerminalRunPruneExpectations,
	sessionId: string,
	verify: TerminalRunPruneVerifier,
	inVerifier: { value: boolean },
): Set<string> {
	const verified = new Set<string>();
	for (const source of ["registry", "history"] as const) {
		const rows = source === "registry" ? expected.registry : expected.history;
		for (const row of rows) {
			if (!isPrunableTerminalRow(row, sessionId, source)) continue;
			inVerifier.value = true;
			let approved: boolean;
			try {
				approved = verify(structuredClone(row), source) === true;
			} finally {
				inVerifier.value = false;
			}
			if (approved) verified.add(JSON.stringify([source, row.id]));
		}
	}
	return verified;
}

function pruneRows<T extends AgentRegistryEntry>(input: {
	rawRows: unknown[];
	sessionId: string;
	allowed: ReadonlySet<string>;
	expected: ReadonlyMap<string, T>;
	source: TerminalRunPruneSource;
	verified: ReadonlySet<string>;
}): { rows: unknown[]; removed: string[] } {
	const removedIndexes = new Set<number>();
	const removed: string[] = [];
	for (const id of input.allowed) {
		const indexes: number[] = [];
		for (let index = 0; index < input.rawRows.length; index++) {
			if (rawId(input.rawRows[index]) === id) indexes.push(index);
		}
		// Duplicate or opaque same-ID rows make the identity ambiguous; keep all.
		if (indexes.length !== 1) continue;
		const index = indexes[0];
		if (index === undefined) continue;
		const parsed = coerceRegistryEntry(input.rawRows[index]);
		if (isIncompatibleRegistryEntry(parsed)) continue;
		const expected = input.expected.get(id);
		if (!expected || !isDeepStrictEqual(parsed, expected)) continue;
		if (!isPrunableTerminalRow(parsed, input.sessionId, input.source)) continue;
		if (!input.verified.has(JSON.stringify([input.source, id]))) continue;
		removedIndexes.add(index);
		removed.push(id);
	}
	return {
		rows: input.rawRows.filter((_row, index) => !removedIndexes.has(index)),
		removed,
	};
}

/**
 * Build the fs-backed run store bound to one host cwd. The same store is used
 * across the process lifetime; every read sees current disk state.
 */
export function createSubagentRunStore(cwd: string, options: CreateSubagentRunStoreOptions = {}): SubagentRunStore {
	const registryPath = registryFilePath(cwd);
	const historyPath = historyFilePath(cwd);
	const teamsDir = dirname(registryPath);
	const assertWritable = options.assertWritable;
	const assertReferencePublication = options.assertReferencePublication;
	const inVerifier = { value: false };
	const retirement = new PrivateRunRetirementFences(teamsDir);
	const verifyReferencePublication = (
		source: ReferencePublicationInput["source"],
		writerId: string | undefined,
		entries: readonly unknown[],
	): void => {
		if (!assertReferencePublication || entries.length === 0) return;
		const snapshot: ReferencePublicationInput = structuredClone({
			source,
			...(writerId === undefined ? {} : { writerId }),
			entries,
		});
		inVerifier.value = true;
		try {
			const result = assertReferencePublication(snapshot) as unknown;
			if (isPromiseLike(result)) {
				void Promise.resolve(result).catch(() => undefined);
				throw new RunStoreConflictError("Reference publication verifier must be synchronous.");
			}
		} finally {
			inVerifier.value = false;
		}
	};
	const mutate = <T>(operation: () => T, writerId?: string): T => {
		if (inVerifier.value)
			throw new RunStoreConflictError("Run-store verifier is read-only and cannot recurse into mutation.");
		assertWritable?.(writerId);
		return withRunStoreLock(
			teamsDir,
			() => {
				assertWritable?.(writerId);
				return operation();
			},
			options,
		);
	};

	return {
		readRegistry(): PersistedRegistryEntry[] {
			const rows = coerceEntries(readJsonArray(registryPath, "run registry", true));
			const readRetirement = retirement.reader();
			return rows.flatMap((entry) => {
				const raw = registryRaw(entry);
				const id = retirement.rowId(raw);
				const fence = id === undefined ? undefined : readRetirement(id);
				if (!fence) return [entry];
				if (fence.registryHash === retirementDigest(raw)) return [];
				return [{ kind: "incompatible" as const, raw, reason: "Retired run ID has an unresolved registry collision." }];
			});
		},

		writeRegistry(entries: readonly PersistedRegistryEntry[]): void {
			mutate(() => {
				retirement.assertIncoming(entries.map(registryRaw));
				const latest = retirement.sanitize(readJsonArray(registryPath, "run registry", true), "registry");
				const merged = mergeLegacyFullWrite(entries, latest);
				verifyReferencePublication("registry", undefined, entries.map(registryRaw));
				writeJsonAtomic(registryPath, merged);
			});
		},

		writeOwnedRegistry(
			sessionId: string,
			entries: readonly PersistedRegistryEntry[],
			managedRows?: readonly ManagedRegistryRowIdentity[],
		): void {
			const strictNative = managedRows !== undefined;
			if (typeof sessionId !== "string" || sessionId.trim().length === 0)
				throw new TypeError("A non-empty sessionId is required.");
			if (strictNative && !isValidNativeWriterId(sessionId))
				throw new TypeError("Strict native writes require a valid native writer ID.");
			const managed = validateManagedRows(managedRows);
			mutate(() => {
				retirement.assertIncoming(entries.map(registryRaw));
				const latest = retirement.sanitize(readJsonArray(registryPath, "run registry", true), "registry");
				const latestById = new Map<string, unknown[]>();
				for (const raw of latest) {
					const id = rawId(raw);
					if (id === undefined) continue;
					const matches = latestById.get(id) ?? [];
					matches.push(raw);
					latestById.set(id, matches);
				}

				const replacement: AgentRegistryEntry[] = [];
				const incomingIds = new Set<string>();
				for (const candidate of entries) {
					if (isIncompatibleRegistryEntry(candidate)) {
						const id = rawId(candidate.raw);
						throw new RunStoreConflictError(
							id === undefined
								? "Refusing to write an incompatible incoming registry row."
								: `Refusing incompatible incoming process receipt "${id}".`,
						);
					}
					const current = coerceRegistryEntry(candidate);
					if (isIncompatibleRegistryEntry(current))
						throw new RunStoreConflictError(`Refusing invalid incoming process receipt "${candidate.id}".`);
					if (incomingIds.has(current.id))
						throw new RunStoreConflictError(`Ambiguous duplicate incoming process receipt "${current.id}".`);
					incomingIds.add(current.id);

					if (strictNative) {
						if (!isStrictNativeWritableRow(current, sessionId, managed))
							throw new RunStoreConflictError(
								`Refusing to write process receipt "${current.id}" without this native writer and exact manager identity authority.`,
							);
						replacement.push(current);
						continue;
					}

					if (current.nativeWriterId !== undefined) {
						const matches = latestById.get(current.id) ?? [];
						if (matches.length !== 1 || !isDeepStrictEqual(current, coerceRegistryEntry(matches[0])))
							throw new RunStoreConflictError(
								`Legacy owner-scoped writes cannot alter native process receipt "${current.id}".`,
							);
						continue;
					}
					if (!isLegacyWritableRow(current, sessionId))
						throw new RunStoreConflictError(
							`Refusing to write process receipt "${current.id}" without conversation or manager identity authority.`,
						);
					replacement.push(current);
				}

				for (const [id, rows] of latestById) {
					if (rows.length < 2) continue;
					const writableLatest = rows.some((raw) => {
						const current = coerceRegistryEntry(raw);
						return (
							!isIncompatibleRegistryEntry(current) &&
							(strictNative
								? isStrictNativeWritableRow(current, sessionId, managed)
								: isLegacyWritableRow(current, sessionId))
						);
					});
					if (incomingIds.has(id) || writableLatest)
						throw new RunStoreConflictError(`Ambiguous duplicate latest process receipt "${id}".`);
				}

				for (const candidate of replacement) {
					const matches = latestById.get(candidate.id) ?? [];
					if (matches.length > 1)
						throw new RunStoreConflictError(`Ambiguous latest process receipt collision for "${candidate.id}".`);
					const raw = matches[0];
					if (raw === undefined) continue;
					const current = coerceRegistryEntry(raw);
					if (isIncompatibleRegistryEntry(current))
						throw new RunStoreConflictError(`Refusing to overwrite opaque latest process receipt "${candidate.id}".`);
					const canReplace = strictNative
						? isStrictNativeWritableRow(current, sessionId, managed)
						: isLegacyWritableRow(current, sessionId);
					if (!canReplace || !isDeepStrictEqual(current.owner, candidate.owner))
						throw new RunStoreConflictError(
							`Refusing to overwrite preserved foreign process receipt "${candidate.id}".`,
						);
				}

				const preserved = latest.filter((raw) => {
					const current = coerceRegistryEntry(raw);
					if (isIncompatibleRegistryEntry(current)) return true;
					return strictNative
						? !isStrictNativeWritableRow(current, sessionId, managed)
						: !isLegacyWritableRow(current, sessionId);
				});
				verifyReferencePublication("registry", strictNative ? sessionId : undefined, replacement);
				writeJsonAtomic(registryPath, [...preserved, ...replacement]);
			}, sessionId);
		},

		readHistory(): CompletedRunHistoryEntry[] {
			const rows = readJsonArray(historyPath, "run history");
			const entries: CompletedRunHistoryEntry[] = [];
			const readRetirement = retirement.reader();
			for (const row of coerceEntries(rows)) {
				const id = retirement.rowId(registryRaw(row));
				if (id !== undefined && readRetirement(id)) continue;
				if (isIncompatibleRegistryEntry(row)) continue;
				if (typeof row.completedAt !== "number") {
					warn(`run history at ${historyPath} contains a row without completedAt and it was skipped`);
					continue;
				}
				const history = { ...row };
				delete history.handle;
				entries.push({ ...history, completedAt: row.completedAt });
			}
			return entries;
		},

		recordCompleted(entry: CompletedRunHistoryEntry): void {
			mutate(() => {
				retirement.assertIncoming([entry]);
				// Preserve unrelated raw rows verbatim; the incoming identity is fenced above.
				const rawRows = readJsonArray(historyPath, "run history", true);
				const nextRows: unknown[] = [];
				let recorded = false;
				for (const raw of rawRows) {
					const existing = coerceRegistryEntry(raw);
					if (
						!isIncompatibleRegistryEntry(existing) &&
						existing.id === entry.id &&
						isDeepStrictEqual(existing.owner, entry.owner)
					) {
						if (!recorded) {
							nextRows.push(entry);
							recorded = true;
						}
						continue;
					}
					nextRows.push(raw);
				}
				if (!recorded) nextRows.push(entry);
				verifyReferencePublication("history", entry.nativeWriterId, [entry]);
				writeJsonAtomic(historyPath, nextRows);
			}, entry.nativeWriterId);
		},

		isRetiredRun(runId: string): boolean {
			return retirement.read(runId) !== undefined;
		},

		readReferenceSnapshot() {
			return {
				registry: coerceEntries(readJsonArray(registryPath, "run registry", true)),
				history: coerceEntries(readJsonArray(historyPath, "run history", true)),
			};
		},

		retirePrivateReferences(writerId, identities, expected, verify) {
			if (!isValidNativeWriterId(writerId) || typeof verify !== "function")
				throw new TypeError("Retirement requires exact native writer and positive verifier.");
			const grants = validateManagedRows(identities);
			if (
				grants.length === 0 ||
				grants.length > 128 ||
				new Set(grants.map((grant) => grant.id)).size !== grants.length ||
				grants.some((grant) => grant.id.length > 4_096 || grant.owner.kind !== "conversation")
			)
				throw new TypeError(
					"Retirement requires bounded unique conversation run identities; extension/unknown ownership is protected.",
				);
			const snapshots = { registry: structuredClone(expected.registry), history: structuredClone(expected.history) };
			return mutate(() => {
				const raw = {
					registry: readJsonArray(registryPath, "run registry", true),
					history: readJsonArray(historyPath, "run history", true),
				};
				const live = {
					registry: retirement.sanitize(raw.registry, "registry"),
					history: retirement.sanitize(raw.history, "history"),
				};
				for (const source of ["registry", "history"] as const) {
					if (snapshots[source].some((row) => !grants.some((grant) => grant.id === row.id)))
						throw new RunStoreConflictError("Retirement snapshots contain ungranted IDs.");
				}
				const missing: Array<{
					identity: ManagedRegistryRowIdentity;
					hashes: Partial<Record<"registry" | "history", string>>;
				}> = [];
				for (const identity of grants) {
					const fence = retirement.read(identity.id);
					if (fence && !retirement.matches(fence, writerId, identity.owner))
						throw new RunStoreConflictError("Retirement identity conflicts with its durable fence.");
					const hashes: Partial<Record<"registry" | "history", string>> = {};
					for (const source of ["registry", "history"] as const) {
						const rows = live[source].filter((row) => rawId(row) === identity.id);
						const wanted = snapshots[source].filter((row) => row.id === identity.id);
						if (rows.length > 1 || wanted.length > 1 || (!fence && !isDeepStrictEqual(rows, wanted)))
							throw new RunStoreConflictError(
								`Retirement ${source} snapshot is stale or ambiguous for ${identity.id}.`,
							);
						for (const row of [...rows, ...wanted]) {
							const parsed = coerceRegistryEntry(row);
							if (
								isIncompatibleRegistryEntry(parsed) ||
								!isDeepStrictEqual(parsed.owner, identity.owner) ||
								parsed.nativeWriterId !== writerId ||
								!isTerminal(parsed) ||
								parsed.handle !== undefined ||
								parsed.recoveryError !== undefined ||
								parsed.worktree !== undefined ||
								parsed.worktreeResult !== undefined
							)
								throw new RunStoreConflictError("Opaque, foreign, live or unresolved retirement row is protected.");
						}
						if (rows[0]) hashes[source] = retirementDigest(rows[0]);
					}
					inVerifier.value = true;
					try {
						if (verify(structuredClone(identity)) !== true)
							throw new RunStoreConflictError(
								"Private reference retirement lacks positive disposal/handoff/reference authority.",
							);
					} finally {
						inVerifier.value = false;
					}
					if (!fence) missing.push({ identity, hashes });
				}
				retirement.assertCapacity(missing.length);
				for (const item of missing) retirement.publish(item.identity.id, writerId, item.identity.owner, item.hashes);
				const history = retirement.sanitize(raw.history, "history");
				const registry = retirement.sanitize(raw.registry, "registry");
				if (history.length !== raw.history.length) writeJsonAtomic(historyPath, history);
				if (registry.length !== raw.registry.length) writeJsonAtomic(registryPath, registry);
				return grants.map((identity) => identity.id);
			}, writerId);
		},

		pruneVerifiedTerminalRuns(
			sessionId: string,
			allowedRunIds: readonly string[],
			expected: TerminalRunPruneExpectations,
			verify: TerminalRunPruneVerifier,
		): TerminalRunPruneResult {
			if (assertWritable)
				throw new Error(
					"Legacy terminal pruning is unavailable on a controller-bound store; explicit retirement authority is required.",
				);
			if (inVerifier.value)
				throw new RunStoreConflictError("Run-store prune verifier is read-only and cannot recurse into mutation.");
			const inputs = validatePruneInputs(sessionId, allowedRunIds, expected, verify);
			const verified = collectVerifiedExpectations(
				{
					registry: [...inputs.registry.values()],
					history: [...inputs.history.values()],
				},
				sessionId,
				verify,
				inVerifier,
			);
			return mutate(() => {
				// Both files are parsed strictly before either is rewritten.
				const registryRows = retirement.sanitize(readJsonArray(registryPath, "run registry", true), "registry");
				const historyRows = retirement.sanitize(readJsonArray(historyPath, "run history", true), "history");
				const registry = pruneRows({
					rawRows: registryRows,
					sessionId,
					allowed: inputs.allowed,
					expected: inputs.registry,
					source: "registry",
					verified,
				});
				const history = pruneRows({
					rawRows: historyRows,
					sessionId,
					allowed: inputs.allowed,
					expected: inputs.history,
					source: "history",
					verified,
				});
				// Remove history first: an interrupted transaction leaves a registry
				// receipt behind rather than deleting the final process identity first.
				if (history.removed.length > 0) writeJsonAtomic(historyPath, history.rows);
				if (registry.removed.length > 0) writeJsonAtomic(registryPath, registry.rows);
				return { registry: registry.removed, history: history.removed };
			});
		},
	};
}
