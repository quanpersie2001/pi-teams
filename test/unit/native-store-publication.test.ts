import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type {
	AgentRegistryEntry,
	CompletedRunHistoryEntry,
	ManagedRegistryRowIdentity,
	PersistedRegistryEntry,
	SubagentRunStore,
} from "../../extension-src/pi-teams/app/run-registry.js";
import {
	type CreateSubagentRunStoreOptions,
	createSubagentRunStore,
	historyFilePath,
	type ReferencePublicationInput,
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
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeProject(): { cwd: string; teamsDir: string } {
	const root = mkdtempSync(join(tmpdir(), "pi-teams-native-store-publication-"));
	roots.push(root);
	mkdirSync(join(root, ".pi"), { recursive: true });
	const cwd = join(root, "work");
	mkdirSync(cwd);
	return { cwd, teamsDir: join(root, ".pi", "teams") };
}

function registryEntry(id: string, overrides: Partial<AgentRegistryEntry> = {}): AgentRegistryEntry {
	const childId = `child-${id}`;
	return {
		id,
		type: "explore",
		description: id,
		status: "running",
		backend: "process",
		handle: {
			kind: "process",
			childId,
			socketPath: `/tmp/${id}.sock`,
			token: `token-${id}`,
			runDir: `/tmp/${id}`,
			launcher: { kind: "headless", childId, pid: 123 },
			sessionFile: `/tmp/${id}-handle.jsonl`,
		},
		sessionFile: `/tmp/${id}.jsonl`,
		resultFile: `/tmp/${id}-result.md`,
		cwd: "/temporary/project",
		configCwd: "/temporary/project",
		owner: { kind: "conversation", sessionId: "writer-a" },
		nativeWriterId: "writer-a",
		delivery: "none",
		startedAt: 1,
		...overrides,
	};
}

function legacyEntry(id: string, overrides: Partial<AgentRegistryEntry> = {}): AgentRegistryEntry {
	const entry = registryEntry(id, overrides);
	delete entry.nativeWriterId;
	return entry;
}

function historyEntry(id: string, overrides: Partial<CompletedRunHistoryEntry> = {}): CompletedRunHistoryEntry {
	const entry = registryEntry(id, { status: "completed" });
	delete entry.handle;
	return { ...entry, completedAt: 2, ...overrides };
}

function readBytes(path: string): string | undefined {
	return existsSync(path) ? readFileSync(path, "utf8") : undefined;
}

function managed(row: AgentRegistryEntry): ManagedRegistryRowIdentity[] {
	return [{ id: row.id, owner: row.owner }];
}

function writeOwnedRegistry(
	store: SubagentRunStore,
	writerId: string,
	rows: readonly PersistedRegistryEntry[],
	managedRows: readonly ManagedRegistryRowIdentity[],
): void {
	if (!store.writeOwnedRegistry) throw new Error("writeOwnedRegistry is unavailable");
	store.writeOwnedRegistry(writerId, rows, managedRows);
}

it("checks legacy/full registry publication under the gate immediately before its commit", () => {
	const { cwd, teamsDir } = makeProject();
	const seed = createSubagentRunStore(cwd);
	seed.writeRegistry([legacyEntry("before")]);
	const before = readBytes(registryFilePath(cwd));
	const incoming = legacyEntry("legacy-incoming");
	const callback = vi.fn((input: ReferencePublicationInput) => {
		expect(input).toMatchObject({ source: "registry", entries: [incoming] });
		expect(existsSync(runStoreLockPath(teamsDir))).toBe(true);
		expect(readBytes(registryFilePath(cwd))).toBe(before);
	});

	createSubagentRunStore(cwd, { assertReferencePublication: callback }).writeRegistry([incoming]);

	expect(callback).toHaveBeenCalledTimes(1);
	expect(JSON.parse(readFileSync(registryFilePath(cwd), "utf8"))).toEqual(expect.arrayContaining([incoming]));
});

it("checks only validated owned replacements, not preserved foreign or opaque rows", () => {
	const { cwd, teamsDir } = makeProject();
	const seed = createSubagentRunStore(cwd);
	const foreign = legacyEntry("foreign", { owner: { kind: "conversation", sessionId: "writer-b" } });
	const opaqueRaw = { id: "opaque", schemaVersion: 2, marker: "preserve" };
	const opaque: PersistedRegistryEntry = { kind: "incompatible", raw: opaqueRaw, reason: "fixture" };
	seed.writeRegistry([foreign, opaque]);
	const before = readBytes(registryFilePath(cwd));
	const incoming = registryEntry("owned-incoming");
	const callback = vi.fn((input: ReferencePublicationInput) => {
		expect(input).toMatchObject({ source: "registry", writerId: "writer-a", entries: [incoming] });
		expect(existsSync(runStoreLockPath(teamsDir))).toBe(true);
		expect(readBytes(registryFilePath(cwd))).toBe(before);
	});

	writeOwnedRegistry(
		createSubagentRunStore(cwd, { assertReferencePublication: callback }),
		"writer-a",
		[incoming],
		managed(incoming),
	);

	expect(callback).toHaveBeenCalledTimes(1);
	expect(JSON.parse(readFileSync(registryFilePath(cwd), "utf8"))).toEqual(
		expect.arrayContaining([foreign, opaqueRaw, incoming]),
	);
});

it("checks history publication under the gate immediately before its commit", () => {
	const { cwd, teamsDir } = makeProject();
	const seed = createSubagentRunStore(cwd);
	const legacyHistory = historyEntry("before");
	delete legacyHistory.nativeWriterId;
	seed.recordCompleted(legacyHistory);
	const before = readBytes(historyFilePath(cwd));
	const incoming = historyEntry("history-incoming");
	const callback = vi.fn((input: ReferencePublicationInput) => {
		expect(input).toMatchObject({ source: "history", writerId: "writer-a", entries: [incoming] });
		expect(existsSync(runStoreLockPath(teamsDir))).toBe(true);
		expect(readBytes(historyFilePath(cwd))).toBe(before);
	});

	createSubagentRunStore(cwd, { assertReferencePublication: callback }).recordCompleted(incoming);

	expect(callback).toHaveBeenCalledTimes(1);
	expect(JSON.parse(readFileSync(historyFilePath(cwd), "utf8"))).toEqual(expect.arrayContaining([incoming]));
});

it("rejects late same-ID path/handle publication during a synthetic durable collecting phase", () => {
	const { cwd, teamsDir } = makeProject();
	const phasePath = join(teamsDir, "synthetic-catalog-phase.json");
	mkdirSync(teamsDir, { recursive: true });
	writeFileSync(phasePath, JSON.stringify({ generation: 7, phase: "active" }), "utf8");
	const callback = (input: ReferencePublicationInput): void => {
		expect(existsSync(runStoreLockPath(teamsDir))).toBe(true);
		const durablePhase = JSON.parse(readFileSync(phasePath, "utf8")) as { generation: number; phase: string };
		if (
			durablePhase.phase === "collecting" &&
			input.entries.some(
				(value) => typeof value === "object" && value !== null && "id" in value && value.id === "same-run",
			)
		)
			throw new Error("synthetic collecting phase rejects publication");
	};
	const store = createSubagentRunStore(cwd, { assertReferencePublication: callback });
	const original = registryEntry("same-run");
	const originalHistory = historyEntry("same-run");
	writeOwnedRegistry(store, "writer-a", [original], managed(original));
	store.recordCompleted(originalHistory);
	const beforeRegistry = readBytes(registryFilePath(cwd));
	const beforeHistory = readBytes(historyFilePath(cwd));
	writeFileSync(phasePath, JSON.stringify({ generation: 7, phase: "collecting" }), "utf8");

	const originalHandle = original.handle;
	if (!originalHandle) throw new Error("test row is missing its serialized handle");
	const updates: AgentRegistryEntry[] = [
		{ ...original, sessionFile: "/temporary/late-session.jsonl" },
		{ ...original, resultFile: "/temporary/late-result.md" },
		{
			...original,
			handle: { ...originalHandle, runDir: "/temporary/late-run-dir" },
		},
	];
	for (const update of updates) {
		expect(() => writeOwnedRegistry(store, "writer-a", [update], managed(update))).toThrow(
			"synthetic collecting phase rejects publication",
		);
		expect(readBytes(registryFilePath(cwd))).toBe(beforeRegistry);
		expect(readBytes(historyFilePath(cwd))).toBe(beforeHistory);
	}

	const lateHistory = {
		...originalHistory,
		sessionFile: "/temporary/late-history-session.jsonl",
		resultFile: "/temporary/late-history-result.md",
		result: "late history update",
	};
	expect(() => store.recordCompleted(lateHistory)).toThrow("synthetic collecting phase rejects publication");
	expect(readBytes(registryFilePath(cwd))).toBe(beforeRegistry);
	expect(readBytes(historyFilePath(cwd))).toBe(beforeHistory);
	expect(JSON.parse(readFileSync(phasePath, "utf8"))).toEqual({ generation: 7, phase: "collecting" });
});

it("detaches verifier input so mutation cannot alter the incoming stored row", () => {
	const { cwd } = makeProject();
	const incoming = registryEntry("detached");
	const store = createSubagentRunStore(cwd, {
		assertReferencePublication(input) {
			const row = input.entries[0] as AgentRegistryEntry;
			const handle = row.handle;
			if (!handle) throw new Error("verifier snapshot is missing its serialized handle");
			row.description = "mutated only in verifier snapshot";
			handle.runDir = "/temporary/mutated-only-in-snapshot";
		},
	});

	writeOwnedRegistry(store, "writer-a", [incoming], managed(incoming));

	expect(incoming.description).toBe("detached");
	expect(store.readRegistry()).toEqual([incoming]);
});

it("rejects an async publication verifier without awaiting or committing", () => {
	const { cwd } = makeProject();
	const incoming = registryEntry("async-verifier");
	const asyncVerifier = async (_input: ReferencePublicationInput): Promise<void> => {};
	const store = createSubagentRunStore(cwd, { assertReferencePublication: asyncVerifier });

	expect(() => writeOwnedRegistry(store, "writer-a", [incoming], managed(incoming))).toThrow(
		"Reference publication verifier must be synchronous",
	);
	expect(existsSync(registryFilePath(cwd))).toBe(false);
});

it("captures reference and writer guard function identities at construction", () => {
	const { cwd } = makeProject();
	const firstPublication = vi.fn();
	const replacementPublication = vi.fn(() => {
		throw new Error("replacement publication callback must not be adopted");
	});
	const firstWriterGuard = vi.fn();
	const replacementWriterGuard = vi.fn(() => {
		throw new Error("replacement writer guard must not be adopted");
	});
	const options: CreateSubagentRunStoreOptions = {
		assertReferencePublication: firstPublication,
		assertWritable: firstWriterGuard,
	};
	const store = createSubagentRunStore(cwd, options);
	options.assertReferencePublication = replacementPublication;
	options.assertWritable = replacementWriterGuard;
	const incoming = registryEntry("captured");

	writeOwnedRegistry(store, "writer-a", [incoming], managed(incoming));

	expect(firstPublication).toHaveBeenCalledTimes(1);
	expect(replacementPublication).not.toHaveBeenCalled();
	expect(firstWriterGuard).toHaveBeenNthCalledWith(1, "writer-a");
	expect(firstWriterGuard).toHaveBeenNthCalledWith(2, "writer-a");
	expect(replacementWriterGuard).not.toHaveBeenCalled();
});

it("rechecks the captured native writer guard under the gate before commit", () => {
	const { cwd, teamsDir } = makeProject();
	let calls = 0;
	const assertWritable = vi.fn((writerId?: string) => {
		calls++;
		expect(writerId).toBe("writer-a");
		if (calls === 2) {
			expect(existsSync(runStoreLockPath(teamsDir))).toBe(true);
			throw new Error("captured writer lease was revoked after admission");
		}
	});
	const incoming = registryEntry("guarded");
	const store = createSubagentRunStore(cwd, { assertWritable });

	expect(() => writeOwnedRegistry(store, "writer-a", [incoming], managed(incoming))).toThrow(
		"captured writer lease was revoked after admission",
	);
	expect(assertWritable).toHaveBeenCalledTimes(2);
	expect(existsSync(registryFilePath(cwd))).toBe(false);
	expect(existsSync(runStoreLockPath(teamsDir))).toBe(false);
});

it("fails fast for busy and reentrant publication callbacks without committing partial rows", () => {
	const { cwd, teamsDir } = makeProject();
	const busyCallback = vi.fn();
	const busyStore = createSubagentRunStore(cwd, { assertReferencePublication: busyCallback });
	const busyIncoming = registryEntry("busy");
	expect(() =>
		withRunStoreLock(teamsDir, () => writeOwnedRegistry(busyStore, "writer-a", [busyIncoming], managed(busyIncoming))),
	).toThrow(RunStoreConflictError);
	expect(busyCallback).not.toHaveBeenCalled();
	expect(existsSync(registryFilePath(cwd))).toBe(false);

	let reentrantStore!: ReturnType<typeof createSubagentRunStore>;
	const reentrantIncoming = registryEntry("reentrant");
	const reentrantCallback = vi.fn(() => reentrantStore.writeRegistry([registryEntry("nested")]));
	reentrantStore = createSubagentRunStore(cwd, { assertReferencePublication: reentrantCallback });
	expect(() => writeOwnedRegistry(reentrantStore, "writer-a", [reentrantIncoming], managed(reentrantIncoming))).toThrow(
		RunStoreConflictError,
	);
	expect(reentrantCallback).toHaveBeenCalledTimes(1);
	expect(existsSync(registryFilePath(cwd))).toBe(false);
	expect(existsSync(runStoreLockPath(teamsDir))).toBe(false);
});
