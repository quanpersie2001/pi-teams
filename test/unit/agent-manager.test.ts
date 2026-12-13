// AgentManager unit tests: event-driven process execution, global foreground/
// background capacity, FIFO queues, stop/abortAll, lifecycle events, ownership
// defaults and result-consumption semantics. All runs use the deterministic
// process FakeBackend — no external model calls.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentManager } from "../../extension-src/pi-teams/app/agent-manager.js";
import { AgentRegistry, type LoadedAgentFile } from "../../extension-src/pi-teams/app/agent-registry.js";
import { archiveRegistryRuns } from "../../extension-src/pi-teams/app/registry-archive.js";
import type {
	CompletedRunHistoryEntry,
	PersistedRegistryEntry,
	SubagentRunStore,
} from "../../extension-src/pi-teams/app/run-registry.js";
import { TaskBoardService } from "../../extension-src/pi-teams/app/task-board-service.js";
import { TaskExecutionService } from "../../extension-src/pi-teams/app/task-execution-service.js";
import { TeamService, type TeamStore } from "../../extension-src/pi-teams/app/team-service.js";
import { WorktreeService } from "../../extension-src/pi-teams/app/worktree-service.js";
import { AgentLaunchCleanupPendingError, type BackendStatus } from "../../extension-src/pi-teams/domain/backend.js";
import type { SubagentsSettings } from "../../extension-src/pi-teams/domain/config.js";
import { sanitizeSettings } from "../../extension-src/pi-teams/domain/config.js";
import type { AgentLifecycleEvent } from "../../extension-src/pi-teams/domain/integration-protocol.js";
import { FakeBackend } from "../helpers/fake-backend.js";

interface ManagerFixture {
	manager: AgentManager;
	backend: FakeBackend;
	registry: AgentRegistry;
	store: MemoryRunStore;
	events: AgentLifecycleEvent[];
}

class MemoryRunStore implements SubagentRunStore {
	registry: PersistedRegistryEntry[] = [];
	history: CompletedRunHistoryEntry[] = [];

	readRegistry(): PersistedRegistryEntry[] {
		return [...this.registry];
	}
	writeRegistry(entries: readonly PersistedRegistryEntry[]): void {
		this.registry = [...entries];
	}
	readHistory(): CompletedRunHistoryEntry[] {
		return [...this.history];
	}
	recordCompleted(entry: CompletedRunHistoryEntry): void {
		const index = this.history.findIndex((existing) => existing.id === entry.id);
		if (index < 0) this.history.push(entry);
		else this.history[index] = entry;
	}
}

function settings(overrides: Partial<SubagentsSettings> = {}): SubagentsSettings {
	return sanitizeSettings({ maxConcurrent: 4, backgroundByDefault: true, ...overrides });
}

function makeManager(
	options: {
		settingsOverrides?: Partial<SubagentsSettings>;
		files?: LoadedAgentFile[];
		getSessionId?: () => string;
		now?: () => number;
		store?: MemoryRunStore;
		withoutStore?: boolean;
		idFactory?: () => string;
		teardownGraceMs?: number;
		worktreeService?: WorktreeService;
	} = {},
): ManagerFixture {
	const store = options.store ?? new MemoryRunStore();
	const backend = new FakeBackend();
	let nextId = 0;
	const registry = new AgentRegistry({
		sources: [],
		loader: async () => options.files ?? [],
		settings: settings(options.settingsOverrides),
	});
	const manager = new AgentManager({
		registry,
		settings: settings(options.settingsOverrides),
		backends: [backend],
		cwd: "/tmp/project",
		configCwd: "/tmp/project",
		getSessionId: options.getSessionId ?? (() => "session-main"),
		...(options.withoutStore !== true ? { registryStore: store } : {}),
		idFactory:
			options.idFactory ??
			(() => {
				nextId += 1;
				return `run-${nextId}`;
			}),
		...(options.now !== undefined ? { now: options.now } : {}),
		...(options.teardownGraceMs !== undefined ? { teardownGraceMs: options.teardownGraceMs } : {}),
		...(options.worktreeService !== undefined ? { worktreeService: options.worktreeService } : {}),
	});
	const events: AgentLifecycleEvent[] = [];
	manager.subscribe((event) => events.push(event));
	return { manager, backend, registry, store, events };
}

async function load(fixture: ManagerFixture): Promise<void> {
	await fixture.registry.load();
}

async function spawnBg(manager: AgentManager, prompt = "work"): Promise<{ id: string }> {
	const record = await manager.spawn({ type: "general-purpose", prompt, run_in_background: true });
	return { id: record.id };
}

async function settle(_manager?: AgentManager, _ms?: number): Promise<void> {
	for (let turn = 0; turn < 12; turn++) await Promise.resolve();
}

describe("captured private cleanup inventory", () => {
	it.each([undefined, ""])("rejects absent SDK binding %s instead of adopting the fallback sentinel", (sdk) => {
		const fx = makeManager();
		const manager = new AgentManager({
			registry: fx.registry,
			settings: settings(),
			backends: [fx.backend],
			cwd: "/tmp/project",
			configCwd: "/tmp/project",
			...(sdk === undefined ? {} : { getSessionId: () => sdk }),
		});
		const old = manager.capturePrivateCleanupInventory();
		expect.soft(old()).toEqual({ state: "unknown", records: [] });
		manager.beginSession("known-native-sdk");
		expect(old().state).toBe("unknown");
		expect(manager.capturePrivateCleanupInventory()()).toEqual({ state: "complete", records: [] });
	});

	it("fences terminal finalization and anonymous release independently through disposal awaits", async () => {
		const fx = makeManager();
		await load(fx);
		const run = await spawnBg(fx.manager);
		await settle();
		const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		const entered = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		const original = fx.backend.dispose.bind(fx.backend);
		let index = 0;
		vi.spyOn(fx.backend, "dispose").mockImplementation(async (handle) => {
			const current = index++;
			const gate = gates[current];
			const admission = entered[current];
			if (!gate || !admission) throw new Error("Unexpected fixture cleanup");
			admission.resolve();
			await gate.promise;
			await original(handle);
		});
		const read = fx.manager.capturePrivateCleanupInventory();
		fx.backend.complete(run.id, "done");
		await entered[0]?.promise;
		expect(fx.manager.get(run.id)?.status).toBe("completed");
		expect.soft(read().state).toBe("unknown");
		const release = fx.manager.release(run.id);
		await entered[1]?.promise;
		gates[0]?.resolve();
		await fx.manager.whenSettled(run.id);
		await settle();
		expect.soft(read().state).toBe("unknown"); // Finalization finished, explicit release still pending.
		gates[1]?.resolve();
		await release;
		expect(read().state).toBe("complete");
	});

	it("binds empty inventory to the original session generation, even for the same SDK ID", async () => {
		const fx = makeManager();
		const read = fx.manager.capturePrivateCleanupInventory();
		expect(read()).toEqual({ state: "complete", records: [] });
		await fx.manager.shutdownSession();
		expect(read().state).toBe("unknown");
		fx.manager.beginSession("session-main");
		expect(read().state).toBe("unknown");
		expect(fx.manager.capturePrivateCleanupInventory()()).toEqual({ state: "complete", records: [] });
	});

	it.each([undefined, "pending-native"])(
		"observes pending %s allocation before a run exists and drains refusal",
		async (name) => {
			const fx = makeManager();
			await load(fx);
			const read = fx.manager.capturePrivateCleanupInventory();
			const gate = Promise.withResolvers<void>();
			fx.backend.admissionGate = gate.promise;
			fx.backend.admissionError = new Error("fixture admission refused");
			const pending = fx.manager.spawn({
				type: "general-purpose",
				prompt: "wait",
				run_in_background: true,
				...(name ? { name } : {}),
			});
			const rejected = expect(pending).rejects.toThrow("fixture admission refused");
			await settle();
			expect(fx.manager.list()).toHaveLength(0);
			expect(read().state).toBe("unknown");
			gate.resolve();
			await rejected;
			expect(read()).toEqual({ state: "complete", records: [] });
		},
	);

	it("retains detached raw private paths and canonical idle-child projection instead of public snapshots", async () => {
		const fx = makeManager();
		await load(fx);
		const read = fx.manager.capturePrivateCleanupInventory();
		const run = await fx.manager.spawn({
			type: "general-purpose",
			name: "idle-native",
			prompt: "work",
			run_in_background: true,
		});
		expect(read().state).toBe("unknown");
		await settle();
		fx.backend.complete(run.id, "full result", "/tmp/native-private/session.jsonl", {
			resultFile: "/tmp/native-private/result.md",
		});
		await fx.manager.whenSettled(run.id);
		await settle();
		const snapshot = read();
		expect(snapshot.state).toBe("complete");
		expect(snapshot.records).toMatchObject([
			{
				id: run.id,
				nativeWriterId: "session-main",
				scope: { sessionId: "session-main" },
				sessionFile: "/tmp/native-private/session.jsonl",
				resultFile: "/tmp/native-private/result.md",
				handle: { runDir: `/tmp/child-${run.id}` },
			},
		]);
		const first = snapshot.records[0] as { sessionFile: string; raw: { sessionFile: string } };
		expect(first.raw.sessionFile).toBe("/tmp/native-private/session.jsonl");
		first.sessionFile = "/mutated";
		first.raw.sessionFile = "/mutated";
		expect(read().records[0]).toMatchObject({
			sessionFile: "/tmp/native-private/session.jsonl",
			raw: { sessionFile: "/tmp/native-private/session.jsonl" },
		});
		vi.spyOn(fx.backend, "serializeHandle").mockReturnValue(undefined);
		expect(read().state).toBe("unknown");
	});

	it("observes a resume intent while it awaits source finalization before allocation", async () => {
		const fx = makeManager();
		await load(fx);
		const run = await spawnBg(fx.manager);
		await settle();
		fx.backend.complete(run.id, "done");
		await fx.manager.whenSettled(run.id);
		await fx.manager.release(run.id);
		const gate = Promise.withResolvers<void>();
		const internals = fx.manager as unknown as { runs: Map<string, { finalizePromise?: Promise<void> }> };
		const internal = internals.runs.get(run.id);
		if (!internal) throw new Error("Missing fixture source");
		internal.finalizePromise = gate.promise;
		const read = fx.manager.capturePrivateCleanupInventory();
		expect(read().state).toBe("complete");
		const pending = fx.manager.resume(run.id, "resume");
		const rejected = expect(pending).rejects.toThrow(/no persisted session/);
		expect(read().state).toBe("unknown");
		gate.resolve();
		await rejected;
		expect(read().state).toBe("complete");
	});

	it("rechecks the captured scope after synchronous handle projection", async () => {
		const fx = makeManager();
		await load(fx);
		const run = await fx.manager.spawn({
			type: "general-purpose",
			name: "projection-native",
			prompt: "work",
			run_in_background: true,
		});
		await settle();
		fx.backend.complete(run.id, "done");
		await fx.manager.whenSettled(run.id);
		await settle();
		const original = fx.backend.serializeHandle.bind(fx.backend);
		const projection = vi.spyOn(fx.backend, "serializeHandle").mockImplementation((handle) => {
			fx.manager.blockAdmissions("scope changed during projection");
			return original(handle);
		});
		const result = fx.manager.capturePrivateCleanupInventory()();
		expect(projection).toHaveBeenCalled();
		expect(result).toEqual({ state: "unknown", records: [] });
	});

	it("fails closed before iterating an oversized record source", () => {
		const fx = makeManager();
		const internals = fx.manager as unknown as { runs: Map<string, unknown> };
		for (let index = 0; index < 4097; index++) internals.runs.set(`oversized-${index}`, null);
		expect(fx.manager.capturePrivateCleanupInventory()()).toEqual({ state: "unknown", records: [] });
	});
});

describe("post-success teammate shutdown diagnostics", () => {
	const roots: string[] = [];
	afterEach(() => {
		vi.restoreAllMocks();
		for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
	});
	async function ready() {
		const fx = makeManager();
		await load(fx);
		const teamDir = mkdtempSync(join(tmpdir(), "shutdown-observer-"));
		roots.push(teamDir);
		let saved: string | undefined;
		const team = new TeamService({
			sessionId: "session-main",
			store: {
				teamDir,
				readRoster: () => (saved === undefined ? undefined : JSON.parse(saved)),
				writeRoster: (roster) => {
					saved = JSON.stringify(roster);
				},
			},
		});
		team.sessionStart();
		fx.manager.setTeamService(team);
		const run = await fx.manager.spawn({
			type: "general-purpose",
			name: "observed",
			prompt: "work",
			run_in_background: true,
		});
		await settle();
		fx.backend.complete(run.id, "done");
		await fx.manager.whenSettled(run.id);
		await settle();
		return { ...fx, membershipId: fx.manager.teammateMembershipId("observed") };
	}

	it("deduplicates requests and notifies original listeners/member only after locks and operation settle", async () => {
		const fx = await ready();
		const read = fx.manager.capturePrivateCleanupInventory();
		const seen: unknown[] = [];
		const remove = fx.manager.registerTeammateShutdownObserver((observation) => {
			expect(read().state).toBe("complete");
			expect(fx.manager.teammateMembershipId("observed")).toBeUndefined();
			seen.push(observation);
		});
		const first = fx.manager.shutdownTeammate("observed");
		const second = fx.manager.shutdownTeammate("observed");
		expect(second).toBe(first);
		remove();
		const newer = vi.fn();
		fx.manager.registerTeammateShutdownObserver(newer);
		expect(await first).toBe(true);
		await settle();
		expect(seen).toEqual([{ name: "observed", membershipId: fx.membershipId }]);
		expect(newer).not.toHaveBeenCalled();
	});

	it("does not turn throwing or rejecting diagnostics into a failed original shutdown", async () => {
		const fx = await ready();
		fx.manager.registerTeammateShutdownObserver(() => {
			throw new Error("diagnostic failed");
		});
		fx.manager.registerTeammateShutdownObserver(() => Promise.reject(new Error("async diagnostic failed")));
		expect(await fx.manager.shutdownTeammate("observed")).toBe(true);
		await settle();
		expect(fx.manager.teammateMembershipId("observed")).toBeUndefined();
	});

	it("does not emit success for unknown membership or failed cleanup", async () => {
		const fx = await ready();
		const observer = vi.fn();
		fx.manager.registerTeammateShutdownObserver(observer);
		expect(await fx.manager.shutdownTeammate("missing")).toBe(false);
		fx.backend.disposeError = new Error("fixture disposal refused");
		await expect(fx.manager.shutdownTeammate("observed")).rejects.toThrow();
		await settle();
		expect(observer).not.toHaveBeenCalled();
	});
});

describe("AgentManager concurrency", () => {
	it("rejects a reused live ID without replacing its run or child when no store is configured", async () => {
		const fixture = makeManager({ withoutStore: true, idFactory: () => "reused-id" });
		await load(fixture);
		const first = await fixture.manager.spawn({ type: "general-purpose", prompt: "first", run_in_background: true });
		await vi.waitFor(() => expect(fixture.manager.get(first.id)?.status).toBe("running"));
		const internals = fixture.manager as unknown as {
			runs: Map<string, { record: { handle?: { handle: string } } }>;
		};
		const original = internals.runs.get(first.id);
		const originalHandle = original?.record.handle;

		await expect(
			fixture.manager.spawn({ type: "general-purpose", prompt: "must not replace", run_in_background: true }),
		).rejects.toThrow(/ID|run|allocat/i);

		expect(internals.runs.get(first.id)).toBe(original);
		expect(internals.runs.get(first.id)?.record.handle).toBe(originalHandle);
		expect(fixture.manager.get(first.id)?.status).toBe("running");
		expect(fixture.backend.launches).toHaveLength(1);
		expect(fixture.backend.disposedHandles).toEqual([]);
	});

	it("fences failed-launch ownership, named admission and capacity while retaining the registry receipt", async () => {
		const fixture = makeManager({ settingsOverrides: { maxConcurrent: 1 } });
		await load(fixture);
		const launch = fixture.backend.launch.bind(fixture.backend);
		vi.spyOn(fixture.backend, "launch").mockImplementation(async (input) => {
			const handle = await launch(input);
			throw new AgentLaunchCleanupPendingError([new Error("exit unverified")], "launch cleanup unverified", handle);
		});
		const run = await fixture.manager.spawn({
			type: "general-purpose",
			name: "uncertain",
			prompt: "work",
			run_in_background: true,
		});
		await settle();
		expect(fixture.manager.get(run.id)).toMatchObject({
			status: "starting",
			handle: { kind: "process" },
			recoveryError: "launch cleanup unverified",
		});
		expect(fixture.manager.teammateStatus("uncertain")).toMatchObject({ state: "busy", availability: "unavailable" });
		expect(fixture.store.registry).toMatchObject([
			{ id: run.id, handle: { childId: "child-run-1" }, recoveryError: "launch cleanup unverified" },
		]);
		expect(fixture.store.history).toEqual([]);
		await expect(
			fixture.manager.spawn({ type: "general-purpose", name: "uncertain", prompt: "reuse", run_in_background: true }),
		).rejects.toThrow();
		const next = await spawnBg(fixture.manager);
		await settle();
		expect(fixture.manager.get(next.id)?.status).toBe("queued");
		expect(fixture.backend.launches).toHaveLength(1);
	});

	it("settles a launch failure normally when cleanup was verified", async () => {
		const fixture = makeManager({ settingsOverrides: { maxConcurrent: 1 } });
		await load(fixture);
		vi.spyOn(fixture.backend, "launch").mockRejectedValueOnce(new Error("startup failed after verified cleanup"));
		const run = await fixture.manager.spawn({
			type: "general-purpose",
			name: "retry",
			prompt: "work",
			run_in_background: true,
		});
		await fixture.manager.whenSettled(run.id);
		expect(fixture.manager.get(run.id)?.status).toBe("error");
		expect(fixture.store.registry).toEqual([]);
		const retry = await fixture.manager.spawn({
			type: "general-purpose",
			name: "retry",
			prompt: "retry",
			run_in_background: true,
		});
		await settle();
		expect(fixture.manager.get(retry.id)?.status).toBe("running");
	});

	it("enforces maxConcurrent on background runs and drains FIFO on settle", async () => {
		const fixture = makeManager({ settingsOverrides: { maxConcurrent: 2 } });
		await load(fixture);

		const ids = [
			await spawnBg(fixture.manager),
			await spawnBg(fixture.manager),
			await spawnBg(fixture.manager),
			await spawnBg(fixture.manager),
		] as const;
		await settle(fixture.manager, 20);

		// First two launched immediately, rest queued in order.
		expect(fixture.backend.launches.map((launch) => launch.runId)).toEqual(["run-1", "run-2"]);
		expect(fixture.manager.get(ids[2].id)?.status).toBe("queued");
		expect(fixture.manager.get(ids[3].id)?.status).toBe("queued");

		// Settle the first run → run-3 starts; settle the second → run-4.
		fixture.backend.complete("run-1", "first done");
		await settle(fixture.manager);
		expect(fixture.backend.launches.map((launch) => launch.runId)).toEqual(["run-1", "run-2", "run-3"]);
		fixture.backend.complete("run-2", "second done");
		await settle(fixture.manager);
		expect(fixture.backend.launches.length).toBe(4);
		expect(fixture.manager.get(ids[3].id)?.status).toBe("running");
	});

	it("foreground and background runs share the configured capacity", async () => {
		const fixture = makeManager({ settingsOverrides: { maxConcurrent: 1 } });
		await load(fixture);

		const first = await spawnBg(fixture.manager);
		const second = await spawnBg(fixture.manager);
		const foreground = fixture.manager.spawnAndWait({
			type: "general-purpose",
			prompt: "foreground work",
			description: "foreground",
		});
		await settle(fixture.manager, 20);
		expect(fixture.backend.launches.map((launch) => launch.runId)).toEqual([first.id]);
		expect(fixture.manager.get(second.id)?.status).toBe("queued");

		fixture.backend.complete(first.id, "first done");
		await settle(fixture.manager, 20);
		expect(fixture.backend.launches.map((launch) => launch.runId)).toEqual([first.id, second.id]);
		expect(fixture.manager.get("run-3")?.status).toBe("queued");
		fixture.backend.complete(second.id, "second done");
		await settle(fixture.manager, 20);
		expect(fixture.backend.launches.map((launch) => launch.runId)).toEqual([first.id, second.id, "run-3"]);

		fixture.backend.complete("run-3", "inline result");
		const settled = await foreground;
		expect(settled.status).toBe("completed");
		expect(settled.result).toBe("inline result");
		expect(settled.isBackground).toBe(false);
	});

	it("waitForAll resolves only after queued runs drain and finish", async () => {
		const fixture = makeManager({ settingsOverrides: { maxConcurrent: 1 } });
		await load(fixture);

		const first = await spawnBg(fixture.manager);
		const second = await spawnBg(fixture.manager);
		const waitPromise = fixture.manager.waitForAll();
		await settle(fixture.manager);
		expect(fixture.backend.launches.map((launch) => launch.runId)).toEqual([first.id]);
		fixture.backend.complete(first.id, "one");
		await settle(fixture.manager);
		expect(fixture.backend.launches.map((launch) => launch.runId)).toEqual([first.id, second.id]);
		fixture.backend.complete(second.id, "two");
		await waitPromise;
		expect(fixture.manager.hasRunning()).toBe(false);
	});
});

describe("AgentManager stop and abortAll", () => {
	it("backend stop acknowledgement does not settle the run before child settlement", async () => {
		const fixture = makeManager();
		await load(fixture);

		const record = await spawnBg(fixture.manager);
		await settle(fixture.manager, 20);
		expect(await fixture.manager.stop(record.id)).toBe(true);
		expect(fixture.manager.get(record.id)?.status).toBe("running");
		expect(fixture.backend.stops).toHaveLength(1);

		fixture.backend.settleStopped(record.id);
		await fixture.manager.whenSettled(record.id);
		expect(fixture.manager.get(record.id)?.status).toBe("stopped");
		expect(fixture.events.some((event) => event.event === "stopped")).toBe(true);
		expect(await fixture.manager.stop(record.id)).toBe(false);
	});

	it("stop removes a queued run without consuming or releasing a pool slot", async () => {
		const fixture = makeManager({ settingsOverrides: { maxConcurrent: 1 } });
		await load(fixture);

		const active = await spawnBg(fixture.manager);
		const queued = await spawnBg(fixture.manager);
		await settle(fixture.manager, 20);
		expect(fixture.manager.get(queued.id)?.status).toBe("queued");

		expect(await fixture.manager.stop(queued.id)).toBe(true);
		expect(fixture.manager.get(queued.id)?.status).toBe("stopped");
		expect(fixture.backend.stops).toHaveLength(0);
		expect(fixture.backend.launches).toHaveLength(1);

		fixture.backend.complete(active.id, "release exactly one slot");
		await settle(fixture.manager, 20);
		expect(fixture.backend.launches).toHaveLength(1);
	});

	it("stop during launch waits for the handle, sends one abort and awaits child settlement", async () => {
		const fixture = makeManager();
		await load(fixture);
		const { promise: launchGate, resolve: releaseLaunch } = Promise.withResolvers<void>();
		fixture.backend.launchGate = launchGate;

		const record = await spawnBg(fixture.manager);
		await settle(fixture.manager, 10);
		expect(fixture.manager.get(record.id)?.status).toBe("starting");
		expect(await fixture.manager.stop(record.id)).toBe(true);
		expect(fixture.backend.stops).toHaveLength(0);

		releaseLaunch();
		await settle(fixture.manager, 20);
		expect(fixture.backend.stops).toHaveLength(1);
		expect(fixture.manager.get(record.id)?.status).toBe("running");
		fixture.backend.settleStopped(record.id);
		await fixture.manager.whenSettled(record.id);
		expect(fixture.manager.get(record.id)?.status).toBe("stopped");
	});

	it("abortAll requests every active stop but only settles on backend events", async () => {
		const fixture = makeManager({ settingsOverrides: { maxConcurrent: 2 } });
		await load(fixture);

		for (let i = 0; i < 4; i++) await spawnBg(fixture.manager);
		await settle(fixture.manager, 20);
		expect(fixture.manager.abortAll()).toBe(4);
		expect(fixture.backend.stops).toHaveLength(2);
		for (const record of fixture.manager.list()) {
			if (record.status === "running") fixture.backend.settleStopped(record.id);
		}
		await Promise.all(fixture.manager.list().map((record) => fixture.manager.whenSettled(record.id)));
		expect(fixture.manager.list().every((record) => record.status === "stopped")).toBe(true);
	});
});

describe("AgentManager steer and stop commands", () => {
	it("queues a steer before launch, delivers it after start, and permits settlement after steering", async () => {
		const fixture = makeManager({ settingsOverrides: { maxConcurrent: 1 } });
		await load(fixture);

		const blocker = await spawnBg(fixture.manager);
		const parked = await spawnBg(fixture.manager);
		await settle(fixture.manager);
		expect(await fixture.manager.steer(parked.id, "queue me")).toBe(true);
		fixture.backend.complete(blocker.id, "blocker done");
		await settle(fixture.manager, 30);
		expect(fixture.backend.steers.some((entry) => entry.message === "queue me")).toBe(true);

		expect(await fixture.manager.steer(parked.id, "pivot now")).toBe(true);
		expect(fixture.backend.steers.some((entry) => entry.message === "pivot now")).toBe(true);
		fixture.backend.complete(parked.id, "settled after steer");
		await fixture.manager.whenSettled(parked.id);
		expect(fixture.manager.get(parked.id)?.status).toBe("completed");
		expect(fixture.manager.get(parked.id)?.result).toBe("settled after steer");
		expect(await fixture.manager.steer("nope", "hi")).toBe(false);
	});

	it("propagates a rejected backend steer command", async () => {
		const fixture = makeManager();
		await load(fixture);
		const record = await spawnBg(fixture.manager);
		await settle(fixture.manager, 20);
		fixture.backend.steerError = new Error("child rejected steer");
		await expect(fixture.manager.steer(record.id, "pivot")).rejects.toThrow("child rejected steer");
		fixture.backend.complete(record.id, "done");
		await fixture.manager.whenSettled(record.id);
	});
	it("propagates a rejected backend stop command without settling locally", async () => {
		const fixture = makeManager();
		await load(fixture);
		const record = await spawnBg(fixture.manager);
		await settle(fixture.manager);
		fixture.backend.stopError = new Error("child rejected abort");
		await expect(fixture.manager.stop(record.id)).rejects.toThrow("child rejected abort");
		expect(fixture.manager.get(record.id)?.status).toBe("running");
		fixture.backend.complete(record.id, "still running after rejected abort");
		await fixture.manager.whenSettled(record.id);
	});
});

describe("AgentManager state machine integration", () => {
	it("walks queued → starting → running → completed with result and events", async () => {
		const fixture = makeManager();
		await load(fixture);

		const record = await fixture.manager.spawn({ type: "explore", prompt: "find code", run_in_background: true });
		await settle(fixture.manager, 20);

		const running = fixture.manager.get(record.id);
		expect(running?.status).toBe("running");

		fixture.backend.complete(record.id, "found it", "/tmp/sessions/run.jsonl");
		await fixture.manager.whenSettled(record.id);

		const done = fixture.manager.get(record.id);
		expect(done?.status).toBe("completed");
		expect(done?.result).toBe("found it");
		expect(done?.sessionFile).toBe("/tmp/sessions/run.jsonl");
		expect(done?.completedAt).toBeDefined();
		expect(done?.handle).toBeUndefined();
		expect(fixture.backend.disposedHandles).toHaveLength(1);
		expect(fixture.store.registry).toEqual([]);
		expect(fixture.store.history).toMatchObject([
			{ id: record.id, status: "completed", result: "found it", sessionFile: "/tmp/sessions/run.jsonl" },
		]);
		expect(fixture.store.history[0]).not.toHaveProperty("handle");

		const names = fixture.events.map((event) => event.event);
		expect(names).toContain("started");
		expect(names.filter((name) => name === "completed").length).toBe(1);
		const completed = fixture.events.find((event) => event.event === "completed");
		expect(completed?.agentId).toBe(record.id);
		expect(completed?.result).toBe("found it");
		expect(completed?.protocolVersion).toBe(3);
		expect(completed?.owner).toEqual({ kind: "conversation", sessionId: "session-main" });
	});

	it("maps backend failure to error status + failed event", async () => {
		const fixture = makeManager();
		await load(fixture);

		const record = await spawnBg(fixture.manager);
		await settle(fixture.manager, 20);
		fixture.backend.fail(record.id, "provider exploded");
		await fixture.manager.whenSettled(record.id);

		expect(fixture.manager.get(record.id)?.status).toBe("error");
		expect(fixture.manager.get(record.id)?.error).toBe("provider exploded");
		expect(fixture.events.some((event) => event.event === "failed")).toBe(true);
	});
});

describe("AgentManager backgroundByDefault and ownership", () => {
	it("spawns detached when neither the call nor the file pins the flag", async () => {
		const fixture = makeManager({ settingsOverrides: { backgroundByDefault: true } });
		await load(fixture);

		const record = await fixture.manager.spawn({ type: "general-purpose", prompt: "work" });
		expect(record.isBackground).toBe(true);
	});

	it("a definition pinning run_in_background false wins over the setting", async () => {
		const fixture = makeManager({
			settingsOverrides: { backgroundByDefault: true },
			files: [
				{
					sourcePath: "/fake/foreground-agent.md",
					frontmatter: { name: "foreground-agent", description: "pinned foreground", run_in_background: false },
					body: "specialist body",
					filenameStem: "foreground-agent",
				},
			],
		});
		await load(fixture);

		const record = await fixture.manager.spawn({ type: "foreground-agent", prompt: "work" });
		expect(record.isBackground).toBe(false);
	});
});

describe("AgentManager resume", () => {
	it("refuses active runs and cold-resumes from the persisted session after child cleanup", async () => {
		const fixture = makeManager();
		await load(fixture);

		const active = await spawnBg(fixture.manager);
		await settle(fixture.manager, 20);
		await expect(fixture.manager.resume(active.id, "continue")).rejects.toThrow(/still running/);

		fixture.backend.complete(active.id, "done", "/tmp/sessions/run.jsonl");
		await fixture.manager.whenSettled(active.id);
		expect(fixture.manager.get(active.id)?.handle).toBeUndefined();
		expect(fixture.backend.disposedHandles).toHaveLength(1);

		const resumed = await fixture.manager.resume(active.id, "continue");
		await settle(fixture.manager);
		expect(resumed.id).not.toBe(active.id);
		expect(fixture.backend.resumes[0]?.sessionFile).toBe("/tmp/sessions/run.jsonl");
	});

	it("cold-resumes a completed run as a NEW run from its original JSONL", async () => {
		const fixture = makeManager();
		await load(fixture);

		const original = await fixture.manager.spawn({
			type: "general-purpose",
			name: "scout",
			color: "#abcdef",
			prompt: "work",
			run_in_background: true,
		});
		expect(original.teammateColor).toBe("#abcdef");
		await settle(fixture.manager, 20);
		fixture.backend.complete(original.id, "original outcome", "/tmp/sessions/orig.jsonl");
		await fixture.manager.whenSettled(original.id);
		await fixture.manager.release(original.id);

		const resumed = await fixture.manager.resume(original.id, "keep going");
		expect(resumed.id).not.toBe(original.id);
		expect(resumed.teammateName).toBe("scout");
		expect(resumed.teammateColor).toBe("#abcdef");
		await settle(fixture.manager, 30);

		expect(fixture.manager.get(resumed.id)?.status).toBe("running");
		fixture.backend.complete(resumed.id, "continued outcome");
		await fixture.manager.whenSettled(resumed.id);
		expect(fixture.manager.get(original.id)).toMatchObject({ status: "completed", result: "original outcome" });
		expect(fixture.manager.get(resumed.id)).toMatchObject({ status: "completed", result: "continued outcome" });
	});
});

describe("AgentManager terminal cleanup failures", () => {
	it("retains the handle and registry recovery receipt when child disposal fails", async () => {
		const fixture = makeManager();
		await load(fixture);
		const record = await spawnBg(fixture.manager);
		await settle(fixture.manager);
		const handle = fixture.manager.get(record.id)?.handle;
		fixture.backend.disposeError = new Error("verified pane close failed");

		fixture.backend.complete(record.id, "done", "/tmp/sessions/failed-close.jsonl");
		await fixture.manager.whenSettled(record.id);

		expect(fixture.backend.disposeAttempts).toHaveLength(1);
		expect(fixture.backend.disposedHandles).toHaveLength(0);
		expect(fixture.manager.get(record.id)?.handle).toEqual(handle);
		expect(fixture.manager.get(record.id)?.recoveryError).toMatch(/verified pane close failed/);
		expect(fixture.store.registry).toMatchObject([
			{
				id: record.id,
				status: "completed",
				handle: { childId: "child-run-1" },
				recoveryError: expect.stringMatching(/verified pane close failed/),
			},
		]);
		expect(fixture.store.history[0]).not.toHaveProperty("handle");
		expect(fixture.store.history[0]?.sessionFile).toBe("/tmp/sessions/failed-close.jsonl");
		await expect(fixture.manager.resume(record.id, "continue")).rejects.toThrow(/cleanup is unconfirmed/);
	});
});

describe("AgentManager pane attachment capability", () => {
	it("reports attachment from live viewer availability, not execution launcher kind", async () => {
		const headless = makeManager();
		await load(headless);
		const headlessRun = await spawnBg(headless.manager);
		await settle(headless.manager);
		expect(headless.manager.canAttachPane(headlessRun.id)).toBe(false);
		expect(await headless.manager.attachPane(headlessRun.id)).toBe(false);

		const native = makeManager();
		native.backend.launcherKind = "headless";
		native.backend.setViewer(true);
		await load(native);
		const capabilityEvents: string[] = [];
		native.manager.subscribePresentation((agentId) => capabilityEvents.push(agentId));
		const nativeRun = await spawnBg(native.manager);
		await settle(native.manager);
		expect(native.manager.canAttachPane(nativeRun.id)).toBe(true);
		expect(await native.manager.attachPane(nativeRun.id)).toBe(true);
		native.backend.complete(nativeRun.id, "finished");
		await native.manager.whenSettled(nativeRun.id);
		expect(native.manager.canAttachPane(nativeRun.id)).toBe(false);
		expect(capabilityEvents).toContain(nativeRun.id);
	});
});

describe("progress persistence", () => {
	it("flushes a named progress update once and skips an unchanged connection update", async () => {
		const fixture = makeManager();
		await load(fixture);
		const run = await fixture.manager.spawn({
			type: "general-purpose",
			name: "progress",
			prompt: "work",
			run_in_background: true,
		});
		await settle();
		const writes = vi.spyOn(fixture.store, "writeRegistry");
		fixture.backend.setStatus(run.id, { state: "running", turns: 2, toolUses: 3 });
		await settle();
		expect(writes).toHaveBeenCalledTimes(1);
		writes.mockClear();
		fixture.backend.setStatus(run.id, { state: "running" });
		await settle();
		expect(writes).not.toHaveBeenCalled();

		fixture.backend.setStatus(run.id, { state: "disconnected", turns: 2, toolUses: 3 });
		await settle();
		expect(writes).toHaveBeenCalledTimes(1);
		writes.mockClear();
		fixture.backend.setStatus(run.id, { state: "running" });
		await settle();
		expect(writes).toHaveBeenCalledTimes(1);
		fixture.backend.complete(run.id, "done");
		await fixture.manager.whenSettled(run.id);
		writes.mockRestore();
	});
});

describe("get_subagent_result full-result channel", () => {
	let tempDir: string | undefined;

	afterEach(() => {
		if (tempDir) rmSync(tempDir, { recursive: true, force: true });
		tempDir = undefined;
	});

	it("re-reads the full result file on every call; consume only suppresses the notification", async () => {
		const fixture = makeManager();
		await load(fixture);
		tempDir = mkdtempSync(join(tmpdir(), "teams-result-"));
		const resultFile = join(tempDir, "result.md");
		const fullAnswer = "the full answer ".repeat(1_000);
		writeFileSync(resultFile, fullAnswer);

		const record = await spawnBg(fixture.manager);
		await settle(fixture.manager, 20);
		fixture.backend.complete(record.id, "the full answer ".repeat(1_000).slice(0, 8_000), undefined, {
			resultFile,
			resultTruncated: true,
			resultOriginalLength: fullAnswer.length,
		});
		await fixture.manager.whenSettled(record.id);

		const first = await fixture.manager.getResult(record.id);
		expect(first).toContain(fullAnswer.trim());
		expect(first).toContain(`full result: ${resultFile}`);
		const second = await fixture.manager.getResult(record.id);
		expect(second).toContain(fullAnswer.trim());
		expect(fixture.manager.get(record.id)?.resultConsumed).toBe(true);
	});

	it("returns stopped partial output from the artifact and preserves its history metadata", async () => {
		const fixture = makeManager();
		await load(fixture);
		tempDir = mkdtempSync(join(tmpdir(), "teams-result-"));
		const resultFile = join(tempDir, "partial.md");
		writeFileSync(resultFile, "partial work before stop");

		const record = await spawnBg(fixture.manager);
		await settle(fixture.manager, 20);
		fixture.backend.setStatus(record.id, { state: "stopped", resultFile });
		await fixture.manager.whenSettled(record.id);

		expect(fixture.manager.get(record.id)).toMatchObject({ status: "stopped", resultFile });
		expect(await fixture.manager.getResult(record.id)).toContain("partial work before stop");
		expect(fixture.store.history).toMatchObject([{ id: record.id, status: "stopped", resultFile }]);
		expect(fixture.manager.getHistoricalRun(record.id)).toMatchObject({ status: "stopped", resultFile });
	});

	it("preserves stopped artifact metadata while reconciling a persisted terminal status", async () => {
		const fixture = makeManager();
		await load(fixture);
		tempDir = mkdtempSync(join(tmpdir(), "teams-result-"));
		const resultFile = join(tempDir, "persisted-partial.md");
		writeFileSync(resultFile, "persisted partial output");

		const record = await spawnBg(fixture.manager);
		await settle(fixture.manager, 20);
		const internals = fixture.manager as unknown as {
			runs: Map<string, { record: { status: string } }>;
			reconcileBackendStatus(internal: { record: { status: string } }, status: BackendStatus): Promise<void>;
		};
		const internal = internals.runs.get(record.id);
		if (!internal) throw new Error("Manager run was not allocated");
		// Simulate a terminal status restored before the backend's persisted outcome is reconciled.
		internal.record.status = "stopped";
		await internals.reconcileBackendStatus(internal, { state: "stopped", resultFile });

		expect(fixture.manager.get(record.id)).toMatchObject({ status: "stopped", resultFile });
		expect(await fixture.manager.getResult(record.id)).toContain("persisted partial output");
		expect(fixture.manager.getHistoricalRun(record.id)).toMatchObject({ status: "stopped", resultFile });
		await fixture.manager.shutdownSession();
	});

	it("falls back to the inline copy with an honest note when the result file is unreadable", async () => {
		const fixture = makeManager();
		await load(fixture);
		tempDir = mkdtempSync(join(tmpdir(), "teams-result-"));

		const record = await spawnBg(fixture.manager);
		await settle(fixture.manager, 20);
		const inline = "the inline answer";
		fixture.backend.complete(record.id, inline, undefined, { resultFile: join(tempDir, "missing.md") });
		await fixture.manager.whenSettled(record.id);

		const text = await fixture.manager.getResult(record.id);
		expect(text).toContain(inline);
		expect(text).toMatch(/unreadable/);
	});

	it("labels the inline copy as truncated with the full-result pointer when no file was re-read", async () => {
		const fixture = makeManager();
		await load(fixture);
		tempDir = mkdtempSync(join(tmpdir(), "teams-result-"));
		const resultFile = join(tempDir, "result.md");
		writeFileSync(resultFile, "");

		const record = await spawnBg(fixture.manager);
		await settle(fixture.manager, 20);
		const inline = "x".repeat(8_193); // 8192 chars + truncation ellipsis
		fixture.backend.complete(record.id, inline, undefined, {
			resultFile,
			resultTruncated: true,
			resultOriginalLength: 20_000,
		});
		await fixture.manager.whenSettled(record.id);

		const text = await fixture.manager.getResult(record.id);
		// Empty file → not "showingFull" → inline copy + truncation note path.
		expect(text).toMatch(new RegExp(`Result truncated at 8192/20000 chars — full: ${escapeRegExp(resultFile)}`));
	});

	it("wait: true blocks until settlement; aborting keeps the result unconsumed", async () => {
		const fixture = makeManager();
		await load(fixture);

		const record = await spawnBg(fixture.manager);
		await settle(fixture.manager, 20);
		expect(fixture.manager.get(record.id)?.status).toBe("running");

		const controller = new AbortController();
		const abortedWait = fixture.manager.getResult(record.id, { wait: true, signal: controller.signal });
		controller.abort();
		const abortedText = await abortedWait;
		expect(abortedText).toMatch(/still running/);
		expect(fixture.manager.get(record.id)?.resultConsumed).toBeFalsy();

		const waitedResult = fixture.manager.getResult(record.id, { wait: true });
		fixture.backend.complete(record.id, "late answer");
		const waited = await waitedResult;
		expect(waited).toContain("late answer");
		expect(fixture.manager.get(record.id)?.resultConsumed).toBe(true);
	});

	it("reports unknown agents with a clear message", async () => {
		const fixture = makeManager();
		await load(fixture);
		expect(await fixture.manager.getResult("ghost")).toMatch(/Agent not found/);
	});
});

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

describe("session teardown (ADR 0007 §1)", () => {
	it("dispatches all cooperative stops before waiting on enforcement deadlines", async () => {
		const fixture = makeManager({ teardownGraceMs: 1 });
		await load(fixture);
		const a = await spawnBg(fixture.manager, "a");
		const b = await spawnBg(fixture.manager, "b");
		await settle(fixture.manager);
		await fixture.manager.shutdownSession();
		expect(fixture.backend.stops).toHaveLength(2);
		expect(fixture.backend.enforced).toHaveLength(2);
		expect(fixture.manager.get(a.id)).toBeUndefined();
		expect(fixture.manager.get(b.id)).toBeUndefined();
	});

	it("starts enforcement for a running child while an unrelated launch remains held", async () => {
		const fixture = makeManager({ teardownGraceMs: 0 });
		await load(fixture);
		await spawnBg(fixture.manager, "active");
		await settle(fixture.manager);
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		fixture.backend.launchGate = gate;
		const launching = fixture.manager.spawn({ type: "general-purpose", prompt: "held", run_in_background: true });
		await settle();
		const shutdown = fixture.manager.shutdownSession();
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(fixture.backend.enforced).toContain("fake-handle-1");
		release();
		await launching;
		await shutdown;
	});

	it("dispatches every stop before enforcing despite hanging and rejecting acknowledgements", async () => {
		const fixture = makeManager({ teardownGraceMs: 0 });
		await load(fixture);
		const runs = await Promise.all([spawnBg(fixture.manager), spawnBg(fixture.manager), spawnBg(fixture.manager)]);
		await settle(fixture.manager);
		const dispatched = new Set<string>();
		fixture.backend.stop = async (handle) => {
			dispatched.add(handle.handle);
			if (dispatched.size === 1) return new Promise<boolean>(() => {});
			throw new Error("stop rejected");
		};
		await fixture.manager.shutdownSession();
		expect(dispatched.size).toBe(runs.length);
		expect(fixture.backend.enforced).toHaveLength(runs.length);
	});

	it("joins concurrent session shutdown and makes successful repeats cleanup-free", async () => {
		const fixture = makeManager({ teardownGraceMs: 0 });
		await load(fixture);
		const run = await fixture.manager.spawn({
			type: "general-purpose",
			name: "join",
			prompt: "x",
			run_in_background: true,
		});
		await settle(fixture.manager);
		fixture.backend.complete(run.id, "done");
		await fixture.manager.whenSettled(run.id);
		let release!: () => void;
		let entered!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const disposing = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const dispose = fixture.backend.dispose.bind(fixture.backend);
		fixture.backend.dispose = async (handle) => {
			entered();
			await gate;
			await dispose(handle);
		};
		const first = fixture.manager.shutdownSession();
		const second = fixture.manager.shutdownSession();
		await disposing;
		expect(() => fixture.manager.beginSession()).toThrow(/teardown is in progress/);
		expect(fixture.backend.disposeAttempts).toHaveLength(0);
		release();
		await Promise.all([first, second]);
		await fixture.manager.shutdownSession();
		expect(fixture.backend.disposeAttempts).toHaveLength(1);
	});

	it("overlaps idle teammate disposal in batches of at most four", async () => {
		const fixture = makeManager({ teardownGraceMs: 0 });
		await load(fixture);
		let saved: string | undefined;
		const team = new TeamService({
			sessionId: "batch",
			store: {
				teamDir: "/tmp/batch",
				readRoster: () => (saved === undefined ? undefined : JSON.parse(saved)),
				writeRoster: (value) => {
					saved = JSON.stringify(value);
				},
			},
		});
		team.sessionStart();
		fixture.manager.setTeamService(team);
		for (let i = 0; i < 5; i++) {
			const run = await fixture.manager.spawn({
				type: "general-purpose",
				name: `batch-${i}`,
				prompt: "work",
				run_in_background: true,
			});
			await settle(fixture.manager);
			fixture.backend.complete(run.id, "done");
			await fixture.manager.whenSettled(run.id);
		}
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let active = 0;
		let maximum = 0;
		const original = fixture.backend.dispose.bind(fixture.backend);
		fixture.backend.dispose = async (handle) => {
			active++;
			maximum = Math.max(maximum, active);
			await gate;
			try {
				await original(handle);
			} finally {
				active--;
			}
		};
		const shutdown = fixture.manager.shutdownSession();
		await vi.waitFor(() => expect(active).toBe(4));
		expect(maximum).toBe(4);
		release();
		await shutdown;
		expect(fixture.backend.disposedHandles).toHaveLength(5);
	});

	it("cooperatively stops an active child at shutdown without force-kill", async () => {
		const fixture = makeManager({ teardownGraceMs: 5_000 });
		await load(fixture);
		const record = await spawnBg(fixture.manager);
		await settle(fixture.manager);
		expect(fixture.manager.get(record.id)?.status).toBe("running");

		const shutdown = fixture.manager.shutdownSession();
		// The child honors the abort request inside the grace window.
		fixture.backend.settleStopped(record.id);
		await shutdown;

		expect(fixture.backend.stops).toHaveLength(1);
		expect(fixture.backend.enforced).toEqual([]);
		expect(fixture.store.history[0]).toMatchObject({ id: record.id, status: "stopped" });
		expect(fixture.manager.list()).toEqual([]);
	});

	it("fails shutdown on pending cleanup error and retries it on the next call", async () => {
		const fixture = makeManager({ teardownGraceMs: 0 });
		await load(fixture);
		let calls = 0;
		let failNext = false;
		let saved: string | undefined;
		const team = new TeamService({
			sessionId: "pending-retry",
			discardPending: () => {
				calls++;
				if (failNext) {
					failNext = false;
					throw new Error("mailbox offline");
				}
			},
			store: {
				teamDir: "/tmp/pending-retry",
				readRoster: () => (saved === undefined ? undefined : JSON.parse(saved)),
				writeRoster: (value) => {
					saved = JSON.stringify(value);
				},
			},
		});
		team.sessionStart();
		fixture.manager.setTeamService(team);
		const run = await fixture.manager.spawn({
			type: "general-purpose",
			name: "pending",
			prompt: "x",
			run_in_background: true,
		});
		await settle(fixture.manager);
		fixture.backend.complete(run.id, "done");
		await fixture.manager.whenSettled(run.id);
		calls = 0;
		failNext = true;
		await expect(fixture.manager.shutdownSession()).rejects.toThrow(/Session shutdown incomplete/);
		expect(() => fixture.manager.beginSession()).toThrow(/cleanup is unconfirmed/);
		await fixture.manager.shutdownSession();
		expect(calls).toBeGreaterThanOrEqual(2);
		fixture.manager.beginSession();
	});

	it("disposes an idle teammate runtime exactly once at session shutdown", async () => {
		const fixture = makeManager();
		await load(fixture);
		let saved: string | undefined;
		let purges = 0;
		const team = new TeamService({
			sessionId: "session-main",
			discardPending: () => {
				purges += 1;
			},
			store: {
				teamDir: "/tmp/team",
				readRoster: () => (saved === undefined ? undefined : JSON.parse(saved)),
				writeRoster: (roster) => {
					saved = JSON.stringify(roster);
				},
			},
		});
		team.sessionStart();
		fixture.manager.setTeamService(team);
		const run = await fixture.manager.spawn({
			type: "general-purpose",
			name: "shutdown",
			prompt: "work",
			run_in_background: true,
		});
		await settle(fixture.manager);
		fixture.backend.complete(run.id, "done");
		await fixture.manager.whenSettled(run.id);
		purges = 0;
		await fixture.manager.shutdownSession();
		expect(fixture.backend.disposedHandles).toHaveLength(1);
		expect(purges).toBe(1);
		expect(fixture.manager.list()).toEqual([]);
		expect(fixture.manager.teammateStatus("shutdown")?.state).toBe("released");
	});

	it("retains a teammate recovery receipt when shutdown disposal is uncertain", async () => {
		const fixture = makeManager();
		await load(fixture);
		let saved: string | undefined;
		const team = new TeamService({
			sessionId: "session-main",
			store: {
				teamDir: "/tmp/team",
				readRoster: () => (saved === undefined ? undefined : JSON.parse(saved)),
				writeRoster: (roster) => {
					saved = JSON.stringify(roster);
				},
			},
		});
		team.sessionStart();
		fixture.manager.setTeamService(team);
		const run = await fixture.manager.spawn({
			type: "general-purpose",
			name: "uncertain",
			prompt: "work",
			run_in_background: true,
		});
		await settle(fixture.manager);
		fixture.backend.complete(run.id, "done");
		await fixture.manager.whenSettled(run.id);
		fixture.backend.disposeError = new Error("owned child cannot be verified");
		await expect(fixture.manager.shutdownSession()).rejects.toThrow(/Session shutdown incomplete/);
		expect(() => fixture.manager.beginSession()).toThrow(/cleanup is unconfirmed/);
		expect(fixture.manager.teammateStatus("uncertain")).toMatchObject({ state: "idle", availability: "unavailable" });
		expect(fixture.store.registry).toMatchObject([{ id: run.id, handle: { childId: "child-run-1" } }]);
		expect(fixture.manager.get(run.id)?.recoveryError).toMatch(/owned child cannot be verified/);
		fixture.backend.disposeError = undefined;
		await fixture.manager.shutdownSession();
		fixture.manager.beginSession();
		const next = await fixture.manager.spawn({
			type: "general-purpose",
			name: "next-session",
			prompt: "new",
			run_in_background: true,
		});
		await settle(fixture.manager);
		fixture.backend.complete(next.id, "done");
		await fixture.manager.whenSettled(next.id);
		await fixture.manager.shutdownSession();
		expect(fixture.backend.disposedHandles).toHaveLength(2);
	});

	it("force-kills an uncooperative child through the enforcement path after the grace", async () => {
		const fixture = makeManager({ teardownGraceMs: 10 });
		await load(fixture);
		const record = await spawnBg(fixture.manager);
		await settle(fixture.manager);

		await fixture.manager.shutdownSession();

		expect(fixture.backend.stops).toHaveLength(1);
		expect(fixture.backend.enforced).toHaveLength(1);
		expect(fixture.store.history[0]).toMatchObject({ id: record.id, status: "stopped" });
	});

	it("dispatches stop before a permanently gated named admission and retains its fence", async () => {
		vi.useFakeTimers();
		try {
			const fixture = makeManager({ teardownGraceMs: 0 });
			await load(fixture);
			const active = await fixture.manager.spawn({
				type: "general-purpose",
				name: "active",
				prompt: "work",
				run_in_background: true,
			});
			await settle(fixture.manager);
			const admissionGate = Promise.withResolvers<void>();
			fixture.backend.admissionGate = admissionGate.promise;
			const pendingAdmission = fixture.manager.spawn({
				type: "general-purpose",
				name: "pending-admission",
				prompt: "wait",
				run_in_background: true,
			});
			void pendingAdmission.catch(() => undefined);
			await settle();
			const shutdown = fixture.manager.shutdownSession();
			const failed = expect(shutdown).rejects.toThrow(/admission lock/);
			await vi.advanceTimersByTimeAsync(0);
			expect(fixture.backend.stops).toContain("fake-handle-1");
			await vi.advanceTimersByTimeAsync(5_001);
			await failed;
			expect(fixture.manager.get(active.id)).toBeDefined();
			expect(() => fixture.manager.beginSession()).toThrow(/admissions are unresolved/);
			admissionGate.resolve();
			await expect(pendingAdmission).rejects.toThrow(/session changed/);
			await fixture.manager.shutdownSession();
			fixture.manager.beginSession();
		} finally {
			vi.useRealTimers();
		}
	});

	it("times out model admission without allocating a run", async () => {
		vi.useFakeTimers();
		try {
			const fixture = makeManager();
			await load(fixture);
			fixture.backend.admissionGate = new Promise<void>(() => {});
			const admission = fixture.manager.spawn({ type: "general-purpose", prompt: "wait" });
			const failed = expect(admission).rejects.toThrow(/Backend model admission timed out/);
			await vi.advanceTimersByTimeAsync(30_001);
			await failed;
			expect(fixture.manager.list()).toEqual([]);
			expect(fixture.backend.launches).toEqual([]);
		} finally {
			vi.useRealTimers();
		}
	});

	it("bounds a permanently gated worktree startup and fences its late launch", async () => {
		vi.useFakeTimers();
		try {
			const worktreeService = new WorktreeService({
				settings: settings({ worktreeIsolation: true }),
				tmpRoot: "/tmp",
				runGit: async () => {
					throw new Error("unexpected git command");
				},
			});
			const worktreeGate = Promise.withResolvers<{ baseRepo: string; path: string }>();
			const worktreeStarted = Promise.withResolvers<void>();
			vi.spyOn(worktreeService, "createForRun").mockImplementation(async () => {
				worktreeStarted.resolve();
				return worktreeGate.promise;
			});
			const fixture = makeManager({
				teardownGraceMs: 0,
				settingsOverrides: { worktreeIsolation: true },
				worktreeService,
				files: [
					{
						sourcePath: "/fake/isolated.md",
						filenameStem: "isolated",
						body: "",
						frontmatter: { name: "isolated", description: "test", isolation: "worktree" },
					},
				],
			});
			await load(fixture);
			const run = await fixture.manager.spawn({
				type: "isolated",
				name: "late-startup",
				prompt: "work",
				run_in_background: true,
			});
			await worktreeStarted.promise;
			const shutdown = fixture.manager.shutdownSession();
			const failed = expect(shutdown).rejects.toThrow(/Session shutdown incomplete/);
			await vi.advanceTimersByTimeAsync(5_001);
			await failed;
			expect(fixture.manager.get(run.id)).toMatchObject({ status: "starting", recoveryError: expect.any(String) });
			expect(fixture.backend.launches).toEqual([]);
			worktreeGate.resolve({ baseRepo: "/tmp/project", path: "/tmp/held-worktree" });
			await settle();
			expect(fixture.backend.launches).toEqual([]);
			expect(fixture.manager.get(run.id)?.status).toBe("error");
			await fixture.manager.shutdownSession();
			fixture.manager.beginSession();
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("teammate names (ADR 0007 §2)", () => {
	it("records the teammate name and persists it through history", async () => {
		const fixture = makeManager();
		await load(fixture);

		const named = await fixture.manager.spawn({
			type: "general-purpose",
			name: "scout",
			prompt: "work",
			run_in_background: true,
		});
		await settle(fixture.manager);
		expect(fixture.manager.get(named.id)?.teammateName).toBe("scout");

		fixture.backend.complete(named.id, "done");
		await fixture.manager.whenSettled(named.id);
		expect(fixture.store.history.find((entry) => entry.id === named.id)?.teammateName).toBe("scout");
	});

	it("rejects invalid or reserved names and busy teammates; settled names are claimable again", async () => {
		const fixture = makeManager();
		await load(fixture);

		await expect(
			fixture.manager.spawn({ type: "general-purpose", name: "lead", prompt: "x", run_in_background: true }),
		).rejects.toThrow(/reserved/);
		await expect(
			fixture.manager.spawn({ type: "general-purpose", name: "bad name!", prompt: "x", run_in_background: true }),
		).rejects.toThrow(/Invalid teammate name/);

		const active = await fixture.manager.spawn({
			type: "general-purpose",
			name: "scout",
			prompt: "x",
			run_in_background: true,
		});
		await settle(fixture.manager);
		await expect(fixture.manager.releaseTeammate("scout")).rejects.toThrow(/busy/);
		await expect(
			fixture.manager.spawn({ type: "general-purpose", name: "scout", prompt: "y", run_in_background: true }),
		).rejects.toThrow(/already working on run/);

		// Teammates persist across assignments: a settled name gains a new run.
		fixture.backend.complete(active.id, "done");
		await fixture.manager.whenSettled(active.id);
		await expect(
			fixture.manager.spawn({
				type: "explore",
				name: "scout",
				prompt: "next assignment",
				run_in_background: true,
			}),
		).rejects.toThrow(/keeps its specialist role/);
		const next = await fixture.manager.spawn({
			type: "general-purpose",
			name: "scout",
			prompt: "next assignment",
			run_in_background: true,
		});
		expect(fixture.manager.get(next.id)?.teammateName).toBe("scout");
	});
	it("releases the mailbox slot after a known native admission rejection", async () => {
		const fixture = makeManager({ settingsOverrides: { maxConcurrent: 1 } });
		await load(fixture);
		let saved: string | undefined;
		const team = new TeamService({
			sessionId: "session-main",
			store: {
				teamDir: "/tmp/team",
				readRoster: () => (saved === undefined ? undefined : JSON.parse(saved)),
				writeRoster: (roster) => {
					saved = JSON.stringify(roster);
				},
			},
		});
		team.sessionStart();
		fixture.manager.setTeamService(team);
		let assignmentListener: ((assignment: { runId: string }) => void) | undefined;
		Object.assign(fixture.backend, {
			subscribeAssignments: (_handle: unknown, listener: (assignment: { runId: string }) => void) => {
				assignmentListener = listener;
				return () => {};
			},
			admitAssignment: async () => {
				const error = new Error("mailbox rejected");
				Object.assign(error, { name: "ChildProtocolError", code: "busy" });
				throw error;
			},
		});
		const first = await fixture.manager.spawn({
			type: "general-purpose",
			name: "mailbox-reject",
			prompt: "first",
			run_in_background: true,
		});
		await settle(fixture.manager);
		fixture.backend.complete(first.id, "done");
		await fixture.manager.whenSettled(first.id);
		assignmentListener?.({ runId: "mailbox-rejected" });
		await settle(fixture.manager);
		expect(fixture.manager.get("mailbox-rejected")?.status).toBe("error");
		const next = await spawnBg(fixture.manager);
		await settle(fixture.manager);
		expect(fixture.manager.get(next.id)?.status).toBe("running");
	});

	it("keeps mailbox admission active and observable when the connection is uncertain", async () => {
		const fixture = makeManager({ settingsOverrides: { maxConcurrent: 1 } });
		await load(fixture);
		let saved: string | undefined;
		const team = new TeamService({
			sessionId: "session-main",
			store: {
				teamDir: "/tmp/team",
				readRoster: () => (saved === undefined ? undefined : JSON.parse(saved)),
				writeRoster: (roster) => {
					saved = JSON.stringify(roster);
				},
			},
		});
		team.sessionStart();
		fixture.manager.setTeamService(team);
		let assignmentListener: ((assignment: { runId: string }) => void) | undefined;
		let subscriptions = 0;
		const subscribe = fixture.backend.subscribe.bind(fixture.backend);
		Object.assign(fixture.backend, {
			subscribe: (...args: Parameters<typeof fixture.backend.subscribe>) => {
				subscriptions += 1;
				return subscribe(...args);
			},
			subscribeAssignments: (_handle: unknown, listener: (assignment: { runId: string }) => void) => {
				assignmentListener = listener;
				return () => {};
			},
			admitAssignment: async () => {
				const error = new Error("socket disconnected");
				Object.assign(error, { name: "ChildProtocolError", code: "disconnected" });
				throw error;
			},
		});
		const first = await fixture.manager.spawn({
			type: "general-purpose",
			name: "mailbox-disconnected",
			prompt: "first",
			run_in_background: true,
		});
		await settle(fixture.manager);
		fixture.backend.complete(first.id, "done");
		await fixture.manager.whenSettled(first.id);
		assignmentListener?.({ runId: "mailbox-uncertain" });
		await settle(fixture.manager);
		expect(fixture.manager.get("mailbox-uncertain")?.status).toBe("starting");
		expect(subscriptions).toBeGreaterThan(1);
		const next = await spawnBg(fixture.manager);
		expect(fixture.manager.get(next.id)?.status).toBe("queued");
	});

	it("retries a mailbox assignment after a same-child explicit run settles", async () => {
		const fixture = makeManager({ settingsOverrides: { maxConcurrent: 1 } });
		await load(fixture);
		let saved: string | undefined;
		const team = new TeamService({
			sessionId: "session-main",
			store: {
				teamDir: "/tmp/team",
				readRoster: () => (saved === undefined ? undefined : JSON.parse(saved)),
				writeRoster: (roster) => {
					saved = JSON.stringify(roster);
				},
			},
		});
		team.sessionStart();
		fixture.manager.setTeamService(team);
		let assignmentListener: ((assignment: { runId: string }) => void) | undefined;
		Object.assign(fixture.backend, {
			subscribeAssignments: (_handle: unknown, listener: (assignment: { runId: string }) => void) => {
				assignmentListener = listener;
				return () => {};
			},
			admitAssignment: async () => {},
		});
		const first = await fixture.manager.spawn({
			type: "general-purpose",
			name: "mailbox-race",
			prompt: "first",
			run_in_background: true,
		});
		await settle(fixture.manager);
		fixture.backend.complete(first.id, "done");
		await fixture.manager.whenSettled(first.id);
		const gate = Promise.withResolvers<void>();
		fixture.backend.admissionGate = gate.promise;
		const explicitPromise = fixture.manager.spawn({
			type: "general-purpose",
			name: "mailbox-race",
			prompt: "explicit",
			run_in_background: true,
		});
		await settle(fixture.manager);
		assignmentListener?.({ runId: "mailbox-pending" });
		gate.resolve();
		const explicit = await explicitPromise;
		await settle(fixture.manager);
		fixture.backend.complete(explicit.id, "explicit done");
		await fixture.manager.whenSettled(explicit.id);
		await settle(fixture.manager);
		expect(fixture.manager.get("mailbox-pending")?.status).toMatch(/queued|starting|running/);
	});

	it("applies teammate context policy and lifecycle without losing run artifacts", async () => {
		const fixture = makeManager();
		await load(fixture);
		let saved: string | undefined;
		const team = new TeamService({
			sessionId: "session-main",
			store: {
				teamDir: "/tmp/team",
				readRoster: () => (saved === undefined ? undefined : JSON.parse(saved)),
				writeRoster: (roster) => {
					saved = JSON.stringify(roster);
				},
			},
		});
		team.sessionStart();
		fixture.manager.setTeamService(team);
		await expect(
			fixture.manager.spawn({
				type: "general-purpose",
				name: "empty",
				context: "continue",
				prompt: "no context",
				run_in_background: true,
			}),
		).rejects.toThrow(/no idle live context/);
		expect(fixture.backend.launches).toHaveLength(0);
		const first = await fixture.manager.spawn({
			type: "general-purpose",
			name: "lifecycle",
			prompt: "one",
			run_in_background: true,
		});
		await settle(fixture.manager);
		const firstHandle = fixture.manager.get(first.id)?.handle;
		fixture.backend.complete(first.id, "one done", "/tmp/one.jsonl");
		const settledFirst = await fixture.manager.whenSettled(first.id);
		expect(settledFirst?.handle).toBeUndefined();
		expect(fixture.manager.get(first.id)?.handle).toEqual(firstHandle);
		expect(fixture.manager.teammateStatus("lifecycle")).toMatchObject({
			state: "idle",
			contextAvailable: true,
			currentRunId: first.id,
		});
		expect(fixture.manager.get(first.id)?.handle).toEqual(firstHandle);
		expect(fixture.backend.disposeAttempts).toHaveLength(0);
		const continued = await fixture.manager.spawn({
			type: "general-purpose",
			name: "lifecycle",
			prompt: "two",
			run_in_background: true,
		});
		await settle(fixture.manager);
		expect(fixture.backend.launches).toHaveLength(1);
		expect(fixture.manager.get(first.id)?.sessionFile).toBe("/tmp/one.jsonl");
		expect(fixture.manager.get(first.id)?.handle).toBeUndefined();
		fixture.backend.complete(continued.id, "two done", "/tmp/two.jsonl");
		await fixture.manager.whenSettled(continued.id);
		// Legacy /agents release by an older run id still routes to the teammate's current owner.
		await fixture.manager.release(first.id);
		expect(fixture.backend.disposedHandles).toHaveLength(1);
		await fixture.manager.releaseTeammate("lifecycle");
		expect(fixture.manager.teammateStatus("lifecycle")).toMatchObject({
			state: "released",
			contextAvailable: false,
		});
		await expect(
			fixture.manager.spawn({
				type: "general-purpose",
				name: "lifecycle",
				context: "continue",
				prompt: "no",
				run_in_background: true,
			}),
		).rejects.toThrow(/no idle live context/);
		const fresh = await fixture.manager.spawn({
			type: "general-purpose",
			name: "lifecycle",
			prompt: "fresh",
			run_in_background: true,
		});
		await settle(fixture.manager);
		expect(fixture.backend.launches.at(-1)?.runId).toBe(fresh.id);
		fixture.backend.complete(fresh.id, "fresh done");
		await fixture.manager.whenSettled(fresh.id);
		await expect(fixture.manager.releaseTeammate("lifecycle")).resolves.toBe(true);
		expect(fixture.manager.teammateStatus("lifecycle")?.state).toBe("released");
		const revived = await fixture.manager.spawn({
			type: "general-purpose",
			name: "lifecycle",
			prompt: "again",
			run_in_background: true,
		});
		await settle(fixture.manager);
		fixture.backend.complete(revived.id, "again done");
		await fixture.manager.whenSettled(revived.id);
		await fixture.manager.shutdownTeammate("lifecycle");
		expect(fixture.manager.get(first.id)?.sessionFile).toBe("/tmp/one.jsonl");
		expect(fixture.manager.get(continued.id)?.handle).toBeUndefined();
	});

	it("shutdown cancels a busy teammate, verifies disposal, removes membership, and permits a new incarnation", async () => {
		const fixture = makeManager({ teardownGraceMs: 0 });
		await load(fixture);
		let saved: string | undefined;
		const team = new TeamService({
			sessionId: "shutdown-session",
			store: {
				teamDir: "/tmp/shutdown-team",
				readRoster: () => (saved === undefined ? undefined : JSON.parse(saved)),
				writeRoster: (roster) => {
					saved = JSON.stringify(roster);
				},
			},
		});
		team.sessionStart();
		fixture.manager.setTeamService(team);
		const run = await fixture.manager.spawn({
			type: "general-purpose",
			name: "worker",
			prompt: "work",
			run_in_background: true,
		});
		await settle(fixture.manager);
		const oldId = team.current?.members[0]?.membershipId;
		fixture.backend.stopError = new Error("cooperative stop rejected");
		await Promise.all([fixture.manager.shutdownTeammate("worker"), fixture.manager.shutdownTeammate("worker")]);
		expect(fixture.manager.get(run.id)?.status).toBe("stopped");
		expect(fixture.backend.disposedHandles).toHaveLength(1);
		expect(fixture.backend.enforced).toHaveLength(1);
		expect(team.current?.members).toHaveLength(0);
		expect(team.current?.archivedMembers?.[0]?.membershipId).toBe(oldId);
		const fresh = await fixture.manager.spawn({
			type: "general-purpose",
			name: "worker",
			prompt: "new",
			run_in_background: true,
		});
		await settle(fixture.manager);
		expect(team.current?.members[0]?.membershipId).not.toBe(oldId);
		await expect(fixture.manager.release(run.id)).rejects.toThrow(/stale run/);
		expect(fixture.backend.disposedHandles).toHaveLength(1);
		expect(fixture.manager.teammateStatus("worker")).toMatchObject({ state: "busy", currentRunId: fresh.id });
		fixture.backend.complete(run.id, "late old incarnation event");
		expect(fixture.manager.teammateStatus("worker")?.state).toBe("busy");
		expect(team.current?.members[0]?.membershipId).not.toBe(oldId);
		expect(team.current?.members[0]?.lifecycle).toBe("busy");
		fixture.backend.complete(fresh.id, "done");
		await fixture.manager.whenSettled(fresh.id);
	});

	it("bounds teammate shutdown while startup never returns and preserves the membership fence", async () => {
		vi.useFakeTimers();
		try {
			const fixture = makeManager({ teardownGraceMs: 0 });
			await load(fixture);
			let saved: string | undefined;
			const team = new TeamService({
				sessionId: "startup-shutdown",
				store: {
					teamDir: "/tmp/startup-shutdown-team",
					readRoster: () => (saved === undefined ? undefined : JSON.parse(saved)),
					writeRoster: (roster) => {
						saved = JSON.stringify(roster);
					},
				},
			});
			team.sessionStart();
			fixture.manager.setTeamService(team);
			const gate = Promise.withResolvers<void>();
			fixture.backend.launchGate = gate.promise;
			const run = await fixture.manager.spawn({
				type: "general-purpose",
				name: "starting",
				prompt: "work",
				run_in_background: true,
			});
			await settle();
			const shutdown = fixture.manager.shutdownTeammate("starting");
			const failed = expect(shutdown).rejects.toThrow(/startup.*timed out/);
			await vi.advanceTimersByTimeAsync(5_001);
			await failed;
			expect(fixture.manager.get(run.id)?.status).toBe("starting");
			expect(team.current?.members[0]?.operation?.kind).toBe("shutdown");
			await expect(
				fixture.manager.spawn({
					type: "general-purpose",
					name: "starting",
					prompt: "replacement",
				}),
			).rejects.toThrow(/shutting down/);
			gate.resolve();
			await settle();
			fixture.backend.settleStopped(run.id);
			await fixture.manager.whenSettled(run.id);
			await fixture.manager.shutdownTeammate("starting");
			expect(team.current?.members).toHaveLength(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it("does not remove membership when disposal finishes after its shutdown deadline", async () => {
		vi.useFakeTimers();
		try {
			const fixture = makeManager({ teardownGraceMs: 0 });
			await load(fixture);
			let saved: string | undefined;
			const team = new TeamService({
				sessionId: "late-disposal",
				store: {
					teamDir: "/tmp/late-disposal-team",
					readRoster: () => (saved === undefined ? undefined : JSON.parse(saved)),
					writeRoster: (roster) => {
						saved = JSON.stringify(roster);
					},
				},
			});
			team.sessionStart();
			fixture.manager.setTeamService(team);
			const run = await fixture.manager.spawn({
				type: "general-purpose",
				name: "late",
				prompt: "work",
				run_in_background: true,
			});
			await settle();
			fixture.backend.complete(run.id, "done");
			await fixture.manager.whenSettled(run.id);
			const gate = Promise.withResolvers<void>();
			const dispose = fixture.backend.dispose.bind(fixture.backend);
			fixture.backend.dispose = async (handle) => {
				await gate.promise;
				await dispose(handle);
			};
			const shutdown = fixture.manager.shutdownTeammate("late");
			const failed = expect(shutdown).rejects.toThrow(/Resource cleanup.*timed out/);
			await vi.advanceTimersByTimeAsync(5_001);
			await failed;
			gate.resolve();
			await settle();
			expect(team.current?.members).toHaveLength(1);
			await fixture.manager.shutdownTeammate("late");
			expect(team.current?.members).toHaveLength(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it("enforces verified termination when cooperative stop never resolves", async () => {
		const fixture = makeManager({ teardownGraceMs: 0 });
		await load(fixture);
		const run = await fixture.manager.spawn({
			type: "general-purpose",
			name: "hang-stop",
			prompt: "work",
			run_in_background: true,
		});
		await settle(fixture.manager);
		fixture.backend.stop = async () => new Promise<boolean>(() => {});
		await fixture.manager.shutdownTeammate("hang-stop");
		expect(fixture.backend.enforced).toHaveLength(1);
		expect(fixture.manager.get(run.id)?.status).toBe("stopped");
	});

	it("retains a durable shutdown fence after cleanup failure and retries the same incarnation", async () => {
		const fixture = makeManager({ teardownGraceMs: 0 });
		await load(fixture);
		let saved: string | undefined;
		const team = new TeamService({
			sessionId: "retry-shutdown",
			store: {
				teamDir: "/tmp/retry-shutdown",
				readRoster: () => (saved === undefined ? undefined : JSON.parse(saved)),
				writeRoster: (roster) => {
					saved = JSON.stringify(roster);
				},
			},
		});
		team.sessionStart();
		fixture.manager.setTeamService(team);
		const run = await fixture.manager.spawn({
			type: "general-purpose",
			name: "retry",
			prompt: "work",
			run_in_background: true,
		});
		await settle(fixture.manager);
		fixture.backend.complete(run.id, "done");
		await fixture.manager.whenSettled(run.id);
		fixture.backend.disposeError = new Error("temporary dispose fault");
		await expect(fixture.manager.shutdownTeammate("retry")).rejects.toThrow(/temporary dispose fault/);
		expect(team.current?.members[0]?.operation).toMatchObject({ kind: "shutdown", phase: "tasks_reconciled" });
		await expect(
			fixture.manager.spawn({ type: "general-purpose", name: "retry", prompt: "blocked", run_in_background: true }),
		).rejects.toThrow(/shutting down/);
		fixture.backend.disposeError = undefined;
		await fixture.manager.shutdownTeammate("retry");
		expect(team.current?.members).toHaveLength(0);
	});

	it("retains an archived ownership receipt when persisted disposal cannot be verified", async () => {
		const fixture = makeManager();
		await load(fixture);
		let saved: string | undefined;
		const team = new TeamService({
			sessionId: "receipt-failure",
			store: {
				teamDir: "/tmp/receipt-failure",
				readRoster: () => (saved === undefined ? undefined : JSON.parse(saved)),
				writeRoster: (roster) => {
					saved = JSON.stringify(roster);
				},
			},
		});
		team.sessionStart();
		team.ensureIdentity({ name: "worker", type: "general-purpose" });
		const membershipId = team.current?.members[0]?.membershipId;
		team.setShutdownOperation(
			"worker",
			{ kind: "shutdown", operationId: "op-receipt", phase: "tasks_reconciled" },
			membershipId,
		);
		const receipt = { id: "persisted-run", membershipId, handle: { kind: "process" } } as never;
		fixture.store.registry = [receipt];
		fixture.manager.setPreservedRegistryEntries([receipt]);
		(fixture.backend as unknown as { disposePersisted: () => Promise<boolean> }).disposePersisted = async () => false;
		fixture.manager.setTeamService(team);
		await expect(fixture.manager.shutdownTeammate("worker")).rejects.toThrow(/could not verify disposal/);
		expect(team.current?.members[0]?.operation).toMatchObject({ operationId: "op-receipt" });
		expect(fixture.store.registry).toContain(receipt);
		const restarted = makeManager({ store: fixture.store });
		await load(restarted);
		restarted.manager.setPreservedRegistryEntries([receipt]);
		(restarted.backend as unknown as { disposePersisted: () => Promise<boolean> }).disposePersisted = async () => false;
		restarted.manager.setTeamService(team);
		await expect(restarted.manager.shutdownTeammate("worker")).rejects.toThrow(/could not verify disposal/);
		expect(team.current?.members[0]?.operation).toMatchObject({ operationId: "op-receipt" });
		expect(fixture.store.registry).toContain(receipt);
	});

	it("keeps failed archive receipts through manager sync and retries after restart", async () => {
		const fixture = makeManager({ settingsOverrides: { rememberAgents: true } });
		await load(fixture);
		const receipt = {
			id: "archived-terminal-receipt",
			type: "general-purpose",
			description: "previous run",
			status: "completed",
			backend: "process",
			handle: {
				kind: "process",
				childId: "old-child",
				socketPath: "/tmp/old.sock",
				token: "token",
				runDir: "/tmp/old",
			},
			cwd: "/tmp/project",
			configCwd: "/tmp/project",
			owner: { kind: "conversation", sessionId: "session-main" },
			delivery: "conversation",
			startedAt: 1,
			completedAt: 2,
		} as never;
		await archiveRegistryRuns([receipt], {
			dispose: async () => false,
			recordCompleted: (entry) => fixture.store.recordCompleted(entry),
			persist: (entries) => {
				fixture.manager.setPreservedRegistryEntries(entries);
				fixture.store.writeRegistry(entries);
			},
			rememberAgents: true,
			warn: () => {},
			now: () => 3,
		});
		const unrelated = await fixture.manager.spawn({
			type: "general-purpose",
			prompt: "sync registry",
			run_in_background: true,
		});
		await settle(fixture.manager);
		fixture.backend.complete(unrelated.id, "done");
		await fixture.manager.whenSettled(unrelated.id);
		await fixture.manager.release(unrelated.id);
		expect(fixture.store.registry).toContainEqual(
			expect.objectContaining({ id: "archived-terminal-receipt", handle: expect.any(Object) }),
		);

		const restarted = makeManager({ settingsOverrides: { rememberAgents: true }, store: fixture.store });
		await load(restarted);
		restarted.manager.setPreservedRegistryEntries(fixture.store.readRegistry());
		(restarted.backend as unknown as { disposePersisted: (handle: unknown) => Promise<boolean> }).disposePersisted =
			async () => true;
		await archiveRegistryRuns(fixture.store.readRegistry(), {
			dispose: (entry) => restarted.manager.attemptStaleDisposal(entry as never),
			recordCompleted: (entry) => fixture.store.recordCompleted(entry),
			persist: (entries) => {
				restarted.manager.setPreservedRegistryEntries(entries);
				fixture.store.writeRegistry(entries);
			},
			rememberAgents: true,
			warn: () => {},
			now: () => 4,
		});
		expect(fixture.store.registry).toEqual([]);
	});

	it("preserves cold resume for the current released membership", async () => {
		const fixture = makeManager();
		await load(fixture);
		let saved: string | undefined;
		const team = new TeamService({
			sessionId: "valid-resume",
			store: {
				teamDir: "/tmp/valid-resume",
				readRoster: () => (saved === undefined ? undefined : JSON.parse(saved)),
				writeRoster: (roster) => {
					saved = JSON.stringify(roster);
				},
			},
		});
		team.sessionStart();
		fixture.manager.setTeamService(team);
		const original = await fixture.manager.spawn({
			type: "general-purpose",
			name: "worker",
			prompt: "work",
			run_in_background: true,
		});
		await settle(fixture.manager);
		fixture.backend.complete(original.id, "done", "/tmp/current-session.jsonl");
		await fixture.manager.whenSettled(original.id);
		await fixture.manager.releaseTeammate("worker");
		const resumed = await fixture.manager.resume(original.id, "continue current member");
		expect(resumed.membershipId).toBe(original.membershipId);
		fixture.backend.complete(resumed.id, "done again");
		await fixture.manager.whenSettled(resumed.id);
	});

	it("does not implicitly fresh-start or remove a legacy retired identity with ambiguous resource ownership", async () => {
		const fixture = makeManager();
		await load(fixture);
		let saved: unknown = {
			version: 1,
			teamId: "legacy-retired",
			sessionId: "legacy-retired",
			createdAt: 1,
			teamKey: "key",
			members: [{ name: "orphan", type: "general-purpose", lifecycle: "retired" }],
		};
		const team = new TeamService({
			sessionId: "legacy-retired",
			store: {
				teamDir: "/tmp/legacy-retired",
				readRoster: () => saved as ReturnType<TeamStore["readRoster"]>,
				writeRoster: (roster) => {
					saved = roster;
				},
			},
		});
		team.sessionStart();
		fixture.manager.setTeamService(team);
		await expect(
			fixture.manager.spawn({
				type: "general-purpose",
				name: "orphan",
				context: "fresh",
				prompt: "no implicit resurrection",
			}),
		).rejects.toThrow(/unresolved cleanup ownership/);
		await expect(fixture.manager.shutdownTeammate("orphan")).rejects.toThrow(/no correlated cleanup receipt/);
		expect(team.current?.members).toHaveLength(1);
	});

	it("fails closed on legacy named resume after same-name membership shutdown", async () => {
		const fixture = makeManager();
		await load(fixture);
		let saved: string | undefined;
		const store = {
			teamDir: "/tmp/legacy-resume",
			readRoster: () => (saved === undefined ? undefined : JSON.parse(saved)),
			writeRoster: (roster: unknown) => {
				saved = JSON.stringify(roster);
			},
		};
		const team = new TeamService({ sessionId: "legacy-resume", store });
		team.sessionStart();
		fixture.manager.setTeamService(team);
		const old = await fixture.manager.spawn({
			type: "general-purpose",
			name: "reuse",
			prompt: "old",
			run_in_background: true,
		});
		await settle(fixture.manager);
		fixture.backend.complete(old.id, "done", "/tmp/old-session.jsonl");
		await fixture.manager.whenSettled(old.id);
		await fixture.manager.shutdownTeammate("reuse");
		const history = fixture.store.history.find((entry) => entry.id === old.id);
		if (!history) throw new Error("shutdown did not preserve history");
		delete history.membershipId; // persisted by a pre-incarnation version
		const next = makeManager({ store: fixture.store });
		await load(next);
		const nextTeam = new TeamService({ sessionId: "legacy-resume", store });
		nextTeam.sessionStart();
		next.manager.setTeamService(nextTeam);
		await expect(next.manager.resume(old.id, "cold resume")).rejects.toThrow(/older or unverified membership/);
	});

	it("fails closed when a recovered task-reconciled shutdown has no cleanup proof", async () => {
		const fixture = makeManager();
		await load(fixture);
		let saved: string | undefined;
		const team = new TeamService({
			sessionId: "no-cleanup-proof",
			store: {
				teamDir: "/tmp/no-cleanup-proof",
				readRoster: () => (saved === undefined ? undefined : JSON.parse(saved)),
				writeRoster: (roster) => {
					saved = JSON.stringify(roster);
				},
			},
		});
		team.sessionStart();
		team.ensureIdentity({ name: "worker", type: "general-purpose" });
		const membershipId = team.current?.members[0]?.membershipId;
		team.setShutdownOperation(
			"worker",
			{ kind: "shutdown", operationId: "op-1", phase: "tasks_reconciled" },
			membershipId,
		);
		fixture.manager.setTeamService(team);
		await expect(fixture.manager.shutdownTeammate("worker")).rejects.toThrow(/no correlated cleanup receipt/);
		expect(team.current?.members[0]?.operation).toMatchObject({ operationId: "op-1", phase: "tasks_reconciled" });
		expect(team.current?.archivedMembers).toBeUndefined();
	});

	it("persists verified cleanup proof before mailbox/archive failure and resumes safely after restart", async () => {
		const fixture = makeManager({ teardownGraceMs: 0 });
		await load(fixture);
		let saved: string | undefined;
		let failArchive = false;
		const team = new TeamService({
			sessionId: "proof-restart",
			discardPending: () => {
				if (failArchive) throw new Error("archive offline");
			},
			store: {
				teamDir: "/tmp/proof-restart",
				readRoster: () => (saved === undefined ? undefined : JSON.parse(saved)),
				writeRoster: (roster) => {
					saved = JSON.stringify(roster);
				},
			},
		});
		team.sessionStart();
		fixture.manager.setTeamService(team);
		const run = await fixture.manager.spawn({
			type: "general-purpose",
			name: "worker",
			prompt: "work",
			run_in_background: true,
		});
		await settle(fixture.manager);
		fixture.backend.complete(run.id, "done");
		await fixture.manager.whenSettled(run.id);
		failArchive = true;
		await expect(fixture.manager.shutdownTeammate("worker")).rejects.toThrow(/archive offline/);
		expect(team.current?.members[0]?.operation?.phase).toBe("resources_disposed");
		expect(fixture.backend.disposedHandles).toHaveLength(1);
		failArchive = false;
		const restarted = makeManager({ store: fixture.store });
		await load(restarted);
		restarted.manager.setTeamService(team);
		await restarted.manager.shutdownTeammate("worker");
		expect(team.current?.members).toHaveLength(0);
	});

	it("settles task attempts before releasing teammate-owned claims during shutdown", async () => {
		const fixture = makeManager({ teardownGraceMs: 0 });
		await load(fixture);
		let saved: string | undefined;
		const team = new TeamService({
			sessionId: "shutdown-task-board",
			store: {
				teamDir: "/tmp/shutdown-task-team",
				readRoster: () => (saved === undefined ? undefined : JSON.parse(saved)),
				writeRoster: (roster) => {
					saved = JSON.stringify(roster);
				},
			},
		});
		team.sessionStart();
		fixture.manager.setTeamService(team);
		const dir = mkdtempSync(join(tmpdir(), "shutdown-task-board-"));
		const leadBoard = new TaskBoardService({ teamDir: dir, self: "lead" });
		const task = leadBoard.create({ title: "Shutdown task" });
		leadBoard.update({ id: task.id, executionPlan: { type: "general-purpose", name: "worker" } });
		leadBoard.update({ id: task.id, status: "in_progress" });
		const completed = leadBoard.create({
			title: "Completed planned task",
			executionPlan: { type: "general-purpose", name: "worker" },
		});
		leadBoard.update({ id: completed.id, status: "in_progress" });
		leadBoard.update({ id: completed.id, status: "completed", outcome: { summary: "done" } });
		const cancelled = leadBoard.create({
			title: "Cancelled planned task",
			executionPlan: { type: "general-purpose", name: "worker" },
		});
		leadBoard.cancel({ id: cancelled.id });
		const taskExecution = new TaskExecutionService({ board: leadBoard, manager: fixture.manager });
		const replacementExecution = new TaskExecutionService({ board: leadBoard, manager: fixture.manager });
		taskExecution.dispose();
		const { runId } = await replacementExecution.execute(task.id, {
			actor: { name: "lead", coordinator: true },
			type: "general-purpose",
			name: "worker",
		});
		await settle(fixture.manager);
		await fixture.manager.shutdownTeammate("worker");
		expect(leadBoard.get(task.id)?.attempts.at(-1)?.status).toBe("stopped");
		expect(leadBoard.get(task.id)).toMatchObject({ status: "pending" });
		expect(leadBoard.get(task.id)?.executionPlan).toBeUndefined();
		expect(leadBoard.get(completed.id)).toMatchObject({ status: "completed", executionPlan: { name: "worker" } });
		expect(leadBoard.get(cancelled.id)).toMatchObject({ status: "cancelled", executionPlan: { name: "worker" } });
		expect(fixture.manager.get(runId)?.status).toBe("stopped");
		replacementExecution.dispose();
		rmSync(dir, { recursive: true, force: true });
	});

	it.each(["in_progress", "in_review"] as const)(
		"fails closed on legacy %s claims without verifiable membership ownership",
		async (status) => {
			const fixture = makeManager({ teardownGraceMs: 0 });
			await load(fixture);
			let saved: string | undefined;
			const team = new TeamService({
				sessionId: `legacy-claim-${status}`,
				store: {
					teamDir: `/tmp/legacy-claim-${status}`,
					readRoster: () => (saved === undefined ? undefined : JSON.parse(saved)),
					writeRoster: (roster) => {
						saved = JSON.stringify(roster);
					},
				},
			});
			team.sessionStart();
			team.ensureIdentity({ name: "worker", type: "general-purpose" });
			const membershipId = team.current?.members[0]?.membershipId;
			if (!membershipId) throw new Error("Missing worker membership");
			const dir = mkdtempSync(join(tmpdir(), `legacy-task-claim-${status}-`));
			const leadBoard = new TaskBoardService({ teamDir: dir, self: "lead" });
			const workerBoard = new TaskBoardService({
				teamDir: dir,
				self: "worker",
				selfMembershipId: membershipId,
			});
			const task = leadBoard.create({
				title: `Legacy ${status} claim`,
				...(status === "in_review" ? { reviewRequested: true } : {}),
			});
			workerBoard.update({ id: task.id, status: "in_progress" });
			if (status === "in_review") workerBoard.update({ id: task.id, status: "in_review" });
			// Simulate an unverifiable legacy claim after legitimate membership-scoped setup.
			const taskFile = join(dir, "tasks", `${task.id}.json`);
			const legacy = JSON.parse(readFileSync(taskFile, "utf8"));
			delete legacy.ownerMembershipId;
			writeFileSync(taskFile, JSON.stringify(legacy));
			const execution = new TaskExecutionService({ board: leadBoard, manager: fixture.manager });
			fixture.manager.setTeamService(team);
			await expect(fixture.manager.shutdownTeammate("worker")).rejects.toThrow(/no verifiable membership owner/);
			expect(team.current?.members).toHaveLength(1);
			expect(team.current?.members[0]?.operation?.kind).toBe("shutdown");
			expect(team.current?.members[0]?.availability).toBe("unavailable");
			expect(team.current?.members[0]?.recoveryError).toMatch(/no verifiable membership owner/);
			expect(leadBoard.get(task.id)).toMatchObject({ status, owner: "worker" });
			execution.dispose();
			leadBoard.dispose();
			workerBoard.dispose();
			rmSync(dir, { recursive: true, force: true });
		},
	);

	it.each(["in_progress", "in_review"] as const)(
		"migrates a legacy %s claim only when its settled attempt proves membership ownership",
		async (status) => {
			const fixture = makeManager({ teardownGraceMs: 0 });
			await load(fixture);
			let saved: string | undefined;
			const team = new TeamService({
				sessionId: "legacy-claim-verified",
				store: {
					teamDir: "/tmp/legacy-claim-verified",
					readRoster: () => (saved === undefined ? undefined : JSON.parse(saved)),
					writeRoster: (roster) => {
						saved = JSON.stringify(roster);
					},
				},
			});
			team.sessionStart();
			team.ensureIdentity({ name: "worker", type: "general-purpose" });
			const membershipId = team.current?.members[0]?.membershipId;
			if (!membershipId) throw new Error("Missing worker membership");
			const dir = mkdtempSync(join(tmpdir(), "legacy-task-verified-"));
			const leadBoard = new TaskBoardService({ teamDir: dir, self: "lead" });
			const workerBoard = new TaskBoardService({ teamDir: dir, self: "worker", selfMembershipId: membershipId });
			const task = leadBoard.create({
				title: "Legacy verified claim",
				...(status === "in_review" ? { reviewRequested: true } : {}),
			});
			workerBoard.update({ id: task.id, status: "in_progress" });
			const attempt = workerBoard.reserveAttempt(task.id, "legacy-run");
			workerBoard.bindAttempt(task.id, attempt.reservationId ?? attempt.runId, attempt.runId, membershipId);
			workerBoard.settleAttempt(task.id, attempt.runId, { status: "completed", settledAt: Date.now() });
			if (status === "in_review") workerBoard.update({ id: task.id, status: "in_review" });
			// Simulate a legacy persisted claim only after legitimate membership-scoped setup.
			const taskFile = join(dir, "tasks", `${task.id}.json`);
			const legacy = JSON.parse(readFileSync(taskFile, "utf8"));
			delete legacy.ownerMembershipId;
			writeFileSync(taskFile, JSON.stringify(legacy));
			const execution = new TaskExecutionService({ board: leadBoard, manager: fixture.manager });
			fixture.manager.setTeamService(team);
			await fixture.manager.shutdownTeammate("worker");
			expect(leadBoard.get(task.id)).toMatchObject({ status: "pending" });
			expect(leadBoard.get(task.id)?.owner).toBeUndefined();
			expect(team.current?.members).toHaveLength(0);
			execution.dispose();
			leadBoard.dispose();
			workerBoard.dispose();
			rmSync(dir, { recursive: true, force: true });
		},
	);

	it("shutdown cancels queued teammate work without launching it", async () => {
		const fixture = makeManager({ settingsOverrides: { maxConcurrent: 1 }, teardownGraceMs: 0 });
		await load(fixture);
		let saved: string | undefined;
		const team = new TeamService({
			sessionId: "queued-shutdown",
			store: {
				teamDir: "/tmp/queued-shutdown",
				readRoster: () => (saved === undefined ? undefined : JSON.parse(saved)),
				writeRoster: (roster) => {
					saved = JSON.stringify(roster);
				},
			},
		});
		team.sessionStart();
		fixture.manager.setTeamService(team);
		const active = await fixture.manager.spawn({
			type: "general-purpose",
			prompt: "hold slot",
			run_in_background: true,
		});
		await settle(fixture.manager);
		const queued = await fixture.manager.spawn({
			type: "general-purpose",
			name: "queued",
			prompt: "must not launch",
			run_in_background: true,
		});
		expect(queued.status).toBe("queued");
		await fixture.manager.shutdownTeammate("queued");
		expect(fixture.backend.launches.map((launch) => launch.runId)).not.toContain(queued.id);
		expect(fixture.manager.get(queued.id)?.status).toBe("stopped");
		expect(team.current?.members).toHaveLength(0);
		fixture.backend.complete(active.id, "done");
		await fixture.manager.whenSettled(active.id);
	});

	it("shutdown removes a membership and permits a new identity to reuse the alias", async ({ onTestFailed }) => {
		const fixture = makeManager();
		const started = performance.now();
		let phase = "load";
		const spans: Array<{ phase: string; elapsedMs: number }> = [];
		const mark = (next: string) => {
			spans.push({ phase, elapsedMs: performance.now() - started });
			phase = next;
		};
		onTestFailed(() =>
			console.error(
				"[alias shutdown diagnostic]",
				JSON.stringify({
					phase,
					elapsedMs: performance.now() - started,
					spans,
					launches: fixture.backend.launches.map(({ runId }) => ({
						runId,
						status: fixture.manager.get(runId)?.status,
					})),
				}),
			),
		);
		await load(fixture);
		const savedBySession = new Map<string, string>();
		const makeTeam = (sessionId: string) =>
			new TeamService({
				sessionId,
				store: {
					teamDir: `/tmp/${sessionId}`,
					readRoster: () => {
						const saved = savedBySession.get(sessionId);
						return saved === undefined ? undefined : JSON.parse(saved);
					},
					writeRoster: (roster) => {
						savedBySession.set(sessionId, JSON.stringify(roster));
					},
				},
			});
		const oldTeam = makeTeam("session-old");
		oldTeam.sessionStart();
		fixture.manager.setTeamService(oldTeam);
		mark("spawn-original");
		const original = await fixture.manager.spawn({
			type: "general-purpose",
			name: "reusable",
			prompt: "old team",
			run_in_background: true,
		});
		await settle(fixture.manager);
		fixture.backend.complete(original.id, "done");
		mark("settle-original");
		await fixture.manager.whenSettled(original.id);
		mark("shutdown-original");
		await fixture.manager.shutdownTeammate("reusable");
		mark("spawn-same-session");
		const sameSessionReuse = await fixture.manager.spawn({
			type: "general-purpose",
			name: "reusable",
			prompt: "new membership",
			run_in_background: true,
		});
		await settle(fixture.manager);
		fixture.backend.complete(sameSessionReuse.id, "new membership done");
		mark("settle-same-session");
		await fixture.manager.whenSettled(sameSessionReuse.id);
		mark("shutdown-same-session");
		await fixture.manager.shutdownTeammate("reusable");
		mark("session-shutdown");
		await fixture.manager.shutdownSession();
		mark("new-session-setup");
		fixture.manager.beginSession();
		const newTeam = makeTeam("session-new");
		newTeam.sessionStart();
		fixture.manager.setTeamService(newTeam);
		mark("spawn-new-session");
		const reused = await fixture.manager.spawn({
			type: "general-purpose",
			name: "reusable",
			prompt: "new team",
			run_in_background: true,
		});
		await settle(fixture.manager);
		fixture.backend.complete(reused.id, "new team done");
		mark("settle-new-session");
		await fixture.manager.whenSettled(reused.id);
		mark("done");
	});

	it("fresh context verifies disposal and purges only after a settled child closes", async () => {
		const fixture = makeManager();
		await load(fixture);
		const sequence: string[] = [];
		let saved: string | undefined;
		const team = new TeamService({
			sessionId: "session-main",
			discardPending: (name) => {
				sequence.push(`discard:${name}`);
			},
			store: {
				teamDir: "/tmp/team",
				readRoster: () => (saved === undefined ? undefined : JSON.parse(saved)),
				writeRoster: (roster) => {
					saved = JSON.stringify(roster);
				},
			},
		});
		team.sessionStart();
		fixture.manager.setTeamService(team);
		const first = await fixture.manager.spawn({
			type: "general-purpose",
			name: "reset",
			prompt: "old",
			run_in_background: true,
		});
		await settle(fixture.manager);
		fixture.backend.complete(first.id, "old outcome", "/tmp/old.jsonl");
		await fixture.manager.whenSettled(first.id);
		sequence.length = 0;
		const dispose = fixture.backend.dispose.bind(fixture.backend);
		fixture.backend.dispose = async (handle) => {
			sequence.push("dispose");
			await dispose(handle);
		};
		const launch = fixture.backend.launch.bind(fixture.backend);
		fixture.backend.launch = async (input) => {
			sequence.push("launch");
			return launch(input);
		};
		fixture.backend.disposeError = new Error("child still owns context");
		await expect(
			fixture.manager.spawn({
				type: "general-purpose",
				name: "reset",
				context: "fresh",
				prompt: "new",
				run_in_background: true,
			}),
		).rejects.toThrow(/child still owns context/);
		expect(sequence).toEqual(["dispose"]);
		expect(fixture.manager.teammateStatus("reset")).toMatchObject({ state: "idle", availability: "unavailable" });
		expect(fixture.backend.launches).toHaveLength(1);
		fixture.backend.disposeError = undefined;
		const fresh = await fixture.manager.spawn({
			type: "general-purpose",
			name: "reset",
			context: "fresh",
			prompt: "new",
			run_in_background: true,
		});
		expect(sequence).toEqual(["dispose", "dispose", "discard:reset", "launch"]);
		await settle(fixture.manager);
		expect(fixture.manager.get(first.id)).toMatchObject({
			status: "completed",
			result: "old outcome",
			sessionFile: "/tmp/old.jsonl",
		});
		fixture.backend.complete(fresh.id, "fresh outcome");
		await fixture.manager.whenSettled(fresh.id);
	});

	it("keeps teammate unavailable when inbox archival fails after verified disposal", async () => {
		const fixture = makeManager();
		await load(fixture);
		let failPurge = false;
		let saved: string | undefined;
		const team = new TeamService({
			sessionId: "session-main",
			discardPending: () => {
				if (failPurge) throw new Error("inbox is read-only");
			},
			store: {
				teamDir: "/tmp/team",
				readRoster: () => (saved === undefined ? undefined : JSON.parse(saved)),
				writeRoster: (roster) => {
					saved = JSON.stringify(roster);
				},
			},
		});
		team.sessionStart();
		fixture.manager.setTeamService(team);
		const run = await fixture.manager.spawn({
			type: "general-purpose",
			name: "mailbox",
			prompt: "work",
			run_in_background: true,
		});
		await settle(fixture.manager);
		fixture.backend.complete(run.id, "done");
		await fixture.manager.whenSettled(run.id);
		failPurge = true;
		await expect(fixture.manager.releaseTeammate("mailbox")).rejects.toThrow(/inbox is read-only/);
		expect(fixture.manager.teammateStatus("mailbox")).toMatchObject({ state: "released", availability: "unavailable" });
		expect(team.current?.members[0]).toMatchObject({ availability: "unavailable" });
		expect(fixture.backend.disposedHandles).toHaveLength(1);
		failPurge = false;
		await expect(fixture.manager.releaseTeammate("mailbox")).resolves.toBe(true);
		expect(fixture.manager.teammateStatus("mailbox")).toMatchObject({ state: "released", availability: "available" });
	});

	it("serializes concurrent named admission and rejects a second assignment as busy", async () => {
		const fixture = makeManager();
		await load(fixture);
		const gate = Promise.withResolvers<void>();
		fixture.backend.admissionGate = gate.promise;
		const firstPromise = fixture.manager.spawn({
			type: "general-purpose",
			name: "serial",
			prompt: "one",
			run_in_background: true,
		});
		await settle(fixture.manager);
		const secondPromise = fixture.manager.spawn({
			type: "general-purpose",
			name: "serial",
			prompt: "two",
			run_in_background: true,
		});
		gate.resolve();
		const first = await firstPromise;
		await expect(secondPromise).rejects.toThrow(/already working/);
		expect(fixture.manager.list().filter((record) => record.teammateName === "serial")).toHaveLength(1);
		await settle(fixture.manager);
		fixture.backend.complete(first.id, "done");
		await fixture.manager.whenSettled(first.id);
	});

	it("freezes normalized teammate color and rejects changes before model admission", async () => {
		const fixture = makeManager();
		await load(fixture);
		await expect(
			fixture.manager.spawn({
				type: "general-purpose",
				color: "#abc",
				prompt: "missing name",
				run_in_background: true,
			}),
		).rejects.toThrow(/requires a named teammate/);
		expect(fixture.backend.admissions).toHaveLength(0);
		let stored: string | undefined;
		const team = new TeamService({
			sessionId: "session-main",
			now: () => 5,
			store: {
				teamDir: "/tmp/team",
				readRoster: () => (stored === undefined ? undefined : JSON.parse(stored)),
				writeRoster: (roster) => {
					stored = JSON.stringify(roster);
				},
			},
		});
		team.sessionStart();
		fixture.manager.setTeamService(team);

		const first = await fixture.manager.spawn({
			type: "general-purpose",
			name: "scout",
			color: " #AbC ",
			prompt: "first",
			run_in_background: true,
		});
		expect(first.teammateColor).toBe("#aabbcc");
		expect(team.current?.members).toMatchObject([{ name: "scout", color: "#aabbcc" }]);
		await settle(fixture.manager);
		expect(fixture.events.find((event) => event.event === "started")).toMatchObject({
			teammateName: "scout",
			teammateColor: "#aabbcc",
		});
		expect(fixture.backend.launches[0]?.team).toMatchObject({
			teammateName: "scout",
			teammateColor: "#aabbcc",
		});
		fixture.backend.complete(first.id, "done", "/tmp/sessions/scout.jsonl");
		await fixture.manager.whenSettled(first.id);
		await expect(fixture.manager.resume(first.id, "cold")).rejects.toThrow(
			/retained child.*send_message.*scout.*Agent assignment/,
		);

		const next = await fixture.manager.spawn({
			type: "general-purpose",
			name: "scout",
			prompt: "again",
			run_in_background: true,
		});
		expect(next.teammateColor).toBe("#aabbcc");
		await settle(fixture.manager);
		fixture.backend.complete(next.id, "done");
		await fixture.manager.whenSettled(next.id);

		const admissions = fixture.backend.admissions.length;
		const launches = fixture.backend.launches.length;
		await expect(
			fixture.manager.spawn({
				type: "general-purpose",
				name: "scout",
				color: "#123456",
				prompt: "changed",
				run_in_background: true,
			}),
		).rejects.toThrow(/cannot change/);
		expect(fixture.backend.admissions).toHaveLength(admissions);
		expect(fixture.backend.launches).toHaveLength(launches);
	});
});

describe("AgentManager model admission input", () => {
	function pinnedModelFile(model: string): LoadedAgentFile {
		return {
			sourcePath: "/fake/pinned-model-agent.md",
			frontmatter: { name: "pinned-model-agent", description: "pinned model", model },
			body: "specialist body",
			filenameStem: "pinned-model-agent",
		};
	}

	it("marks an explicitly requested launch model strict when the setting is on", async () => {
		const fixture = makeManager();
		await load(fixture);

		await fixture.manager.spawn({
			type: "general-purpose",
			prompt: "work",
			model: "provider/model-a",
			run_in_background: true,
		});
		await settle(fixture.manager);

		expect(fixture.backend.admissions).toHaveLength(1);
		expect(fixture.backend.admissions[0]).toEqual({ model: "provider/model-a", strict: true });
		// The launch re-check must repeat the strict gate, or a queued run could be
		// silently switched after models.json changes.
		expect(fixture.backend.launches).toHaveLength(1);
		expect(fixture.backend.launches[0]?.strict).toBe(true);
		expect(fixture.backend.launches[0]?.model).toBe("provider/model-a");
	});

	it("omits the launch re-check strict flag when admission fell back", async () => {
		const fixture = makeManager();
		fixture.backend.admissionResult = {
			model: "parent/model-p",
			fallback: "requested provider/model-a has no usable auth",
		};
		await load(fixture);

		await fixture.manager.spawn({
			type: "general-purpose",
			prompt: "work",
			model: "provider/model-a",
			run_in_background: true,
		});
		await settle(fixture.manager);

		// Admission 1 still requests strict for the caller's model...
		expect(fixture.backend.admissions[0]).toEqual({ model: "provider/model-a", strict: true });
		// ...but the system-chosen fallback must not be re-checked strictly.
		expect(fixture.backend.launches[0]?.strict).toBeUndefined();
		expect(fixture.backend.launches[0]?.model).toBe("parent/model-p");
	});

	it("carries the canonical admitted model into the launch input", async () => {
		const fixture = makeManager();
		fixture.backend.admissionResult = { model: "provider/canonical-z" };
		await load(fixture);

		await fixture.manager.spawn({
			type: "general-purpose",
			prompt: "work",
			model: "fuzzy-name",
			run_in_background: true,
		});
		await settle(fixture.manager);

		expect(fixture.backend.launches[0]?.model).toBe("provider/canonical-z");
		expect(fixture.backend.launches[0]?.model).not.toBe("fuzzy-name");
		expect(fixture.backend.launches[0]?.strict).toBe(true);
	});

	it("treats a blank invocation model as absent", async () => {
		const fixture = makeManager();
		await load(fixture);

		await fixture.manager.spawn({
			type: "general-purpose",
			prompt: "work",
			model: "   ",
			run_in_background: true,
		});
		await settle(fixture.manager);

		expect(fixture.backend.admissions[0]).toEqual({});
		expect(fixture.backend.admissions[0]).not.toHaveProperty("model");
		expect(fixture.backend.admissions[0]).not.toHaveProperty("fallbackModel");
		expect(fixture.backend.admissions[0]).not.toHaveProperty("strict");
		expect(fixture.backend.launches[0]?.strict).toBeUndefined();
	});

	it("omits strict for the same launch when strictModelAdmission is off", async () => {
		const fixture = makeManager({ settingsOverrides: { strictModelAdmission: false } });
		await load(fixture);

		await fixture.manager.spawn({
			type: "general-purpose",
			prompt: "work",
			model: "provider/model-a",
			run_in_background: true,
		});
		await settle(fixture.manager);

		expect(fixture.backend.admissions).toHaveLength(1);
		expect(fixture.backend.admissions[0]).toEqual({ model: "provider/model-a" });
		expect(fixture.backend.admissions[0]).not.toHaveProperty("strict");
	});

	it("never sends the same reference as both model and fallbackModel", async () => {
		const fixture = makeManager();
		await load(fixture);

		await fixture.manager.spawn({
			type: "general-purpose",
			prompt: "work",
			model: "provider/model-a",
			run_in_background: true,
		});
		await settle(fixture.manager);

		expect(fixture.backend.admissions[0]).toEqual({ model: "provider/model-a", strict: true });
		expect(fixture.backend.admissions[0]).not.toHaveProperty("fallbackModel");
	});

	it("omits strict for a definition pin when the invocation names no model", async () => {
		const fixture = makeManager({ files: [pinnedModelFile("pinned/model-x")] });
		await load(fixture);

		await fixture.manager.spawn({ type: "pinned-model-agent", prompt: "work", run_in_background: true });
		await settle(fixture.manager);

		expect(fixture.backend.admissions[0]).toEqual({ model: "pinned/model-x" });
		expect(fixture.backend.admissions[0]).not.toHaveProperty("strict");
	});

	it("keeps a pinned definition model primary and the invocation model only as fallback", async () => {
		const fixture = makeManager({ files: [pinnedModelFile("pinned/model-x")] });
		await load(fixture);

		await fixture.manager.spawn({
			type: "pinned-model-agent",
			prompt: "work",
			model: "requested/model-y",
			run_in_background: true,
		});
		await settle(fixture.manager);

		expect(fixture.backend.admissions[0]).toEqual({
			model: "pinned/model-x",
			fallbackModel: "requested/model-y",
		});
		expect(fixture.backend.admissions[0]).not.toHaveProperty("strict");
	});

	it("applies strict when the definition pin and the invocation model are the same", async () => {
		const fixture = makeManager({ files: [pinnedModelFile("shared/model")] });
		await load(fixture);

		await fixture.manager.spawn({
			type: "pinned-model-agent",
			prompt: "work",
			model: "shared/model",
			run_in_background: true,
		});
		await settle(fixture.manager);

		expect(fixture.backend.admissions[0]).toEqual({ model: "shared/model", strict: true });
		expect(fixture.backend.admissions[0]).not.toHaveProperty("fallbackModel");
	});

	it("resume admission carries only the sessionFile", async () => {
		const fixture = makeManager();
		await load(fixture);

		const original = await spawnBg(fixture.manager);
		await settle(fixture.manager, 20);
		fixture.backend.complete(original.id, "done", "/tmp/sessions/resume.jsonl");
		await fixture.manager.whenSettled(original.id);

		await fixture.manager.resume(original.id, "continue");
		await settle(fixture.manager);

		const admission = fixture.backend.admissions[fixture.backend.admissions.length - 1];
		expect(admission).toEqual({ sessionFile: "/tmp/sessions/resume.jsonl" });
		expect(admission).not.toHaveProperty("model");
		expect(admission).not.toHaveProperty("strict");
		expect(admission).not.toHaveProperty("fallbackModel");
	});
});

describe("AgentManager dispose", () => {
	it("enforces disposal once a gated launch supplies its handle despite a hung abort acknowledgement", async () => {
		const fixture = makeManager({ teardownGraceMs: 0 });
		await load(fixture);
		const gate = Promise.withResolvers<void>();
		fixture.backend.launchGate = gate.promise;
		fixture.backend.stop = async () => new Promise<boolean>(() => {});
		await spawnBg(fixture.manager);
		await settle();
		const disposing = fixture.manager.dispose();
		await settle();
		gate.resolve();
		await disposing;
		expect(fixture.backend.enforced).toHaveLength(1);
	});

	it("keeps resource-loss observation when a rejected assignment restores the settled context", async () => {
		const fixture = makeManager();
		await load(fixture);
		const run = await fixture.manager.spawn({ type: "general-purpose", name: "restored-loss", prompt: "work" });
		await settle();
		fixture.backend.complete(run.id, "native result");
		await fixture.manager.whenSettled(run.id);
		fixture.backend.assign = async () => {
			throw new Error("assignment rejected");
		};
		const rejected = await fixture.manager.spawn({ type: "general-purpose", name: "restored-loss", prompt: "reject" });
		await fixture.manager.whenSettled(rejected.id);
		fixture.backend.setStatus(run.id, { state: "completed", result: "native result", childExited: true });
		await settle();
		expect(fixture.manager.teammateStatus("restored-loss")?.state).toBe("released");
	});

	it("observes verified child loss after a named native outcome already settled", async () => {
		const fixture = makeManager();
		await load(fixture);
		const run = await fixture.manager.spawn({ type: "general-purpose", name: "late-loss", prompt: "work" });
		await settle();
		fixture.backend.complete(run.id, "native result");
		await fixture.manager.whenSettled(run.id);
		fixture.backend.setStatus(run.id, { state: "completed", result: "native result", childExited: true });
		await settle();
		expect(fixture.manager.get(run.id)).toMatchObject({ status: "completed", result: "native result" });
		expect(fixture.manager.teammateStatus("late-loss")?.state).toBe("released");
	});

	it("bounds direct disposal even when cooperative stop hangs", async () => {
		const fixture = makeManager({ teardownGraceMs: 0 });
		await load(fixture);
		await spawnBg(fixture.manager);
		await settle();
		fixture.backend.stop = async () => new Promise<boolean>(() => {});
		await fixture.manager.dispose();
		expect(fixture.backend.enforced).toHaveLength(1);
		expect(fixture.backend.disposedHandles).toHaveLength(1);
	});

	it.each(["unavailable", "failed"])(
		"retains unsettled receipts when direct disposal enforcement is %s",
		async (mode) => {
			const fixture = makeManager({ teardownGraceMs: 0 });
			await load(fixture);
			const run = await spawnBg(fixture.manager);
			await settle();
			fixture.backend.stop = async () => new Promise<boolean>(() => {});
			if (mode === "unavailable") delete fixture.backend.enforceTerminate;
			else fixture.backend.enforceTerminateError = new Error("exit unverified");
			await expect(fixture.manager.dispose()).rejects.toThrow(/shutdown incomplete/i);
			expect(fixture.manager.get(run.id)?.status).toBe("running");
			expect(fixture.store.registry[0]).toMatchObject({ handle: expect.any(Object) });
			expect(fixture.store.history).toEqual([]);
			expect(fixture.backend.disposeAttempts).toEqual([]);
		},
	);

	it.each(["stopped", "failed"] as const)(
		"releases a verified dead named context (%s) and defaults the next assignment to a fresh launch",
		async (state) => {
			const fixture = makeManager({ teardownGraceMs: 0 });
			await load(fixture);
			const run = await fixture.manager.spawn({ type: "general-purpose", name: "dead", prompt: "work" });
			await settle();
			fixture.backend.setStatus(run.id, {
				state,
				childExited: true,
				...(state === "failed" ? { outcomeUnavailable: true } : {}),
			});
			await fixture.manager.whenSettled(run.id);
			expect(fixture.manager.teammateStatus("dead")).toMatchObject({ state: "released" });
			expect(fixture.store.registry).toEqual([]);
			await fixture.manager.spawn({ type: "general-purpose", name: "dead", prompt: "fresh" });
			await settle();
			expect(fixture.backend.launches).toHaveLength(2);
		},
	);

	it("stops everything and disposes backend handles", async () => {
		const fixture = makeManager({ settingsOverrides: { maxConcurrent: 2 } });
		await load(fixture);

		for (let i = 0; i < 3; i++) await spawnBg(fixture.manager);
		await settle(fixture.manager, 20);

		const disposing = fixture.manager.dispose();
		await settle(fixture.manager);
		for (const run of fixture.manager.list()) {
			if (run.status === "running") fixture.backend.settleStopped(run.id);
		}
		await disposing;
		expect(fixture.manager.hasRunning()).toBe(false);
		expect(fixture.backend.disposedHandles.length).toBe(2);
		await expect(fixture.manager.spawn({ type: "general-purpose", prompt: "x" })).rejects.toThrow(/disposed/);
	});

	it("keeps the teammate-owned process receipt on disposal uncertainty", async () => {
		const fixture = makeManager();
		await load(fixture);
		const run = await fixture.manager.spawn({
			type: "general-purpose",
			name: "dispose-recovery",
			prompt: "work",
			run_in_background: true,
		});
		await settle(fixture.manager);
		fixture.backend.complete(run.id, "done");
		await fixture.manager.whenSettled(run.id);
		fixture.backend.disposeError = new Error("shutdown could not verify child");
		await expect(fixture.manager.dispose()).rejects.toThrow(/shutdown incomplete/i);
		expect(fixture.store.registry).toMatchObject([
			{
				id: run.id,
				handle: { childId: "child-run-1" },
				recoveryError: expect.stringContaining("shutdown could not verify child"),
			},
		]);
		expect(fixture.store.history).toMatchObject([{ id: run.id, status: "completed", result: "done" }]);
	});
});

describe("AgentManager hard time budgets", () => {
	let clock: number;

	beforeEach(() => {
		vi.useFakeTimers();
		clock = 1_000_000;
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	function timedManager(options: Parameters<typeof makeManager>[0] = {}): ManagerFixture {
		return makeManager({ ...options, now: () => clock });
	}

	async function advance(ms: number): Promise<void> {
		clock += ms;
		await vi.advanceTimersByTimeAsync(ms);
	}

	function item(kind: "assistant" | "toolResult" | "user" | "toolCall" | "system", at: number) {
		return { kind, timestamp: at, text: kind };
	}

	it.each([false, true])(
		"enforces a deferred budget when pending launch ownership arrives (verification fails: %s)",
		async (fails) => {
			const fixture = timedManager();
			await load(fixture);
			const gate = Promise.withResolvers<void>();
			const launch = fixture.backend.launch.bind(fixture.backend);
			fixture.backend.launch = async (input) => {
				await gate.promise;
				throw new AgentLaunchCleanupPendingError([], "pending launch cleanup", await launch(input));
			};
			if (fails) fixture.backend.enforceTerminateError = new Error("exit unverified");
			const run = await fixture.manager.spawn({ type: "general-purpose", prompt: "work", timeout: 1 });
			await settle();
			await advance(1_000);
			gate.resolve();
			await settle();
			await advance(2_000);
			expect(fixture.backend.enforced).toHaveLength(1);
			if (fails) {
				expect(fixture.manager.get(run.id)?.status).toBe("starting");
				expect(fixture.store.registry[0]).toMatchObject({ handle: expect.any(Object) });
				expect(fixture.store.history).toEqual([]);
			} else expect(fixture.manager.get(run.id)?.status).toBe("stopped");
		},
	);

	it("preserves the enforcement fence when delayed worktree preservation finishes native settlement", async () => {
		const preservation = Promise.withResolvers<void>();
		const preserving = Promise.withResolvers<void>();
		const worktreeService = new WorktreeService({
			settings: settings({ worktreeIsolation: true }),
			tmpRoot: "/tmp",
			runGit: async () => {
				throw new Error("unexpected git call");
			},
		});
		vi.spyOn(worktreeService, "createForRun").mockResolvedValue({ baseRepo: "/tmp/project", path: "/tmp/isolated" });
		vi.spyOn(worktreeService, "preserveForRun").mockImplementation(async () => {
			preserving.resolve();
			await preservation.promise;
			return {
				branch: "preserved",
				hasChanges: false,
				baseSha: "base",
				commitSha: "base",
				commits: [],
				path: "/tmp/isolated",
			};
		});
		const fixture = timedManager({
			worktreeService,
			settingsOverrides: { worktreeIsolation: true },
			files: [
				{
					sourcePath: "/fake/isolated.md",
					filenameStem: "isolated",
					body: "",
					frontmatter: { name: "isolated", description: "test", isolation: "worktree" },
				},
			],
		});
		await load(fixture);
		const run = await fixture.manager.spawn({ type: "isolated", name: "delayed-loss", prompt: "work", timeout: 1 });
		await settle();
		fixture.backend.enforceTerminate = async () => {
			fixture.backend.complete(run.id, "native result");
			await preserving.promise;
			throw new Error("termination unverified");
		};
		await advance(3_000);
		expect(fixture.manager.teammateStatus("delayed-loss")?.availability).toBe("unavailable");
		preservation.resolve();
		await fixture.manager.whenSettled(run.id);
		expect(fixture.manager.get(run.id)).toMatchObject({ status: "completed", result: "native result" });
		expect(fixture.store.registry[0]).toMatchObject({ handle: expect.any(Object) });
		expect(fixture.manager.teammateStatus("delayed-loss")).toMatchObject({
			availability: "unavailable",
			recoveryError: expect.stringContaining("termination unverified"),
		});
		await expect(fixture.manager.spawn({ type: "isolated", name: "delayed-loss", prompt: "reuse" })).rejects.toThrow(
			/unavailable/,
		);
	});

	it("fences a settled named context when racing enforcement cannot verify resource cleanup", async () => {
		const fixture = timedManager();
		await load(fixture);
		const run = await fixture.manager.spawn({
			type: "general-purpose",
			name: "uncertain-loss",
			prompt: "work",
			timeout: 1,
		});
		await settle();
		fixture.backend.enforceTerminate = async () => {
			fixture.backend.complete(run.id, "native result");
			await fixture.manager.whenSettled(run.id);
			throw new Error("termination unverified");
		};
		await advance(3_000);
		expect(fixture.manager.get(run.id)).toMatchObject({ status: "completed", result: "native result" });
		expect(fixture.manager.teammateStatus("uncertain-loss")?.availability).toBe("unavailable");
		expect(fixture.store.registry[0]).toMatchObject({ handle: expect.any(Object) });
	});

	it("reconciles enforcement resource loss even when native settlement wins during termination", async () => {
		const fixture = timedManager();
		await load(fixture);
		const run = await fixture.manager.spawn({
			type: "general-purpose",
			name: "racing-loss",
			prompt: "work",
			timeout: 1,
		});
		await settle();
		fixture.backend.enforceTerminate = async () => {
			fixture.backend.complete(run.id, "racing native result");
			await fixture.manager.whenSettled(run.id);
			return { state: "completed", result: "racing native result", childExited: true };
		};
		await advance(3_000);
		expect(fixture.manager.get(run.id)).toMatchObject({ status: "completed", result: "racing native result" });
		expect(fixture.manager.teammateStatus("racing-loss")?.state).toBe("released");
	});

	it("freezes effective budgets at admission: invocation > definition > settings", async () => {
		const fixture = timedManager({
			settingsOverrides: { defaultTimeout: 30, defaultIdleTimeout: 15 },
			files: [
				{
					sourcePath: "/fake/budgeted.md",
					frontmatter: { name: "budgeted", description: "definition budgets", timeout: 120, idle_timeout: 45 },
					body: "body",
					filenameStem: "budgeted",
				},
			],
		});
		await load(fixture);

		// Settings tier only.
		const fromSettings = await spawnBg(fixture.manager);
		expect(fixture.manager.get(fromSettings.id)?.budgetTimeout).toBe(30);
		expect(fixture.manager.get(fromSettings.id)?.budgetIdleTimeout).toBe(15);

		// Definition tier beats settings.
		const fromDefinition = await fixture.manager.spawn({ type: "budgeted", prompt: "work" });
		expect(fixture.manager.get(fromDefinition.id)?.budgetTimeout).toBe(120);
		expect(fixture.manager.get(fromDefinition.id)?.budgetIdleTimeout).toBe(45);

		// Invocation tier beats both.
		const fromInvocation = await fixture.manager.spawn({
			type: "budgeted",
			prompt: "work",
			timeout: 60,
			idle_timeout: 10,
		});
		expect(fixture.manager.get(fromInvocation.id)?.budgetTimeout).toBe(60);
		expect(fixture.manager.get(fromInvocation.id)?.budgetIdleTimeout).toBe(10);
	});

	it("rejects malformed invocation budgets before allocating anything", async () => {
		const fixture = timedManager();
		await load(fixture);

		for (const bad of [0, -5, 1.5, null, "30"]) {
			await expect(
				fixture.manager.spawn({ type: "general-purpose", prompt: "work", timeout: bad as unknown as number }),
			).rejects.toThrow(/invalid timeout/);
		}
		await expect(fixture.manager.spawn({ type: "general-purpose", prompt: "work", idle_timeout: 0 })).rejects.toThrow(
			/invalid idleTimeout/,
		);
		expect(fixture.backend.launches).toHaveLength(0);
		expect([...fixture.manager.list()]).toEqual([]);
	});

	it("queued runs spend no budget; clocks start only at launch", async () => {
		const fixture = timedManager({ settingsOverrides: { maxConcurrent: 1 } });
		await load(fixture);

		const blocker = await spawnBg(fixture.manager);
		const queued = await fixture.manager.spawn({ type: "general-purpose", prompt: "work", timeout: 60 });
		await settle(fixture.manager, 20);
		expect(fixture.manager.get(queued.id)?.status).toBe("queued");
		expect(fixture.manager.get(queued.id)?.budgetTimeout).toBe(60);
		expect(fixture.manager.get(queued.id)?.budgetStartedAt).toBeUndefined();

		await advance(600_000);
		expect(fixture.manager.get(queued.id)?.status).toBe("queued");

		fixture.backend.complete(blocker.id, "blocker done");
		await settle(fixture.manager, 20);
		expect(fixture.backend.launches.map((launch) => launch.runId)).toEqual([blocker.id, queued.id]);
		expect(fixture.manager.get(queued.id)?.status).toBe("running");
		expect(fixture.manager.get(queued.id)?.budgetStartedAt).toBe(clock);
		expect(fixture.manager.get(queued.id)?.budgetLastOutputAt).toBe(clock);
	});

	it("wall expiry hard-stops, records the budget, and keeps the annotation through settlement", async () => {
		const fixture = timedManager();
		await load(fixture);

		const record = await fixture.manager.spawn({ type: "general-purpose", prompt: "work", timeout: 1 });
		await settle(fixture.manager, 20);
		expect(fixture.manager.get(record.id)?.budgetStartedAt).toBe(clock);

		await advance(1_000);
		expect(fixture.manager.get(record.id)?.budgetExhausted).toBe("timeout");
		expect(fixture.manager.get(record.id)?.budgetSeconds).toBe(1);
		// Stop acknowledgement is not settlement.
		expect(fixture.backend.stops).toHaveLength(1);
		expect(fixture.manager.get(record.id)?.status).toBe("running");

		fixture.backend.settleStopped(record.id);
		await fixture.manager.whenSettled(record.id);
		const settled = fixture.manager.get(record.id);
		expect(settled?.status).toBe("stopped");
		expect(settled?.budgetExhausted).toBe("timeout");

		const reported = await fixture.manager.getResult(record.id);
		expect(reported).toMatch(/Stopped by timeout budget after 1s/);
		expect(reported).toMatch(/partial work may be incomplete/);
		expect(reported).toMatch(new RegExp(`Resume with Agent\\(resume: "${record.id}"\\)`));

		expect(fixture.store.history[0]).toMatchObject({
			id: record.id,
			status: "stopped",
			budgetTimeout: 1,
			budgetIdleTimeout: 0,
			budgetExhausted: "timeout",
			budgetSeconds: 1,
		});
		expect(fixture.events.find((event) => event.event === "stopped")?.budgetExhausted).toBe("timeout");
	});

	it("completed tool results reset idle on arrival; the idle clock uses arrival, not creation timestamps", async () => {
		const fixture = timedManager();
		await load(fixture);

		const record = await fixture.manager.spawn({ type: "general-purpose", prompt: "work", idle_timeout: 5 });
		const id = record.id;
		await settle(fixture.manager, 20);
		const startedAt = fixture.manager.get(id)?.budgetStartedAt;
		if (startedAt === undefined) throw new Error("budget clocks did not start");

		// Baseline snapshot counts as history even with a fresh-looking timestamp.
		fixture.backend.emitFocus(id, [item("system", startedAt)]);

		await advance(3_000);
		// A completed tool result whose creation timestamp predates its arrival:
		// the idle clock must move to the ARRIVAL time (now), not the timestamp.
		fixture.backend.emitFocus(id, [{ kind: "toolResult", id: "t1", timestamp: startedAt + 1_000 }]);
		expect(fixture.manager.get(id)?.budgetLastOutputAt).toBe(startedAt + 3_000);

		await advance(4_900);
		expect(fixture.manager.get(id)?.status).toBe("running");
		await advance(100);
		expect(fixture.manager.get(id)?.budgetExhausted).toBe("idle_timeout");
		expect(fixture.manager.get(id)?.budgetSeconds).toBe(5);
	});

	it("a steady assistant stream survives the idle budget; silence expires it", async () => {
		const fixture = timedManager();
		await load(fixture);

		const record = await fixture.manager.spawn({ type: "general-purpose", prompt: "work", idle_timeout: 3 });
		const id = record.id;
		await settle(fixture.manager, 20);
		const startedAt = fixture.manager.get(id)?.budgetStartedAt;
		if (startedAt === undefined) throw new Error("budget clocks did not start");
		fixture.backend.emitFocus(id, [item("system", startedAt)]);

		for (let second = 1; second <= 6; second += 1) {
			await advance(1_000);
			// Same message id, unchanged creation timestamp, newer partial revision:
			// only the revision arrival keeps the run alive.
			fixture.backend.emitFocus(id, [
				{
					kind: "assistant",
					id: "stream",
					revision: second,
					partial: true,
					timestamp: startedAt,
					text: `chunk ${second}`,
				},
			]);
			expect(fixture.manager.get(id)?.status).toBe("running");
			expect(fixture.manager.get(id)?.budgetLastOutputAt).toBe(startedAt + second * 1_000);
		}

		await advance(2_900);
		expect(fixture.manager.get(id)?.status).toBe("running");
		await advance(100);
		expect(fixture.manager.get(id)?.budgetExhausted).toBe("idle_timeout");
		expect(fixture.manager.get(id)?.budgetSeconds).toBe(3);
	});

	it("partial tool updates, tool-call starts and empty assistant upserts never buy idle", async () => {
		const fixture = timedManager();
		await load(fixture);

		const record = await fixture.manager.spawn({ type: "general-purpose", prompt: "work", idle_timeout: 2 });
		const id = record.id;
		await settle(fixture.manager, 20);
		const startedAt = fixture.manager.get(id)?.budgetStartedAt;
		if (startedAt === undefined) throw new Error("budget clocks did not start");
		fixture.backend.emitFocus(id, [item("system", startedAt)]);

		for (let half = 1; half <= 3; half += 1) {
			await advance(500);
			fixture.backend.emitFocus(id, [
				{
					kind: "toolResult",
					id: "partial-tool",
					revision: half,
					partial: true,
					timestamp: startedAt + half * 500,
					result: { chunk: half },
				},
				{ kind: "toolCall", id: `call-${half}`, timestamp: startedAt + half * 500, toolName: "bash" },
				{
					kind: "assistant",
					id: "empty-upsert",
					revision: half,
					partial: true,
					timestamp: startedAt + half * 500,
					text: "",
				},
			]);
			fixture.backend.setStatus(id, { state: "running", turns: half, toolUses: half });
			await settle(fixture.manager, 10);
		}

		await advance(500);
		expect(fixture.manager.get(id)?.budgetExhausted).toBe("idle_timeout");
		expect(fixture.manager.get(id)?.budgetSeconds).toBe(2);
	});

	it("steers, user items and usage refreshes never reset the idle clock", async () => {
		const fixture = timedManager();
		await load(fixture);

		const record = await fixture.manager.spawn({ type: "general-purpose", prompt: "work", idle_timeout: 1 });
		const id = record.id;
		await settle(fixture.manager, 20);
		const startedAt = fixture.manager.get(id)?.budgetStartedAt;
		if (startedAt === undefined) throw new Error("budget clocks did not start");

		await advance(500);
		expect(await fixture.manager.steer(id, "pivot")).toBe(true);
		fixture.backend.emitFocus(id, [item("user", startedAt + 500), item("toolCall", startedAt + 500)]);
		fixture.backend.setStatus(id, { state: "running", turns: 4, toolUses: 9 });
		await settle(fixture.manager, 20);

		await advance(500);
		expect(fixture.manager.get(id)?.budgetExhausted).toBe("idle_timeout");
		expect(fixture.manager.get(id)?.budgetSeconds).toBe(1);
	});

	it("a child that ignores the abort is force-terminated after the bounded grace", async () => {
		const fixture = timedManager();
		await load(fixture);

		const record = await fixture.manager.spawn({ type: "general-purpose", prompt: "work", timeout: 1 });
		const id = record.id;
		await settle(fixture.manager, 20);
		await advance(1_000);
		expect(fixture.manager.get(id)?.status).toBe("running");
		expect(fixture.backend.stops).toHaveLength(1);

		// Bounded cooperative window: enforcement fires at expiry+2s.
		await advance(1_900);
		expect(fixture.backend.enforced).toHaveLength(0);
		await advance(100);
		expect(fixture.backend.enforced).toHaveLength(1);

		const settled = await fixture.manager.whenSettled(id);
		if (!settled) throw new Error("Missing settled run");
		expect(settled.status).toBe("stopped");
		expect(settled.budgetExhausted).toBe("timeout");
		expect(settled.budgetSeconds).toBe(1);
		expect(settled.recoveryError).toBeUndefined();
		expect(settled.handle).toBeUndefined();
		expect(fixture.store.registry).toEqual([]);
		expect(fixture.store.history[0]).toMatchObject({
			id,
			status: "stopped",
			budgetExhausted: "timeout",
			budgetSeconds: 1,
		});
	});

	it("enforcement failure stays visible: run active, receipt retained, no fake settlement", async () => {
		const fixture = timedManager();
		await load(fixture);
		fixture.backend.enforceTerminateError = new Error("owned group survived SIGTERM and SIGKILL");

		const record = await fixture.manager.spawn({ type: "general-purpose", prompt: "work", timeout: 1 });
		const id = record.id;
		await settle(fixture.manager, 20);
		await advance(3_000);

		expect(fixture.backend.enforced).toHaveLength(1);
		const record2 = fixture.manager.get(id);
		expect(record2?.status).toBe("running");
		expect(record2?.budgetExhausted).toBe("timeout");
		expect(record2?.budgetSeconds).toBe(1);
		expect(record2?.recoveryError).toMatch(/Budget enforcement failed: owned group survived/);
		expect(fixture.store.registry[0]).toMatchObject({ id, handle: { childId: "child-run-1" } });
		expect(fixture.store.history).toEqual([]);
	});

	it("settlement during the grace window skips enforcement entirely", async () => {
		const fixture = timedManager();
		await load(fixture);

		const record = await fixture.manager.spawn({ type: "general-purpose", prompt: "work", timeout: 1 });
		const id = record.id;
		await settle(fixture.manager, 20);
		await advance(1_000);
		fixture.backend.complete(id, "finished inside the grace window");
		await fixture.manager.whenSettled(id);
		await advance(5_000);

		expect(fixture.backend.enforced).toHaveLength(0);
		expect(fixture.manager.get(id)?.status).toBe("completed");
		expect(fixture.manager.get(id)?.budgetExhausted).toBeUndefined();
	});

	it("backends without the enforcement port keep cooperative-only semantics", async () => {
		const fixture = timedManager();
		await load(fixture);
		delete fixture.backend.enforceTerminate;

		const record = await fixture.manager.spawn({ type: "general-purpose", prompt: "work", timeout: 1 });
		const id = record.id;
		await settle(fixture.manager, 20);
		await advance(10_000);

		expect(fixture.backend.enforced).toHaveLength(0);
		expect(fixture.manager.get(id)?.status).toBe("running");
		expect(fixture.manager.get(id)?.budgetExhausted).toBe("timeout");
		expect(fixture.manager.get(id)?.budgetSeconds).toBe(1);
		expect(fixture.backend.stops).toHaveLength(1);

		fixture.backend.settleStopped(id);
		await fixture.manager.whenSettled(id);
		expect(fixture.manager.get(id)?.status).toBe("stopped");
	});

	it("enforcement also terminates a disconnected owned child and settles it as budget-stopped", async () => {
		const fixture = timedManager();
		await load(fixture);

		const record = await fixture.manager.spawn({ type: "general-purpose", prompt: "work", timeout: 1 });
		const id = record.id;
		await settle(fixture.manager, 20);
		// Verified connection loss: the child is unreachable for the abort.
		fixture.backend.setStatus(id, { state: "disconnected", detail: "Child control connection lost" });
		await settle(fixture.manager, 20);
		await advance(3_000);

		expect(fixture.backend.enforced).toHaveLength(1);
		const settled = await fixture.manager.whenSettled(id);
		if (!settled) throw new Error("Missing settled run");
		expect(settled.status).toBe("stopped");
		expect(settled.budgetExhausted).toBe("timeout");
	});

	it("simultaneous wall and idle expiry reports the wall budget", async () => {
		const fixture = timedManager();
		await load(fixture);

		const record = await fixture.manager.spawn({
			type: "general-purpose",
			prompt: "work",
			timeout: 2,
			idle_timeout: 2,
		});
		await settle(fixture.manager, 20);
		await advance(2_000);
		expect(fixture.manager.get(record.id)?.budgetExhausted).toBe("timeout");
		expect(fixture.manager.get(record.id)?.budgetSeconds).toBe(2);
	});

	it("enforces an expiry that happens while the launch is still in flight", async () => {
		const fixture = timedManager();
		await load(fixture);
		const { promise: launchGate, resolve: releaseLaunch } = Promise.withResolvers<void>();
		fixture.backend.launchGate = launchGate;

		const record = await fixture.manager.spawn({ type: "general-purpose", prompt: "work", timeout: 1 });
		const id = record.id;
		await settle(fixture.manager, 10);
		await advance(2_000);
		expect(fixture.manager.get(id)?.budgetExhausted).toBe("timeout");
		expect(fixture.backend.stops).toHaveLength(0);

		releaseLaunch();
		await settle(fixture.manager, 30);
		expect(fixture.backend.stops).toHaveLength(1);
		expect(fixture.manager.get(id)?.status).toBe("running");
		fixture.backend.settleStopped(id);
		await fixture.manager.whenSettled(id);
		expect(fixture.manager.get(id)?.status).toBe("stopped");
	});

	it("a completion racing the watchdog drops the budget annotation", async () => {
		const fixture = timedManager();
		await load(fixture);

		const record = await fixture.manager.spawn({ type: "general-purpose", prompt: "work", timeout: 1 });
		const id = record.id;
		await settle(fixture.manager, 20);
		await advance(1_000);
		fixture.backend.complete(id, "finished just in time");
		await fixture.manager.whenSettled(id);

		const settled = fixture.manager.get(id);
		expect(settled?.status).toBe("completed");
		expect(settled?.budgetExhausted).toBeUndefined();
		expect(settled?.budgetSeconds).toBeUndefined();
		expect(await fixture.manager.getResult(id)).not.toMatch(/Stopped by/);
	});

	it("watchdogs never survive settlement, release or dispose", async () => {
		const fixture = timedManager();
		await load(fixture);

		const settledRun = await fixture.manager.spawn({ type: "general-purpose", prompt: "work", timeout: 1 });
		fixture.backend.complete(settledRun.id, "done");
		await fixture.manager.whenSettled(settledRun.id);
		await advance(60_000);
		expect(fixture.backend.stops).toHaveLength(0);

		const releasedRun = await fixture.manager.spawn({ type: "general-purpose", prompt: "work", timeout: 1 });
		await settle(fixture.manager, 20);
		fixture.backend.complete(releasedRun.id, "done", "/tmp/sessions/released.jsonl");
		await fixture.manager.whenSettled(releasedRun.id);
		await fixture.manager.release(releasedRun.id);
		await advance(60_000);
		expect(fixture.backend.stops).toHaveLength(0);

		const disposedRun = await fixture.manager.spawn({ type: "general-purpose", prompt: "work", timeout: 3_600 });
		await settle(fixture.manager, 20);
		const stopsBeforeDispose = fixture.backend.stops.length;
		const disposing = fixture.manager.dispose();
		await settle(fixture.manager, 20);
		fixture.backend.settleStopped(disposedRun.id);
		await disposing;
		// dispose() itself aborts the active run; the budget watchdog must NOT
		// have fired (no budgetExhausted) and must not fire after disposal.
		expect(fixture.manager.get(disposedRun.id)?.budgetExhausted).toBeUndefined();
		expect(fixture.backend.stops.length).toBe(stopsBeforeDispose + 1);
		await advance(3_700_000);
		expect(fixture.backend.stops.length).toBe(stopsBeforeDispose + 1);
	});

	it("warm resume replays the frozen budgets with fresh clocks", async () => {
		const definition = [
			{
				sourcePath: "/fake/budgeted.md",
				frontmatter: { name: "budgeted", description: "definition budgets", timeout: 5 },
				body: "body",
				filenameStem: "budgeted",
			},
		] satisfies LoadedAgentFile[];
		const fixture = timedManager({ settingsOverrides: { defaultTimeout: 30 }, files: definition });
		await load(fixture);

		const original = await fixture.manager.spawn({ type: "budgeted", prompt: "work", timeout: 60 });
		await settle(fixture.manager, 20);
		fixture.backend.setStatus(original.id, { state: "stopped", sessionFile: "/tmp/sessions/warm.jsonl" });
		await fixture.manager.whenSettled(original.id);
		const resumeAt = clock + 500_000;
		await advance(500_000);

		const resumed = await fixture.manager.resume(original.id, "continue");
		await settle(fixture.manager, 20);
		// Frozen 60 wins over the (still loaded) definition 5 and settings 30.
		expect(resumed.budgetTimeout).toBe(60);
		expect(resumed.budgetIdleTimeout).toBe(0);
		// The pre-start clone carries only the frozen limits; the clocks live on
		// the actual run once it launches.
		const running = fixture.manager.get(resumed.id);
		expect(running?.budgetStartedAt).toBe(resumeAt);
		expect(running?.budgetLastOutputAt).toBe(resumeAt);
		expect(fixture.backend.launches.at(-1)?.runId).toBe(resumed.id);
	});

	it("cold resume preserves frozen unlimited budgets against changed settings", async () => {
		const first = timedManager();
		await load(first);
		const original = await spawnBg(first.manager);
		await settle(first.manager, 20);
		expect(first.manager.get(original.id)?.budgetTimeout).toBe(0);
		expect(first.manager.get(original.id)?.budgetIdleTimeout).toBe(0);
		first.backend.complete(original.id, "done", "/tmp/sessions/cold.jsonl");
		await first.manager.whenSettled(original.id);

		// A later session resolves budgets from defaultTimeout 999, but the cold
		// history row replays as explicitly unlimited.
		const later = makeManager({
			settingsOverrides: { defaultTimeout: 999, defaultIdleTimeout: 999 },
			idFactory: () => "cold-resumed-run",
			now: () => clock,
			store: first.store,
		});
		await load(later);

		const resumed = await later.manager.resume(original.id, "continue");
		await settle(later.manager, 20);
		expect(resumed.budgetTimeout).toBe(0);
		expect(resumed.budgetIdleTimeout).toBe(0);
		// Clocks live on the launched run, not on the pre-start clone.
		expect(later.manager.get(resumed.id)?.budgetStartedAt).toBe(clock);
	});

	it("resume-request overrides beat the frozen budgets", async () => {
		const fixture = timedManager({ settingsOverrides: { defaultTimeout: 30 } });
		await load(fixture);

		const original = await spawnBg(fixture.manager);
		await settle(fixture.manager, 20);
		fixture.backend.setStatus(original.id, { state: "stopped", sessionFile: "/tmp/sessions/override.jsonl" });
		await fixture.manager.whenSettled(original.id);

		const resumed = await fixture.manager.resume(original.id, "continue", { timeout: 7, idle_timeout: 3 });
		expect(resumed.budgetTimeout).toBe(7);
		expect(resumed.budgetIdleTimeout).toBe(3);
		await expect(fixture.manager.resume(original.id, "again", { timeout: 0 })).rejects.toThrow(/invalid timeout/);
	});
});
