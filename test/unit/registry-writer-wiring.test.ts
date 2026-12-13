import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { LoadedAgentFile, RawAgentLoader } from "../../extension-src/pi-teams/app/agent-registry.js";
import { createPiSubagentsApp, type PiSubagentsApp } from "../../extension-src/pi-teams/app/index.js";
import type {
	AgentRegistryEntry,
	CompletedRunHistoryEntry,
	ManagedRegistryRowIdentity,
	PersistedRegistryEntry,
	SubagentRunStore,
} from "../../extension-src/pi-teams/app/run-registry.js";
import type { TeamStore } from "../../extension-src/pi-teams/app/team-service.js";
import { sanitizeSettings } from "../../extension-src/pi-teams/domain/config.js";
import { createSubagentRunStore, registryFilePath } from "../../extension-src/pi-teams/pi/registry-host.js";
import { FakeBackend } from "../helpers/fake-backend.js";

const apps: PiSubagentsApp[] = [];
const roots: string[] = [];

afterEach(async () => {
	for (const app of apps.splice(0)) await app.manager.dispose();
	vi.restoreAllMocks();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function receipt(id: string, sessionId = "session-a"): AgentRegistryEntry {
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
			runDir: `/tmp/${id}`,
			launcher: { kind: "headless", childId: `child-${id}`, pid: 123 },
		},
		cwd: "/temporary/project",
		configCwd: "/temporary/project",
		owner: { kind: "conversation", sessionId },
		nativeWriterId: sessionId,
		delivery: "none",
		startedAt: 1,
	};
}

function fixture(
	options: {
		loader?: RawAgentLoader;
		rows?: PersistedRegistryEntry[];
		teams?: boolean;
		rememberAgents?: boolean;
		realStore?: boolean;
		projectRoot?: string;
		idPrefix?: string;
	} = {},
) {
	let sessionId = "session-a";
	let nextId = 0;
	const backend = new FakeBackend();
	const writes: Array<{
		sessionId: string;
		entries: readonly PersistedRegistryEntry[];
		managedRows: readonly ManagedRegistryRowIdentity[];
	}> = [];
	const spyStore: SubagentRunStore = {
		readRegistry: () => structuredClone(options.rows ?? []),
		writeRegistry: vi.fn(() => {
			throw new Error("Native caller used legacy whole-file writer");
		}),
		writeOwnedRegistry: (scope, entries, managedRows = []) => {
			writes.push(structuredClone({ sessionId: scope, entries, managedRows }));
		},
		readHistory: () => [],
		recordCompleted: vi.fn(),
	};
	const teamStores = new Map<string, TeamStore>();
	const root = options.projectRoot ?? mkdtempSync(join(tmpdir(), "pi-teams-writer-wiring-"));
	if (!options.projectRoot) roots.push(root);
	if (options.realStore) mkdirSync(join(root, ".pi"), { recursive: true });
	const store = options.realStore ? createSubagentRunStore(root) : spyStore;
	const app = createPiSubagentsApp({
		sources: [],
		loader: options.loader ?? (async () => []),
		settings: sanitizeSettings({ rememberAgents: options.rememberAgents ?? true, backgroundByDefault: true }),
		backends: [backend],
		cwd: root,
		configCwd: root,
		getSessionId: () => sessionId,
		runStore: store,
		managerOverrides: { idFactory: () => `${options.idPrefix ?? "run"}-${++nextId}` },
		...(options.teams
			? {
					createTeamStore: (id: string): TeamStore => {
						let roster: ReturnType<TeamStore["readRoster"]>;
						const teamStore: TeamStore = {
							teamDir: join(root, id),
							readRoster: () => roster,
							writeRoster: (value) => {
								roster = structuredClone(value);
							},
						};
						teamStores.set(id, teamStore);
						return teamStore;
					},
				}
			: {}),
	});
	apps.push(app);
	return { app, backend, writes, store, teamStores, root, setSession: (id: string) => (sessionId = id) };
}

async function settle(app: PiSubagentsApp, backend: FakeBackend, id: string): Promise<void> {
	await vi.waitFor(() => expect(app.manager.get(id)?.status).toBe("running"));
	backend.complete(id, "done");
	await app.manager.waitForAll();
}

it("freezes the constructor scope for hosts that spawn without sessionStart", async () => {
	const { app, backend, writes, setSession } = fixture();
	setSession("session-b");
	await app.registry.load();
	const run = await app.manager.spawn({ type: "explore", prompt: "work", run_in_background: true });
	expect(run.owner).toEqual({ kind: "conversation", sessionId: "session-a" });
	await settle(app, backend, run.id);
	expect(writes.every((write) => write.sessionId === "session-a")).toBe(true);
});

it("captures startup scope before loading rather than following a mutable getter", async () => {
	const gate = Promise.withResolvers<LoadedAgentFile[]>();
	const { app, backend, writes, teamStores, setSession } = fixture({ loader: () => gate.promise, teams: true });
	const start = app.sessionStart();
	setSession("session-b");
	gate.resolve([]);
	await start;
	expect([...teamStores.keys()]).toEqual(["session-a"]);
	const run = await app.manager.spawn({ type: "explore", prompt: "work", run_in_background: true });
	expect(run.owner).toEqual({ kind: "conversation", sessionId: "session-a" });
	expect(run.parentSession?.sessionId).toBe("session-a");
	await settle(app, backend, run.id);
	expect(writes.every((write) => write.sessionId === "session-a")).toBe(true);
});

it("keeps model admission and explicit owner overrides in the frozen writer scope", async () => {
	const { app, backend, writes, setSession } = fixture();
	await app.sessionStart("session-a");
	const gate = Promise.withResolvers<void>();
	backend.admissionGate = gate.promise;
	const pending = app.manager.spawn({
		type: "explore",
		prompt: "work",
		owner: { kind: "conversation", sessionId: "override-owner" },
		run_in_background: true,
	});
	await vi.waitFor(() => expect(backend.admissions).toHaveLength(1));
	setSession("session-b");
	gate.resolve();
	const run = await pending;
	expect(run.owner).toEqual({ kind: "conversation", sessionId: "override-owner" });
	expect(run.parentSession?.sessionId).toBe("override-owner");
	await settle(app, backend, run.id);
	expect(writes.every((write) => write.sessionId === "session-a")).toBe(true);
	expect(writes.some((write) => write.managedRows.some((identity) => identity.id === run.id))).toBe(true);
});

it("does not turn preserved startup receipts into manager-emitted identities", async () => {
	const { app, backend, writes } = fixture();
	await app.sessionStart("session-a");
	app.manager.setPreservedRegistryEntries([receipt("unresolved-startup")]);
	const owner = { kind: "extension" as const, id: "task-runner", ref: "T1" };
	const run = await app.manager.spawn({ type: "explore", prompt: "work", owner, run_in_background: true });
	await settle(app, backend, run.id);
	expect(writes.some((write) => write.managedRows.some((identity) => identity.id === run.id))).toBe(true);
	expect(writes.flatMap((write) => write.managedRows).some((identity) => identity.id === "unresolved-startup")).toBe(
		false,
	);
	expect(
		writes.flatMap((write) => write.entries).some((entry) => "id" in entry && entry.id === "unresolved-startup"),
	).toBe(false);
});

it("ignores cache updates from an older manager generation", async () => {
	const { app, backend, writes } = fixture();
	await app.registry.load();
	const oldGeneration = app.manager.beginSession("session-a");
	app.manager.beginSession("session-b");
	app.manager.setPreservedRegistryEntries([receipt("old-cache")], oldGeneration);
	const run = await app.manager.spawn({ type: "explore", prompt: "work", run_in_background: true });
	await settle(app, backend, run.id);
	expect(writes.every((write) => write.sessionId === "session-b")).toBe(true);
	expect(writes.flatMap((write) => write.entries).some((entry) => "id" in entry && entry.id === "old-cache")).toBe(
		false,
	);
});

it("keeps the newer definition generation when session loads overlap", async () => {
	const gate = Promise.withResolvers<LoadedAgentFile[]>();
	const started = Promise.withResolvers<void>();
	let calls = 0;
	const file = (description: string): LoadedAgentFile => ({
		sourcePath: "/temporary/custom.md",
		frontmatter: { name: "custom", description },
		body: "instructions",
	});
	const { app, teamStores, writes } = fixture({
		teams: true,
		loader: () => {
			if (++calls > 1) return Promise.resolve([file("newer")]);
			started.resolve();
			return gate.promise;
		},
	});
	const oldStart = app.sessionStart("session-a");
	await started.promise;
	const newStart = app.sessionStart("session-b");
	gate.resolve([file("older")]);
	await Promise.all([oldStart, newStart]);
	expect(app.registry.get("custom")?.description).toBe("newer");
	expect([...teamStores.keys()]).toEqual(["session-b"]);
	expect(writes.every((write) => write.sessionId === "session-b")).toBe(true);
});

it("does not poison the next startup when the previous queued load fails", async () => {
	const gate = Promise.withResolvers<LoadedAgentFile[]>();
	const started = Promise.withResolvers<void>();
	let calls = 0;
	const { app, teamStores } = fixture({
		teams: true,
		loader: () => {
			if (++calls > 1) return Promise.resolve([]);
			started.resolve();
			return gate.promise;
		},
	});
	const oldStart = app.sessionStart("session-a").catch((error: unknown) => error);
	await started.promise;
	const newStart = app.sessionStart("session-b");
	gate.reject(new Error("old load failed"));
	expect(await oldStart).toBeInstanceOf(Error);
	await newStart;
	expect([...teamStores.keys()]).toEqual(["session-b"]);
});

it("does not clear an admission fence when replacement startup is rejected", async () => {
	const { app, backend } = fixture();
	await app.sessionStart("session-a");
	const first = await app.manager.spawn({ type: "explore", prompt: "work", run_in_background: true });
	await vi.waitFor(() => expect(app.manager.get(first.id)?.status).toBe("running"));
	app.manager.blockAdmissions("required persistence fence");
	expect(() => app.manager.beginSession("session-b")).toThrow(/cleanup is unconfirmed/);
	const attempt = await app.manager
		.spawn({ type: "explore", prompt: "must not start", run_in_background: true })
		.catch((error: unknown) => error);
	if (typeof attempt === "object" && attempt !== null && "id" in attempt && typeof attempt.id === "string") {
		await vi.waitFor(() => expect(app.manager.get(attempt.id as string)?.status).toBe("running"));
		backend.complete(attempt.id, "unexpected admission");
	}
	await settle(app, backend, first.id);
	expect(attempt).toBeInstanceOf(Error);
	expect(String(attempt)).toContain("required persistence fence");
});

it("does not replay an old archive's cache or writer after a newer startup", async () => {
	const { app, backend, writes } = fixture({ rows: [receipt("old-receipt")] });
	const started = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<boolean>();
	vi.spyOn(app.manager, "attemptStaleDisposal").mockImplementation(() => {
		started.resolve();
		return gate.promise;
	});
	const oldStart = app.sessionStart("session-a");
	await started.promise;
	await app.sessionStart("session-b");
	gate.resolve(false);
	await oldStart;
	const run = await app.manager.spawn({ type: "explore", prompt: "work", run_in_background: true });
	await settle(app, backend, run.id);
	expect(writes.every((write) => write.sessionId === "session-b")).toBe(true);
	expect(writes.flatMap((write) => write.entries).some((entry) => "id" in entry && entry.id === "old-receipt")).toBe(
		false,
	);
});

it("does not initialize a team or persist recovery after shutdown interrupts loading", async () => {
	const gate = Promise.withResolvers<LoadedAgentFile[]>();
	const { app, teamStores, writes } = fixture({ loader: () => gate.promise, teams: true });
	const start = app.sessionStart("session-a");
	await app.sessionShutdown();
	const writesAfterShutdown = writes.length;
	gate.resolve([]);
	await start;
	expect(teamStores.size).toBe(0);
	expect(writes).toHaveLength(writesAfterShutdown);
});

it("keeps retained team mailbox callbacks bound to their own session", async () => {
	const { app } = fixture({ teams: true });
	await app.sessionStart("session-a");
	const oldTeam = app.teams;
	const oldMailbox = app.mailbox;
	if (!oldTeam || !oldMailbox) throw new Error("missing old session team");
	const oldDiscard = vi.spyOn(oldMailbox, "discardPending").mockResolvedValue();
	await app.sessionStart("session-b");
	const newMailbox = app.mailbox;
	if (!newMailbox) throw new Error("missing new session mailbox");
	const newDiscard = vi.spyOn(newMailbox, "discardPending").mockResolvedValue();
	await oldTeam.discardPending("worker", "release");
	expect(oldDiscard).toHaveBeenCalledWith("worker", "release");
	expect(newDiscard).not.toHaveBeenCalled();
});

it("stamps native emitted rows with the frozen physical writer, not the owner override", async () => {
	const { app, backend, writes } = fixture();
	await app.sessionStart("session-a");
	const run = await app.manager.spawn({
		type: "explore",
		prompt: "work",
		owner: { kind: "conversation", sessionId: "other-owner" },
		run_in_background: true,
	});
	await settle(app, backend, run.id);
	const emitted = writes.flatMap((write) => write.entries).filter((entry) => "id" in entry && entry.id === run.id);
	expect(emitted.length).toBeGreaterThan(0);
	expect(emitted.every((entry) => "nativeWriterId" in entry && entry.nativeWriterId === "session-a")).toBe(true);
});

it.each([false, true])("refuses a fresh run ID colliding with a readonly receipt (opaque=%s)", async (opaque) => {
	const { app, backend } = fixture();
	await app.sessionStart("session-a");
	app.manager.setPreservedRegistryEntries([
		opaque ? { kind: "incompatible", raw: { id: "run-1", version: 2 }, reason: "fixture" } : receipt("run-1"),
	]);
	const attempt = app.manager.spawn({ type: "explore", prompt: "must not launch", run_in_background: true });
	const outcome = await attempt.catch((error: unknown) => error);
	if (typeof outcome === "object" && outcome !== null && "id" in outcome && typeof outcome.id === "string") {
		await settle(app, backend, outcome.id);
	}
	expect(outcome).toBeInstanceOf(Error);
	expect(String(outcome)).toContain("read-only");
	expect(backend.launches).toHaveLength(0);
});

it("rejects IDs cached as foreign before any native publication or launch", async () => {
	const { app, backend } = fixture();
	await app.sessionStart("session-a");
	app.manager.setForeignRegistryEntries([receipt("run-1", "session-b")]);

	await expect(
		app.manager.spawn({ type: "explore", prompt: "must not launch", run_in_background: true }),
	).rejects.toThrow(/run-1/);
	expect(backend.launches).toHaveLength(0);
});

it("rejects IDs present in persisted registry or history before native launch", async () => {
	const persisted = receipt("run-1", "session-b");
	const { app, backend, store } = fixture({ rows: [persisted] });
	await app.registry.load();
	await expect(
		app.manager.spawn({ type: "explore", prompt: "must not launch", run_in_background: true }),
	).rejects.toThrow(/run-1/);
	expect(backend.launches).toHaveLength(0);

	const historyFixture = fixture();
	await historyFixture.app.registry.load();
	const { handle: _handle, ...historyFields } = receipt("run-1", "session-b");
	const history: CompletedRunHistoryEntry = { ...historyFields, status: "completed", completedAt: 2 };
	vi.spyOn(historyFixture.store, "readHistory").mockReturnValue([history]);
	await expect(
		historyFixture.app.manager.spawn({ type: "explore", prompt: "must not launch", run_in_background: true }),
	).rejects.toThrow(/run-1/);
	expect(historyFixture.backend.launches).toHaveLength(0);
	void store;
});

it("cleans up a new child after its first native registry publication conflicts", async () => {
	const { app, backend, store, writes } = fixture();
	let registryRows: PersistedRegistryEntry[] = [];
	let historyRows: CompletedRunHistoryEntry[] = [];
	vi.spyOn(store, "readRegistry").mockImplementation(() => structuredClone(registryRows));
	vi.spyOn(store, "readHistory").mockImplementation(() => structuredClone(historyRows));
	await app.sessionStart("session-a");
	writes.length = 0;

	const launchGate = Promise.withResolvers<void>();
	backend.launchGate = launchGate.promise;
	backend.enforceTerminateStatus = { state: "stopped", childExited: true };
	const run = await app.manager.spawn({ type: "explore", prompt: "launch before conflict", run_in_background: true });
	await vi.waitFor(() => expect(backend.launches).toHaveLength(1));
	const foreign = receipt(run.id, "session-b");
	registryRows = [foreign];
	const { handle: _handle, ...historyFields } = foreign;
	historyRows = [{ ...historyFields, status: "completed", completedAt: 3 }];
	vi.spyOn(store, "writeOwnedRegistry").mockImplementation((sessionId, entries, managedRows = []) => {
		if (entries.some((entry) => "id" in entry && entry.id === run.id))
			throw new Error(`late foreign identity conflict for ${run.id}`);
		writes.push(structuredClone({ sessionId, entries, managedRows }));
	});
	vi.mocked(store.recordCompleted).mockClear();
	launchGate.resolve();

	await vi.waitFor(() => expect(backend.enforced).toEqual(["fake-handle-1"]));
	await app.manager.whenSettled(run.id);
	expect(app.manager.get(run.id)?.status).toBe("stopped");
	expect(backend.launches).toHaveLength(1);
	expect(registryRows).toEqual([foreign]);
	expect(historyRows).toEqual([{ ...historyFields, status: "completed", completedAt: 3 }]);
	expect(store.recordCompleted).not.toHaveBeenCalled();
	expect(writes.flatMap((write) => write.entries).some((entry) => "id" in entry && entry.id === run.id)).toBe(false);
	expect(writes.flatMap((write) => write.managedRows).some((entry) => entry.id === run.id)).toBe(false);
});

it("retains and fences ownership when cleanup after first-publication conflict is unverified", async () => {
	const { app, backend, store } = fixture();
	await app.sessionStart("session-a");
	const launchGate = Promise.withResolvers<void>();
	backend.launchGate = launchGate.promise;
	backend.enforceTerminateError = new Error("owned child termination was not verified");
	vi.spyOn(store, "writeOwnedRegistry").mockImplementation((_sessionId, entries) => {
		if (entries.some((entry) => "id" in entry && entry.id === "run-1")) throw new Error("late publication conflict");
	});
	vi.spyOn(app.manager, "dispose").mockResolvedValue();

	const run = await app.manager.spawn({ type: "explore", prompt: "retain handle", run_in_background: true });
	await vi.waitFor(() => expect(backend.launches).toHaveLength(1));
	launchGate.resolve();
	await vi.waitFor(() => expect(backend.enforced).toEqual(["fake-handle-1"]));
	await vi.waitFor(() => expect(app.manager.get(run.id)?.recoveryError).toMatch(/publication|cleanup|verified/i));

	const retained = app.manager.get(run.id);
	expect(retained).toMatchObject({
		status: "starting",
		handle: { kind: "process" },
		recoveryError: expect.any(String),
	});
	await expect(app.manager.spawn({ type: "explore", prompt: "fenced", run_in_background: true })).rejects.toThrow(
		/blocked|fence/i,
	);
});

it("does not treat a terminal enforcement status without childExited as verified cleanup", async () => {
	const { app, backend, store } = fixture();
	await app.sessionStart("session-a");
	const launchGate = Promise.withResolvers<void>();
	backend.launchGate = launchGate.promise;
	backend.enforceTerminateStatus = { state: "stopped" };
	vi.spyOn(store, "writeOwnedRegistry").mockImplementation((_sessionId, entries) => {
		if (entries.some((entry) => "id" in entry && entry.id === "run-1")) throw new Error("late publication conflict");
	});
	vi.spyOn(app.manager, "dispose").mockResolvedValue();

	const run = await app.manager.spawn({ type: "explore", prompt: "unverified exit", run_in_background: true });
	await vi.waitFor(() => expect(backend.launches).toHaveLength(1));
	launchGate.resolve();
	await vi.waitFor(() => expect(backend.enforced).toEqual(["fake-handle-1"]));
	await vi.waitFor(() => expect(app.manager.get(run.id)?.recoveryError).toMatch(/unverified|verify exit/i));

	expect(app.manager.get(run.id)).toMatchObject({
		status: "starting",
		handle: { kind: "process" },
		recoveryError: expect.any(String),
	});
	await expect(
		app.manager.spawn({ type: "explore", prompt: "must remain blocked", run_in_background: true }),
	).rejects.toThrow(/blocked|fence/i);
});

it("keeps named availability and handle ownership protected after rejected publication cleanup fails", async () => {
	const { app, backend, store } = fixture({ teams: true });
	await app.sessionStart("session-a");
	const launchGate = Promise.withResolvers<void>();
	backend.launchGate = launchGate.promise;
	backend.enforceTerminateError = new Error("owned child termination was not verified");
	vi.spyOn(store, "writeOwnedRegistry").mockImplementation((_sessionId, entries) => {
		if (entries.some((entry) => "id" in entry && entry.id === "run-1")) throw new Error("late publication conflict");
	});
	vi.spyOn(app.manager, "dispose").mockResolvedValue();

	const run = await app.manager.spawn({
		type: "explore",
		name: "retained-owner",
		prompt: "retain named child",
		run_in_background: true,
	});
	await vi.waitFor(() => expect(backend.launches).toHaveLength(1));
	launchGate.resolve();
	await vi.waitFor(() => expect(backend.enforced).toEqual(["fake-handle-1"]));
	await vi.waitFor(() => expect(app.manager.get(run.id)?.recoveryError).toMatch(/publication|cleanup|verified/i));

	expect(app.manager.get(run.id)).toMatchObject({
		status: "starting",
		handle: { kind: "process" },
		recoveryError: expect.any(String),
	});
	expect(app.manager.teammateStatus("retained-owner")).toMatchObject({
		state: "busy",
		availability: "unavailable",
		currentRunId: run.id,
		contextAvailable: false,
		recoveryError: expect.any(String),
	});
	await expect(app.manager.release(run.id)).rejects.toThrow(/active/i);
	await expect(
		app.manager.spawn({ type: "explore", prompt: "blocked globally", run_in_background: true }),
	).rejects.toThrow(/blocked|fence/i);
	expect(backend.disposedHandles).toEqual([]);
});

it("retains the original shared receipt when a mailbox publication is rejected", async () => {
	const { app, backend, store, writes } = fixture({ teams: true });
	let assignmentListener: ((assignment: { runId: string }) => void) | undefined;
	const admitAssignment = vi.fn(async () => {});
	Object.assign(backend, {
		subscribeAssignments: (_handle: unknown, listener: typeof assignmentListener) => {
			assignmentListener = listener;
			return () => {};
		},
		admitAssignment,
	});
	await app.sessionStart("session-a");
	const source = await app.manager.spawn({
		type: "explore",
		name: "mailbox",
		prompt: "first",
		run_in_background: true,
	});
	await vi.waitFor(() => expect(app.manager.get(source.id)?.status).toBe("running"));
	const sourceHandle = app.manager.get(source.id)?.handle;
	if (!sourceHandle) throw new Error("Missing source handle");
	const serialize = backend.serializeHandle.bind(backend);
	vi.spyOn(backend, "serializeHandle").mockImplementation((handle) =>
		serialize(handle.handle === "mailbox-conflict" ? sourceHandle : handle),
	);
	await settle(app, backend, source.id);
	vi.spyOn(app.manager, "dispose").mockResolvedValue();
	const history = vi.mocked(store.recordCompleted);
	history.mockClear();
	writes.length = 0;
	vi.spyOn(store, "writeOwnedRegistry").mockImplementation((sessionId, entries, managedRows = []) => {
		if (entries.some((entry) => "id" in entry && entry.id === "mailbox-conflict"))
			throw new Error("mailbox publication conflict");
		writes.push(structuredClone({ sessionId, entries, managedRows }));
	});
	assignmentListener?.({ runId: "mailbox-conflict" });
	await vi.waitFor(() => expect(app.manager.get("mailbox-conflict")?.recoveryError).toMatch(/publication/i));
	const internals = app.manager as unknown as {
		runs: Map<string, { record: { handle?: unknown }; backend?: unknown }>;
	};
	expect(internals.runs.get(source.id)?.record.handle).toEqual(sourceHandle);
	expect(internals.runs.get(source.id)?.backend).toBe(backend);
	expect(app.manager.get("mailbox-conflict")).toMatchObject({ status: "queued", handle: { kind: "process" } });
	expect(admitAssignment).not.toHaveBeenCalled();
	expect(backend.enforced).toEqual([]);
	expect(history).not.toHaveBeenCalled();
	expect(writes).toEqual([]);
	await expect(app.manager.spawn({ type: "explore", prompt: "blocked", run_in_background: true })).rejects.toThrow(
		/blocked/i,
	);
});

it("does not skip owned cleanup when availability persistence fails during rejection fencing", async () => {
	const { app, backend, store } = fixture({ teams: true });
	await app.sessionStart("session-a");
	const gate = Promise.withResolvers<void>();
	backend.launchGate = gate.promise;
	backend.enforceTerminateStatus = { state: "stopped", childExited: true };
	vi.spyOn(store, "writeOwnedRegistry").mockImplementation((_sessionId, entries) => {
		if (entries.some((entry) => "id" in entry && entry.id === "run-1")) throw new Error("publication rejected");
	});
	const run = await app.manager.spawn({
		type: "explore",
		name: "availability-error",
		prompt: "work",
		run_in_background: true,
	});
	await vi.waitFor(() => expect(backend.launches).toHaveLength(1));
	if (!app.teams) throw new Error("Missing team service");
	vi.spyOn(app.teams, "setAvailability").mockImplementationOnce(() => {
		throw new Error("availability persistence failed");
	});
	gate.resolve();
	await vi.waitFor(() => expect(backend.enforced).toEqual(["fake-handle-1"]));
	await app.manager.whenSettled(run.id);
	expect(app.manager.get(run.id)?.status).toBe("stopped");
});

it("recovers only matching physical writers, without adopting extension or markerless rows", async () => {
	const foreignWriter = { ...receipt("foreign-writer"), nativeWriterId: "session-b" };
	const legacy = receipt("legacy");
	delete legacy.nativeWriterId;
	const extension = { ...receipt("extension"), owner: { kind: "extension" as const, id: "foreign" } };
	const ownOverride = { ...receipt("physical-a", "session-b"), nativeWriterId: "session-a" };
	const { app, store, writes } = fixture({ rows: [foreignWriter, legacy, extension, ownOverride] });
	const dispose = vi.spyOn(app.manager, "attemptStaleDisposal").mockResolvedValue(true);
	await app.sessionStart("session-a");
	expect(dispose.mock.calls.map(([entry]) => entry.id)).toEqual(["physical-a"]);
	expect(store.recordCompleted).toHaveBeenCalledOnce();
	expect(store.recordCompleted).toHaveBeenCalledWith(expect.objectContaining({ id: "physical-a", status: "stopped" }));
	expect(writes.flatMap((write) => write.managedRows)).toEqual([{ id: ownOverride.id, owner: ownOverride.owner }]);
});

it.each([false, true])(
	"keeps unverified native startup rows readonly and out of history (missingHandle=%s)",
	async (missingHandle) => {
		const unresolved = receipt("unverified");
		if (missingHandle) {
			delete unresolved.handle;
			unresolved.status = "completed";
			unresolved.completedAt = 2;
		}
		const { app, store, writes } = fixture({ rows: [unresolved] });
		vi.spyOn(app.manager, "attemptStaleDisposal").mockResolvedValue(false);
		await app.sessionStart("session-a");
		expect(store.recordCompleted).not.toHaveBeenCalled();
		expect(writes.flatMap((write) => write.entries)).toEqual([]);
		expect(writes.flatMap((write) => write.managedRows)).toEqual([]);
	},
);

it("uses a verified startup-kept receipt only as a one-shot grant", async () => {
	const kept = receipt("already-disposed");
	delete kept.handle;
	kept.status = "completed";
	kept.completedAt = 2;
	kept.cleanupProof = { kind: "verified-process-disposal", runId: kept.id, verifiedAt: 2 };
	const { app, backend, writes } = fixture({ rows: [kept], rememberAgents: false });
	const dispose = vi.spyOn(app.manager, "attemptStaleDisposal");
	await app.sessionStart("session-a");
	expect(dispose).not.toHaveBeenCalled();
	expect(writes[0]?.managedRows).toEqual([{ id: kept.id, owner: kept.owner }]);
	expect(writes[0]?.entries).toEqual([kept]);
	const nextWrites = writes.length;
	const run = await app.manager.spawn({ type: "explore", prompt: "work", run_in_background: true });
	await settle(app, backend, run.id);
	expect(
		writes
			.slice(nextWrites)
			.flatMap((write) => write.managedRows)
			.some((identity) => identity.id === kept.id),
	).toBe(false);
	expect(
		writes
			.slice(nextWrites)
			.flatMap((write) => write.entries)
			.some((entry) => "id" in entry && entry.id === kept.id),
	).toBe(false);
});

it("does not dispose native receipts whose ID also occurs in an opaque row", async () => {
	const own = receipt("ambiguous");
	const { app, store, writes } = fixture({
		rows: [own, { kind: "incompatible", raw: { id: own.id, version: 2 }, reason: "fixture" }],
	});
	const dispose = vi.spyOn(app.manager, "attemptStaleDisposal").mockResolvedValue(true);
	await app.sessionStart("session-a");
	expect(dispose).not.toHaveBeenCalled();
	expect(store.recordCompleted).not.toHaveBeenCalled();
	expect(writes.flatMap((write) => write.managedRows)).toEqual([]);
});

it("keeps cross-owner runs from two native managers in the real shared store", async () => {
	const first = fixture({ realStore: true, idPrefix: "first" });
	const second = fixture({ realStore: true, projectRoot: first.root, idPrefix: "second" });
	await first.app.sessionStart("session-a");
	await second.app.sessionStart("session-b");
	const override = await first.app.manager.spawn({
		type: "explore",
		prompt: "first work",
		owner: { kind: "conversation", sessionId: "session-b" },
		run_in_background: true,
	});
	const normal = await second.app.manager.spawn({ type: "explore", prompt: "second work", run_in_background: true });
	await vi.waitFor(() => {
		expect(first.app.manager.get(override.id)?.status).toBe("running");
		expect(second.app.manager.get(normal.id)?.status).toBe("running");
	});
	expect(first.store.readRegistry()).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				id: override.id,
				nativeWriterId: "session-a",
				owner: { kind: "conversation", sessionId: "session-b" },
			}),
			expect.objectContaining({ id: normal.id, nativeWriterId: "session-b" }),
		]),
	);
	await settle(first.app, first.backend, override.id);
	expect(first.store.readRegistry()).toEqual([expect.objectContaining({ id: normal.id, nativeWriterId: "session-b" })]);
	await settle(second.app, second.backend, normal.id);
	expect(first.store.readRegistry()).toEqual([]);
});

function seedNative(store: SubagentRunStore, writerId: string, row: AgentRegistryEntry): void {
	if (!store.writeOwnedRegistry) throw new Error("missing native store");
	store.writeOwnedRegistry(writerId, [row], [{ id: row.id, owner: row.owner }]);
}

it("keeps failed startup cleanup byte-for-value through later real-store flushes", async () => {
	const { app, backend, store, root } = fixture({ realStore: true });
	const unknown = receipt("unresolved-old");
	seedNative(store, "session-a", unknown);
	const before = readFileSync(registryFilePath(root), "utf8");
	vi.spyOn(app.manager, "attemptStaleDisposal").mockResolvedValue(false);
	await app.sessionStart("session-a");
	expect(readFileSync(registryFilePath(root), "utf8")).toBe(before);
	expect(store.readHistory()).toEqual([]);
	const run = await app.manager.spawn({ type: "explore", prompt: "new work", run_in_background: true });
	await settle(app, backend, run.id);
	expect(store.readRegistry()).toEqual([unknown]);
});

it("merges a delayed verified startup grant with the latest foreign physical writer", async () => {
	const { app, store } = fixture({ realStore: true });
	const own = receipt("old-own");
	const foreign = { ...receipt("foreign", "session-a"), nativeWriterId: "session-b" };
	seedNative(store, "session-a", own);
	seedNative(store, "session-b", foreign);
	const started = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<boolean>();
	const dispose = vi.spyOn(app.manager, "attemptStaleDisposal").mockImplementation(() => {
		started.resolve();
		return gate.promise;
	});
	const startup = app.sessionStart("session-a");
	await started.promise;
	const latest = { ...foreign, turns: 7, result: "new foreign progress" };
	seedNative(store, "session-b", latest);
	gate.resolve(true);
	await startup;
	expect(dispose.mock.calls.map(([entry]) => entry.id)).toEqual([own.id]);
	expect(store.readRegistry()).toEqual([latest]);
	expect(store.readHistory()).toEqual([
		expect.objectContaining({ id: own.id, nativeWriterId: "session-a", status: "stopped" }),
	]);
});
