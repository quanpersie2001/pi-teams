import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
	AgentRegistryEntry,
	CompletedRunHistoryEntry,
	ManagedRegistryRowIdentity,
	PersistedRegistryEntry,
	TerminalRunPruneExpectations,
	TerminalRunPruneVerifier,
} from "../../extension-src/pi-teams/app/run-registry.js";
import { coerceRegistryEntry, isIncompatibleRegistryEntry } from "../../extension-src/pi-teams/app/run-registry.js";
import {
	createSubagentRunStore,
	historyFilePath,
	registryFilePath,
} from "../../extension-src/pi-teams/pi/registry-host.js";
import {
	RunStoreConflictError,
	runStoreLockPath,
	withRunStoreLock,
} from "../../extension-src/pi-teams/pi/run-store-lock.js";

const roots: string[] = [];

afterEach(() => {
	vi.restoreAllMocks();
	while (roots.length > 0) {
		const root = roots.pop();
		if (root) rmSync(root, { recursive: true, force: true });
	}
});

function makeProject(): { cwd: string; teamsDir: string } {
	const root = mkdtempSync(join(tmpdir(), "pi-teams-run-store-transactions-"));
	roots.push(root);
	mkdirSync(join(root, ".pi"), { recursive: true });
	const cwd = join(root, "work");
	mkdirSync(cwd);
	return { cwd, teamsDir: join(root, ".pi", "teams") };
}

function entry(id: string, sessionId = "session-a", overrides: Partial<AgentRegistryEntry> = {}): AgentRegistryEntry {
	return {
		id,
		type: "explore",
		description: id,
		status: "running",
		backend: "process",
		handle: {
			kind: "process",
			childId: `child-${id}`,
			socketPath: `/tmp/${id}.sock`,
			token: `token-${id}`,
			runDir: `/proj/.pi/teams/sessions/${id}`,
			launcher: { kind: "headless", childId: `child-${id}`, pid: 4312 },
		},
		cwd: "/proj/work",
		configCwd: "/proj",
		owner: { kind: "conversation", sessionId },
		delivery: "none",
		startedAt: 1,
		...overrides,
	};
}

function terminal(
	id: string,
	sessionId = "session-a",
	overrides: Partial<AgentRegistryEntry> = {},
): AgentRegistryEntry {
	const row = entry(id, sessionId, { status: "completed", completedAt: 10, ...overrides });
	delete row.handle;
	return row;
}

function history(
	id: string,
	sessionId = "session-a",
	overrides: Partial<CompletedRunHistoryEntry> = {},
): CompletedRunHistoryEntry {
	return { ...terminal(id, sessionId), completedAt: 10, ...overrides };
}

function writeOwnedRegistry(
	store: ReturnType<typeof createSubagentRunStore>,
	sessionId: string,
	rows: readonly PersistedRegistryEntry[],
	managedRows?: readonly ManagedRegistryRowIdentity[],
): void {
	if (!store.writeOwnedRegistry) throw new Error("writeOwnedRegistry is unavailable");
	store.writeOwnedRegistry(sessionId, rows, managedRows);
}

function prune(
	store: ReturnType<typeof createSubagentRunStore>,
	sessionId: string,
	runIds: readonly string[],
	expected: TerminalRunPruneExpectations,
	verify: TerminalRunPruneVerifier,
): { registry: string[]; history: string[] } {
	if (!store.pruneVerifiedTerminalRuns) throw new Error("pruneVerifiedTerminalRuns is unavailable");
	return store.pruneVerifiedTerminalRuns(sessionId, runIds, expected, verify);
}

describe("run-store shared transactions", () => {
	it("preserves the latest foreign and opaque rows across interleaved session writes and history upserts", () => {
		const { cwd } = makeProject();
		const first = createSubagentRunStore(cwd);
		const second = createSubagentRunStore(cwd);
		const opaque: PersistedRegistryEntry = {
			kind: "incompatible",
			raw: { oldSchema: true, marker: "keep" },
			reason: "fixture",
		};
		const unknownOwner = entry("unknown-owner", "session-a", {
			owner: { kind: "extension", id: "plugin-owner" },
		});
		first.writeRegistry([entry("a-old"), entry("b-old", "session-b"), opaque, unknownOwner]);

		const staleFirstSnapshot = first.readRegistry();
		const staleSecondSnapshot = second.readRegistry();
		writeOwnedRegistry(second, "session-b", [
			...staleSecondSnapshot.filter(
				(row) =>
					!isIncompatibleRegistryEntry(row) &&
					row.owner.kind === "conversation" &&
					row.owner.sessionId === "session-b" &&
					row.id !== "b-old",
			),
			entry("b-new", "session-b"),
		]);
		writeOwnedRegistry(first, "session-a", [
			...staleFirstSnapshot.filter(
				(row) =>
					!isIncompatibleRegistryEntry(row) &&
					row.owner.kind === "conversation" &&
					row.owner.sessionId === "session-a" &&
					row.id !== "a-old",
			),
			entry("a-new"),
		]);

		const rows = first.readRegistry();
		const validRows = rows.filter((row): row is AgentRegistryEntry => !isIncompatibleRegistryEntry(row));
		expect(validRows.map((row) => row.id).sort()).toEqual(["a-new", "b-new", "unknown-owner"].sort());
		expect(rows.filter(isIncompatibleRegistryEntry).map((row) => row.raw)).toEqual([
			{ oldSchema: true, marker: "keep" },
		]);
		expect(validRows.find((row) => row.id === "b-new")?.owner).toEqual({
			kind: "conversation",
			sessionId: "session-b",
		});

		first.recordCompleted(history("history-a"));
		second.recordCompleted(history("history-b", "session-b"));
		first.recordCompleted({ ...history("history-a"), result: "updated" });
		expect(
			first
				.readHistory()
				.map((row) => row.id)
				.sort(),
		).toEqual(["history-a", "history-b"]);
		expect(first.readHistory().find((row) => row.id === "history-a")?.result).toBe("updated");
		expect(readFileSync(historyFilePath(cwd), "utf8")).toContain("history-b");
	});

	it("uses conversation owner, never parentSession, as the namespace authority", () => {
		const cases: Array<{ row: AgentRegistryEntry; writable: boolean }> = [
			{
				row: entry("owner-a-parent-b", "session-a", { parentSession: { sessionId: "session-b" } }),
				writable: true,
			},
			{
				row: entry("owner-a-invalid-parent", "session-a", { parentSession: { sessionId: "" } }),
				writable: true,
			},
			{
				row: entry("owner-b-parent-a", "session-b", { parentSession: { sessionId: "session-a" } }),
				writable: false,
			},
			{
				row: entry("extension-parent-a", "session-a", {
					owner: { kind: "extension", id: "other-extension" },
					parentSession: { sessionId: "session-a" },
				}),
				writable: false,
			},
		];

		for (const { row, writable } of cases) {
			const { cwd } = makeProject();
			const store = createSubagentRunStore(cwd);
			if (writable) {
				writeOwnedRegistry(store, "session-a", [row]);
				expect(store.readRegistry()).toContainEqual(row);
			} else {
				expect(() => writeOwnedRegistry(store, "session-a", [row])).toThrow(RunStoreConflictError);
				expect(store.readRegistry()).toEqual([]);
			}
		}
	});

	it("preserves a writer's owner override across another owner's flush and permits exact writer update/removal", () => {
		const { cwd } = makeProject();
		const first = createSubagentRunStore(cwd);
		const second = createSubagentRunStore(cwd);
		const override = entry("emitted-by-a", "session-b", {
			nativeWriterId: "session-a",
			parentSession: { sessionId: "session-a" },
		});
		const normal = entry("emitted-by-b", "session-b", { nativeWriterId: "session-b" });
		const overrideGrant = [{ id: override.id, owner: override.owner }];
		const normalGrant = [{ id: normal.id, owner: normal.owner }];

		writeOwnedRegistry(first, "session-a", [override], overrideGrant);
		writeOwnedRegistry(second, "session-b", [normal], normalGrant);
		expect(first.readRegistry()).toEqual(expect.arrayContaining([override, normal]));

		const wrongWriter = { ...override, nativeWriterId: "session-b", result: "must not replace A" };
		const beforeWrongWriter = readFileSync(registryFilePath(cwd), "utf8");
		expect(() =>
			writeOwnedRegistry(second, "session-b", [normal, wrongWriter], [...normalGrant, ...overrideGrant]),
		).toThrow(RunStoreConflictError);
		expect(readFileSync(registryFilePath(cwd), "utf8")).toBe(beforeWrongWriter);

		const updated = { ...override, result: "updated by A" };
		writeOwnedRegistry(first, "session-a", [updated], overrideGrant);
		expect(first.readRegistry()).toEqual(expect.arrayContaining([updated, normal]));
		writeOwnedRegistry(first, "session-a", [], overrideGrant);
		expect(first.readRegistry()).toEqual([normal]);
	});

	it("coerces malformed native writer markers as incompatible without normalization", () => {
		const valid = { ...entry("marker-valid"), nativeWriterId: "w".repeat(256) };
		expect(coerceRegistryEntry(valid)).toEqual(valid);
		expect(isIncompatibleRegistryEntry(coerceRegistryEntry(entry("marker-missing")))).toBe(false);

		for (const marker of ["", " writer", "writer ", "writer\n", "wi\u0000ter", "a".repeat(257), null, 7]) {
			const malformed = { ...entry("marker-invalid"), nativeWriterId: marker };
			expect(coerceRegistryEntry(malformed)).toEqual({
				kind: "incompatible",
				raw: malformed,
				reason: "registry row has an invalid native writer marker",
			});
		}
	});

	it("distinguishes explicit strict empty grants from omitted legacy owner scope", () => {
		const { cwd } = makeProject();
		const store = createSubagentRunStore(cwd);
		const native = entry("native-owner-a", "session-a", { nativeWriterId: "session-a" });
		const legacy = entry("legacy-owner-a", "session-a");
		writeOwnedRegistry(store, "session-a", [native], [{ id: native.id, owner: native.owner }]);
		store.writeRegistry([native, legacy]);

		const beforeRejected = readFileSync(registryFilePath(cwd), "utf8");
		expect(() => writeOwnedRegistry(store, "session-a", [legacy], [])).toThrow(RunStoreConflictError);
		expect(readFileSync(registryFilePath(cwd), "utf8")).toBe(beforeRejected);

		writeOwnedRegistry(store, "session-a", [], []);
		expect(store.readRegistry()).toEqual(expect.arrayContaining([native, legacy]));
		writeOwnedRegistry(store, "session-a", []);
		expect(store.readRegistry()).toEqual([native]);
	});

	it("does not grant strict removal or replacement authority to a markerless latest row", () => {
		const { cwd } = makeProject();
		const store = createSubagentRunStore(cwd);
		const legacy = entry("markerless-latest", "session-a");
		store.writeRegistry([legacy]);
		const grant = [{ id: legacy.id, owner: legacy.owner }];

		writeOwnedRegistry(store, "session-a", [], grant);
		expect(store.readRegistry()).toContainEqual(legacy);
		const beforeFailed = readFileSync(registryFilePath(cwd), "utf8");
		const stampedAttempt = { ...legacy, nativeWriterId: "session-a", result: "not authorized" };
		expect(() => writeOwnedRegistry(store, "session-a", [stampedAttempt], grant)).toThrow(RunStoreConflictError);
		expect(readFileSync(registryFilePath(cwd), "utf8")).toBe(beforeFailed);
	});

	it("requires strict incoming rows to have this writer's stamp and exact managed identity", () => {
		const cases: Array<{ label: string; row: AgentRegistryEntry; grants: ManagedRegistryRowIdentity[] }> = [
			{
				label: "missing marker",
				row: entry("missing-marker", "session-a"),
				grants: [{ id: "missing-marker", owner: { kind: "conversation", sessionId: "session-a" } }],
			},
			{
				label: "foreign marker",
				row: entry("foreign-marker", "session-a", { nativeWriterId: "session-b" }),
				grants: [{ id: "foreign-marker", owner: { kind: "conversation", sessionId: "session-a" } }],
			},
			{
				label: "wrong owner grant",
				row: entry("wrong-owner", "session-a", { nativeWriterId: "session-a" }),
				grants: [{ id: "wrong-owner", owner: { kind: "conversation", sessionId: "session-b" } }],
			},
			{
				label: "malformed marker",
				row: { ...entry("malformed-marker", "session-a"), nativeWriterId: "session-a\n" },
				grants: [{ id: "malformed-marker", owner: { kind: "conversation", sessionId: "session-a" } }],
			},
		];
		for (const { label, row, grants } of cases) {
			const { cwd } = makeProject();
			const store = createSubagentRunStore(cwd);
			expect(() => writeOwnedRegistry(store, "session-a", [row], grants), label).toThrow(RunStoreConflictError);
			expect(existsSync(registryFilePath(cwd)), label).toBe(false);
		}
	});

	it("rejects strict same-ID collisions with foreign, wrong-owner, opaque, malformed, or ambiguous latest rows atomically", () => {
		const foreignWriter = entry("strict-collision", "session-b", { nativeWriterId: "session-b" });
		const wrongOwner = entry("strict-collision", "session-c", { nativeWriterId: "session-a" });
		const malformedMarker = { ...entry("strict-collision"), nativeWriterId: "session-a " };
		const opaque = { ...entry("strict-collision"), schemaVersion: 2 };
		const duplicate = [
			entry("strict-collision", "session-b", { nativeWriterId: "session-a" }),
			entry("strict-collision", "session-c", { nativeWriterId: "session-a" }),
		];
		const cases: Array<{ rows: unknown[]; incoming: AgentRegistryEntry; grants: ManagedRegistryRowIdentity[] }> = [
			{
				rows: [foreignWriter],
				incoming: entry("strict-collision", "session-b", { nativeWriterId: "session-a" }),
				grants: [{ id: "strict-collision", owner: foreignWriter.owner }],
			},
			{
				rows: [wrongOwner],
				incoming: entry("strict-collision", "session-b", { nativeWriterId: "session-a" }),
				grants: [{ id: "strict-collision", owner: { kind: "conversation", sessionId: "session-b" } }],
			},
			{
				rows: [wrongOwner],
				incoming: entry("strict-collision", "session-b", { nativeWriterId: "session-a" }),
				grants: [
					{ id: "strict-collision", owner: { kind: "conversation", sessionId: "session-b" } },
					{ id: "strict-collision", owner: wrongOwner.owner },
				],
			},
			{
				rows: [opaque],
				incoming: entry("strict-collision", "session-a", { nativeWriterId: "session-a" }),
				grants: [{ id: "strict-collision", owner: { kind: "conversation", sessionId: "session-a" } }],
			},
			{
				rows: [malformedMarker],
				incoming: entry("strict-collision", "session-a", { nativeWriterId: "session-a" }),
				grants: [{ id: "strict-collision", owner: { kind: "conversation", sessionId: "session-a" } }],
			},
			{
				rows: duplicate,
				incoming: entry("strict-collision", "session-b", { nativeWriterId: "session-a" }),
				grants: [{ id: "strict-collision", owner: { kind: "conversation", sessionId: "session-b" } }],
			},
		];
		for (const { rows, incoming, grants } of cases) {
			const { cwd } = makeProject();
			const store = createSubagentRunStore(cwd);
			mkdirSync(join(cwd, "..", ".pi", "teams"), { recursive: true });
			writeFileSync(registryFilePath(cwd), JSON.stringify(rows), "utf8");
			const before = readFileSync(registryFilePath(cwd), "utf8");
			expect(() => writeOwnedRegistry(store, "session-a", [incoming], grants)).toThrow(RunStoreConflictError);
			expect(readFileSync(registryFilePath(cwd), "utf8")).toBe(before);
		}
	});

	it("rejects strict duplicate incoming IDs even when both owner identities are granted", () => {
		const { cwd } = makeProject();
		const store = createSubagentRunStore(cwd);
		const first = entry("same-incoming-id", "session-b", { nativeWriterId: "session-a" });
		const second = entry("same-incoming-id", "session-c", { nativeWriterId: "session-a" });
		const grants = [
			{ id: first.id, owner: first.owner },
			{ id: second.id, owner: second.owner },
		];
		expect(() => writeOwnedRegistry(store, "session-a", [first, second], grants)).toThrow(/duplicate incoming/i);
		expect(existsSync(registryFilePath(cwd))).toBe(false);
	});

	it("does not let legacy scoped or full-file writes introduce new native rows", () => {
		const { cwd } = makeProject();
		const store = createSubagentRunStore(cwd);
		const native = entry("new-native", "session-a", { nativeWriterId: "writer-a" });
		expect(() => writeOwnedRegistry(store, "session-a", [native])).toThrow(RunStoreConflictError);
		expect(existsSync(registryFilePath(cwd))).toBe(false);
		expect(() => store.writeRegistry([native])).toThrow(RunStoreConflictError);
		expect(existsSync(registryFilePath(cwd))).toBe(false);
	});

	it("preserves latest marked native rows in both legacy writers and rejects stale marked snapshots", () => {
		const { cwd } = makeProject();
		const store = createSubagentRunStore(cwd);
		const native = entry("native-preserved", "session-a", { nativeWriterId: "writer-a" });
		writeOwnedRegistry(store, "writer-a", [native], [{ id: native.id, owner: native.owner }]);

		writeOwnedRegistry(store, "session-a", [entry("legacy-scoped")]);
		store.writeRegistry([entry("legacy-full")]);
		expect(store.readRegistry()).toEqual(expect.arrayContaining([native]));

		const updatedNative = { ...native, result: "newer native state" };
		writeOwnedRegistry(store, "writer-a", [updatedNative], [{ id: native.id, owner: native.owner }]);
		const beforeScopedStale = readFileSync(registryFilePath(cwd), "utf8");
		expect(() => writeOwnedRegistry(store, "session-a", [native])).toThrow(RunStoreConflictError);
		expect(readFileSync(registryFilePath(cwd), "utf8")).toBe(beforeScopedStale);

		const beforeFullStale = readFileSync(registryFilePath(cwd), "utf8");
		expect(() => store.writeRegistry([native, entry("legacy-stale-full")])).toThrow(RunStoreConflictError);
		expect(readFileSync(registryFilePath(cwd), "utf8")).toBe(beforeFullStale);
		store.writeRegistry([updatedNative]);
		expect(store.readRegistry()).toContainEqual(updatedNative);
	});

	it("refuses cached foreign input even when its parentSession matches the writer", () => {
		const { cwd } = makeProject();
		const store = createSubagentRunStore(cwd);
		const foreign = entry("foreign-input", "session-b", { parentSession: { sessionId: "session-a" } });
		store.writeRegistry([foreign]);
		const before = readFileSync(registryFilePath(cwd), "utf8");

		expect(() => writeOwnedRegistry(store, "session-a", [entry("new-owned"), foreign])).toThrow(
			/without conversation or manager identity authority/i,
		);
		expect(readFileSync(registryFilePath(cwd), "utf8")).toBe(before);
		expect(store.readRegistry()).toMatchObject([{ id: "foreign-input" }]);
	});

	it("admits and later removes only exact manager-emitted extension and owner-override identities", () => {
		const { cwd } = makeProject();
		const store = createSubagentRunStore(cwd);
		const extensionOwned = entry("manager-extension", "session-a", {
			owner: { kind: "extension", id: "manager" },
			nativeWriterId: "session-a",
			parentSession: { sessionId: "session-a" },
		});
		const ownerOverride = entry("manager-override", "session-b", {
			nativeWriterId: "session-a",
			parentSession: { sessionId: "session-a" },
		});
		const foreignExtension = entry("foreign-extension", "session-a", {
			owner: { kind: "extension", id: "other-extension" },
			parentSession: { sessionId: "session-a" },
		});
		const managedRows: ManagedRegistryRowIdentity[] = [
			{ id: extensionOwned.id, owner: extensionOwned.owner },
			{ id: ownerOverride.id, owner: ownerOverride.owner },
		];
		store.writeRegistry([foreignExtension]);

		writeOwnedRegistry(store, "session-a", [extensionOwned, ownerOverride], managedRows);
		expect(
			store
				.readRegistry()
				.map((row) => (isIncompatibleRegistryEntry(row) ? "opaque" : row.id))
				.sort(),
		).toEqual(["foreign-extension", "manager-extension", "manager-override"].sort());

		const beforeForgedWrite = readFileSync(registryFilePath(cwd), "utf8");
		const forgedOwner = entry("manager-override", "session-c", {
			nativeWriterId: "session-a",
			parentSession: { sessionId: "session-a" },
		});
		expect(() => writeOwnedRegistry(store, "session-a", [forgedOwner], managedRows)).toThrow(
			/without this native writer and exact manager identity authority/i,
		);
		expect(readFileSync(registryFilePath(cwd), "utf8")).toBe(beforeForgedWrite);

		// The identities from the prior successful write authorize removal even
		// though neither row appears in the replacement snapshot.
		writeOwnedRegistry(store, "session-a", [], managedRows);
		expect(store.readRegistry().map((row) => (isIncompatibleRegistryEntry(row) ? "opaque" : row.id))).toEqual([
			"foreign-extension",
		]);
	});

	it.each(["valid foreign", "opaque"] as const)("preserves bytes on collision with a %s receipt", (kind) => {
		const { cwd } = makeProject();
		const store = createSubagentRunStore(cwd);
		const collision =
			kind === "valid foreign"
				? entry("colliding-id", "session-b", { parentSession: { sessionId: "session-a" } })
				: { ...entry("colliding-id"), schemaVersion: 2 };
		store.writeRegistry([collision]);
		const before = readFileSync(registryFilePath(cwd), "utf8");

		expect(() => writeOwnedRegistry(store, "session-a", [entry("colliding-id")])).toThrow(RunStoreConflictError);
		expect(readFileSync(registryFilePath(cwd), "utf8")).toBe(before);
	});

	it("rejects duplicate incoming and ambiguous latest receipts atomically", () => {
		const incomingProject = makeProject();
		const incomingStore = createSubagentRunStore(incomingProject.cwd);
		const duplicateIncoming = [
			entry("duplicate-incoming"),
			entry("duplicate-incoming", "session-a", { result: "second" }),
		];
		expect(() => writeOwnedRegistry(incomingStore, "session-a", duplicateIncoming)).toThrow(
			/ambiguous duplicate incoming/i,
		);
		expect(existsSync(registryFilePath(incomingProject.cwd))).toBe(false);

		const latestProject = makeProject();
		const latestStore = createSubagentRunStore(latestProject.cwd);
		const duplicateLatest = [entry("duplicate-latest"), entry("duplicate-latest", "session-a", { result: "second" })];
		latestStore.writeRegistry(duplicateLatest);
		const before = readFileSync(registryFilePath(latestProject.cwd), "utf8");
		expect(() => writeOwnedRegistry(latestStore, "session-a", [entry("new-receipt")])).toThrow(
			/ambiguous duplicate latest/i,
		);
		expect(readFileSync(registryFilePath(latestProject.cwd), "utf8")).toBe(before);
	});

	it("upserts history by exact actual owner and deduplicates only that owner", () => {
		const { cwd } = makeProject();
		mkdirSync(join(cwd, "..", ".pi", "teams"), { recursive: true });
		const store = createSubagentRunStore(cwd);
		const ownerA = history("shared-history-id", "session-a", {
			result: "old-a",
			parentSession: { sessionId: "parent-old" },
		});
		const duplicateOwnerA = history("shared-history-id", "session-a", {
			result: "duplicate-a",
			parentSession: { sessionId: "parent-duplicate" },
		});
		const ownerB = history("shared-history-id", "session-b", {
			result: "foreign-b",
			parentSession: { sessionId: "session-a" },
		});
		const extension = history("shared-history-id", "session-a", {
			owner: { kind: "extension", id: "foreign-extension" },
			result: "extension-row",
			parentSession: { sessionId: "session-a" },
		});
		writeFileSync(historyFilePath(cwd), JSON.stringify([ownerA, duplicateOwnerA, ownerB, extension]), "utf8");

		store.recordCompleted(
			history("shared-history-id", "session-a", {
				result: "updated-a",
				parentSession: { sessionId: "session-b" },
			}),
		);
		const rows = store.readHistory();
		expect(rows).toHaveLength(3);
		expect(
			rows.filter((row) => row.owner.kind === "conversation" && row.owner.sessionId === "session-a"),
		).toMatchObject([{ result: "updated-a", parentSession: { sessionId: "session-b" } }]);
		expect(rows.find((row) => row.owner.kind === "conversation" && row.owner.sessionId === "session-b")?.result).toBe(
			"foreign-b",
		);
		expect(rows.find((row) => row.owner.kind === "extension")?.result).toBe("extension-row");
	});

	it("refuses parent-matching foreign and extension rows as prune expectations", () => {
		const cases = [
			{
				row: terminal("foreign-prune", "session-b", { parentSession: { sessionId: "session-a" } }),
				historyRow: history("foreign-prune", "session-b", { parentSession: { sessionId: "session-a" } }),
			},
			{
				row: terminal("extension-prune", "session-a", {
					owner: { kind: "extension", id: "other-extension" },
					parentSession: { sessionId: "session-a" },
				}),
				historyRow: history("extension-prune", "session-a", {
					owner: { kind: "extension", id: "other-extension" },
					parentSession: { sessionId: "session-a" },
				}),
			},
		];
		for (const { row, historyRow } of cases) {
			const { cwd } = makeProject();
			const store = createSubagentRunStore(cwd);
			store.writeRegistry([row]);
			store.recordCompleted(historyRow);
			const registryBefore = readFileSync(registryFilePath(cwd), "utf8");
			const historyBefore = readFileSync(historyFilePath(cwd), "utf8");
			const verify = vi.fn(() => true);

			expect(() => prune(store, "session-a", [row.id], { registry: [row], history: [] }, verify)).toThrow(
				/owner matching the requested session/i,
			);
			expect(() => prune(store, "session-a", [row.id], { registry: [], history: [historyRow] }, verify)).toThrow(
				/owner matching the requested session/i,
			);
			expect(readFileSync(registryFilePath(cwd), "utf8")).toBe(registryBefore);
			expect(readFileSync(historyFilePath(cwd), "utf8")).toBe(historyBefore);
			expect(verify).not.toHaveBeenCalled();
		}
	});

	it("prunes only exact verified terminal rows and retains foreign, opaque, active, recovery, and stale rows", () => {
		const { cwd } = makeProject();
		const store = createSubagentRunStore(cwd);
		const active = entry("registry-active");
		delete active.handle;
		const registryRows: PersistedRegistryEntry[] = [
			terminal("registry-safe"),
			terminal("registry-changed", "session-a", { result: "before" }),
			active,
			terminal("registry-recovery", "session-a", { recoveryError: "cleanup uncertain" }),
			terminal("registry-foreign", "session-b"),
			terminal("registry-unknown", "session-a", { owner: { kind: "extension", id: "plugin-owner" } }),
			{ kind: "incompatible", raw: "opaque-registry", reason: "fixture" },
		];
		store.writeRegistry(registryRows);
		const historyRows = [
			history("history-safe"),
			history("history-recovery", "session-a", { recoveryError: "needs recovery" }),
			history("history-foreign", "session-b"),
			history("history-unknown", "session-a", { owner: { kind: "extension", id: "plugin-owner" } }),
		];
		for (const row of historyRows) store.recordCompleted(row);

		const expected: TerminalRunPruneExpectations = {
			registry: [
				terminal("registry-safe"),
				terminal("registry-changed", "session-a", { result: "before" }),
				active,
				terminal("registry-recovery", "session-a", { recoveryError: "cleanup uncertain" }),
			],
			history: [history("history-safe"), history("history-recovery", "session-a", { recoveryError: "needs recovery" })],
		};
		const changedRows = registryRows.map((row) => {
			if (isIncompatibleRegistryEntry(row)) return row.raw;
			return row.id === "registry-changed" ? { ...row, result: "after" } : row;
		});
		writeFileSync(registryFilePath(cwd), JSON.stringify(changedRows), "utf8");

		const verify = vi.fn<TerminalRunPruneVerifier>(() => true);
		const result = prune(
			store,
			"session-a",
			[
				"registry-safe",
				"registry-changed",
				"registry-active",
				"registry-recovery",
				"registry-foreign",
				"registry-unknown",
				"history-safe",
				"history-recovery",
			],
			expected,
			verify,
		);

		expect(result).toEqual({ registry: ["registry-safe"], history: ["history-safe"] });
		const afterRegistry = store.readRegistry();
		expect(afterRegistry.map((row) => (isIncompatibleRegistryEntry(row) ? row.raw : row.id))).toEqual([
			"registry-changed",
			"registry-active",
			"registry-recovery",
			"registry-foreign",
			"registry-unknown",
			"opaque-registry",
		]);
		const validAfterRegistry = afterRegistry.filter(
			(row): row is AgentRegistryEntry => !isIncompatibleRegistryEntry(row),
		);
		expect(validAfterRegistry.find((row) => row.id === "registry-changed")?.result).toBe("after");
		expect(
			store
				.readHistory()
				.map((row) => row.id)
				.sort(),
		).toEqual(["history-recovery", "history-foreign", "history-unknown"].sort());
		expect(verify).toHaveBeenCalledTimes(3);
	});

	it("does not permit a verifier callback to recurse into store mutation", () => {
		const { cwd } = makeProject();
		const store = createSubagentRunStore(cwd);
		const row = terminal("recurse");
		store.writeRegistry([row]);
		const expected: TerminalRunPruneExpectations = { registry: [row], history: [] };
		const verify: TerminalRunPruneVerifier = () => {
			store.recordCompleted(history("nested-write"));
			return true;
		};

		expect(() => prune(store, "session-a", [row.id], expected, verify)).toThrow(RunStoreConflictError);
		expect(store.readRegistry()).toMatchObject([{ id: "recurse" }]);
		expect(store.readHistory()).toEqual([]);
	});

	it("fails closed on corrupt registry/history instead of replacing their bytes", () => {
		const { cwd } = makeProject();
		const store = createSubagentRunStore(cwd);
		mkdirSync(join(cwd, "..", ".pi", "teams"), { recursive: true });

		const corruptRegistry = "{ registry is corrupt";
		writeFileSync(registryFilePath(cwd), corruptRegistry, "utf8");
		expect(() => writeOwnedRegistry(store, "session-a", [entry("new-run")])).toThrow(/refusing to rewrite/i);
		expect(readFileSync(registryFilePath(cwd), "utf8")).toBe(corruptRegistry);

		expect(() => store.writeRegistry([entry("legacy-write")])).toThrow(/refusing to rewrite/i);
		expect(readFileSync(registryFilePath(cwd), "utf8")).toBe(corruptRegistry);

		const newerRegistry = JSON.stringify({ schemaVersion: 2, rows: [] });
		writeFileSync(registryFilePath(cwd), newerRegistry, "utf8");
		expect(() => writeOwnedRegistry(store, "session-a", [entry("new-run")])).toThrow(/unexpected shape/i);
		expect(readFileSync(registryFilePath(cwd), "utf8")).toBe(newerRegistry);

		const corruptHistory = "[ history is corrupt";
		writeFileSync(historyFilePath(cwd), corruptHistory, "utf8");
		expect(() => store.recordCompleted(history("new-history"))).toThrow(/refusing to rewrite/i);
		expect(readFileSync(historyFilePath(cwd), "utf8")).toBe(corruptHistory);

		const newerHistory = JSON.stringify({ schemaVersion: 2, rows: [] });
		writeFileSync(historyFilePath(cwd), newerHistory, "utf8");
		expect(() => store.recordCompleted(history("new-history"))).toThrow(/unexpected shape/i);
		expect(readFileSync(historyFilePath(cwd), "utf8")).toBe(newerHistory);
	});

	it("fails closed promptly on a held lock and reclaims only an injected positive-dead owner", () => {
		const { cwd, teamsDir } = makeProject();
		const lockPath = runStoreLockPath(teamsDir);
		mkdirSync(teamsDir, { recursive: true });
		writeFileSync(lockPath, JSON.stringify({ version: 1, pid: process.pid, token: "held-token" }), "utf8");
		const heldStore = createSubagentRunStore(cwd);
		const startedAt = performance.now();
		expect(() => heldStore.recordCompleted(history("blocked"))).toThrow(RunStoreConflictError);
		expect(performance.now() - startedAt).toBeLessThan(250);
		expect(existsSync(lockPath)).toBe(true);

		rmSync(lockPath);
		writeFileSync(
			lockPath,
			JSON.stringify({ version: 1, pid: 999_999, token: "dead-token", hostId: "a".repeat(64) }),
			"utf8",
		);
		const livenessCalls: number[] = [];
		const recoveringStore = createSubagentRunStore(cwd, {
			getHostId: () => "a".repeat(64),
			probeProcess: (pid) => {
				livenessCalls.push(pid);
				return "esrch";
			},
		});
		recoveringStore.recordCompleted(history("after-reclaim"));
		expect(livenessCalls).toEqual([999_999]);
		expect(existsSync(lockPath)).toBe(false);
		expect(recoveringStore.readHistory().map((row) => row.id)).toEqual(["after-reclaim"]);
	});

	it("never probes or reclaims a foreign or unscoped lock owner", () => {
		const { teamsDir } = makeProject();
		mkdirSync(teamsDir, { recursive: true });
		const lockPath = runStoreLockPath(teamsDir);
		const probe = vi.fn(() => "esrch" as const);
		for (const hostId of [undefined, "b".repeat(64)]) {
			const owner = { version: 1, pid: 999_999, token: "foreign-token", hostId };
			writeFileSync(lockPath, JSON.stringify(owner));
			expect(() =>
				withRunStoreLock(teamsDir, () => {}, { getHostId: () => "a".repeat(64), probeProcess: probe }),
			).toThrow(RunStoreConflictError);
			expect(JSON.parse(readFileSync(lockPath, "utf8"))).toEqual(JSON.parse(JSON.stringify(owner)));
		}
		expect(probe).not.toHaveBeenCalled();
	});

	it("releases a live owner's lock even while another process owns the reclaim gate", () => {
		const { teamsDir } = makeProject();
		const lockPath = runStoreLockPath(teamsDir);
		withRunStoreLock(teamsDir, () => mkdirSync(`${lockPath}.recovery`));
		expect(existsSync(lockPath)).toBe(false);
	});

	it("preserves explicitly newer owned rows instead of adopting or pruning them", () => {
		const { cwd } = makeProject();
		const store = createSubagentRunStore(cwd);
		const newer = { ...terminal("future-owned"), schemaVersion: 2 };
		store.writeRegistry([newer]);
		writeOwnedRegistry(store, "session-a", [entry("new-current")]);
		const opaque = store.readRegistry().filter(isIncompatibleRegistryEntry);
		expect(opaque.map((row) => row.raw)).toEqual([newer]);
		expect(prune(store, "session-a", [newer.id], { registry: [newer], history: [] }, () => true)).toEqual({
			registry: [],
			history: [],
		});
	});

	it("keeps corrupt/newer lock owners blocked and releases only its exact token", () => {
		const { cwd, teamsDir } = makeProject();
		const lockPath = runStoreLockPath(teamsDir);
		mkdirSync(teamsDir, { recursive: true });
		const corrupt = JSON.stringify({ version: 2, pid: 999_999, token: "future-lock" });
		writeFileSync(lockPath, corrupt, "utf8");
		const probe = vi.fn(() => "esrch" as const);
		const store = createSubagentRunStore(cwd, { probeProcess: probe });
		expect(() => store.recordCompleted(history("blocked-corrupt-lock"))).toThrow(RunStoreConflictError);
		expect(probe).not.toHaveBeenCalled();
		expect(readFileSync(lockPath, "utf8")).toBe(corrupt);

		rmSync(lockPath);
		vi.spyOn(console, "warn").mockImplementation(() => {});
		withRunStoreLock(teamsDir, () => {
			rmSync(lockPath);
			writeFileSync(lockPath, JSON.stringify({ version: 1, pid: process.pid, token: "replacement-token" }), "utf8");
		});
		expect(JSON.parse(readFileSync(lockPath, "utf8"))).toEqual({
			version: 1,
			pid: process.pid,
			token: "replacement-token",
		});
	});
});
