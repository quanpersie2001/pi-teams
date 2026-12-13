import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentManager } from "../../extension-src/pi-teams/app/agent-manager.js";
import { AgentRegistry } from "../../extension-src/pi-teams/app/agent-registry.js";
import type { PersistedRegistryEntry } from "../../extension-src/pi-teams/app/run-registry.js";
import type { AgentBackendHandle, AgentLaunchInput } from "../../extension-src/pi-teams/domain/backend.js";
import type { ChildState } from "../../extension-src/pi-teams/domain/child-protocol.js";
import { sanitizeSettings } from "../../extension-src/pi-teams/domain/config.js";
import {
	type LauncherHandle,
	ProcessLaunchCleanupPendingError,
	type ProcessLauncher,
} from "../../extension-src/pi-teams/domain/process-launcher.js";
import type { ProcessResourceObservation } from "../../extension-src/pi-teams/domain/runtime-resource.js";
import { ChildRpcClient } from "../../extension-src/pi-teams/pi/child-rpc-client.js";
import { ProcessAgentExecutionBackend } from "../../extension-src/pi-teams/pi/process-backend.js";

const roots: string[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function harness(withObservations = false) {
	const cwd = mkdtempSync(join(tmpdir(), "viewer-cleanup-"));
	roots.push(cwd);
	const states = new Map<string, ChildState>();
	const connections = new Map<string, Set<(connected: boolean) => void>>();
	const liveWorkers = new Set<string>();
	const allocatedRuns = new Map<string, Set<string>>();
	const observations: ProcessResourceObservation[] = [];
	const partials = new Map<string, LauncherHandle>();
	let failViewer = true;
	let rejectExitObservation = false;
	let recover = false;
	let exitProof = false;
	let recoveryOverride: ((receipt: LauncherHandle) => LauncherHandle) | undefined;
	const diagnostic = vi.spyOn(console, "error").mockImplementation(() => {});
	const viewer: ProcessLauncher = {
		kind: "herdr",
		available: async () => true,
		launch: vi.fn(async (spec) => {
			const receipt: LauncherHandle = {
				kind: "herdr",
				childId: spec.childId,
				paneId: `pane-${spec.childId}`,
				terminalId: "fixture-terminal",
				socketPath: join(cwd, "unused-herdr.sock"),
				identity: { ownerToken: "fixture-only-never-log" },
			};
			partials.set(spec.childId, receipt);
			if (failViewer) throw new ProcessLaunchCleanupPendingError("Injected viewer start probe failure", {}, receipt);
			return { ...receipt, pid: 32_000, identity: { ...receipt.identity, startTime: "original-birth" } };
		}),
		alive: vi.fn(async () => true),
		cleanupExited: vi.fn(async () => exitProof),
		recoverForCleanup: vi.fn(async (receipt) => {
			if (recoveryOverride) return recoveryOverride(receipt);
			return recover
				? { ...receipt, pid: 32_000, identity: { ...receipt.identity, startTime: "original-birth" } }
				: undefined;
		}),
		terminate: vi.fn(async (handle) => {
			if (!handle.pid || !handle.identity?.startTime) throw new Error("Incomplete HerdR launcher handle");
		}),
	};
	const worker: ProcessLauncher = {
		kind: "headless",
		available: async () => true,
		async launch(spec) {
			const bootstrap = JSON.parse(readFileSync(spec.env.PI_TEAMS_BOOTSTRAP as string, "utf8")) as {
				childId: string;
				socketPath: string;
			};
			const pid = 40_000 + states.size;
			states.set(bootstrap.socketPath, {
				childId: bootstrap.childId,
				pid,
				execution: "idle",
				seq: 0,
				transcript: { items: [], cursor: 0, offset: 0, truncated: false },
			});
			liveWorkers.add(bootstrap.childId);
			return { kind: "headless", childId: spec.childId, pid };
		},
		alive: vi.fn(async (handle) => liveWorkers.has(handle.childId)),
		cleanupExited: vi.fn(async (handle) => !liveWorkers.has(handle.childId)),
		recoverForCleanup: vi.fn(async (handle) => (liveWorkers.has(handle.childId) ? handle : undefined)),
		terminate: vi.fn(async (handle) => {
			liveWorkers.delete(handle.childId);
		}),
	};
	const backend = new ProcessAgentExecutionBackend({
		launchers: [viewer, worker],
		launcherHint: "herdr",
		...(withObservations
			? {
					resourceLifecycle: {
						async prepare() {},
						async activate() {},
						async observe(_context, event) {
							if (rejectExitObservation && event.kind === "process-exited")
								throw new Error("Injected exit acknowledgment failure");
							observations.push(event);
						},
					},
				}
			: {}),
	});
	vi.spyOn(backend, "prepareModel").mockResolvedValue({ model: "fixture/model" });
	function state(client: ChildRpcClient): ChildState {
		const socket = (client as unknown as { socketPath: string }).socketPath;
		const snapshot = states.get(socket);
		if (!snapshot) throw new Error("Missing fake worker state");
		return snapshot;
	}
	vi.spyOn(ChildRpcClient.prototype, "connect").mockImplementation(async function (this: ChildRpcClient) {
		const snapshot = state(this);
		if (!liveWorkers.has(snapshot.childId)) throw new Error("Fixture worker exited");
		return structuredClone(snapshot);
	});
	vi.spyOn(ChildRpcClient.prototype, "subscribeConnection").mockImplementation(function (
		this: ChildRpcClient,
		listener,
	) {
		const socket = (this as unknown as { socketPath: string }).socketPath;
		const listeners = connections.get(socket) ?? new Set<(connected: boolean) => void>();
		listeners.add(listener);
		connections.set(socket, listeners);
		return () => {
			listeners.delete(listener);
		};
	});
	const readState = vi.spyOn(ChildRpcClient.prototype, "state").mockImplementation(async function (
		this: ChildRpcClient,
	) {
		return structuredClone(state(this));
	});
	vi.spyOn(ChildRpcClient.prototype, "prompt").mockImplementation(async function (this: ChildRpcClient, runId) {
		const snapshot = state(this);
		snapshot.execution = "running";
		snapshot.currentRunId = runId;
		const runs = allocatedRuns.get(snapshot.childId) ?? new Set<string>();
		runs.add(runId);
		allocatedRuns.set(snapshot.childId, runs);
	});
	const quiesce = vi.spyOn(ChildRpcClient.prototype, "quiesceRunIndex").mockImplementation(async function (
		this: ChildRpcClient,
	) {
		const snapshot = state(this);
		return {
			version: 1,
			childId: snapshot.childId,
			pid: snapshot.pid,
			finalSeq: snapshot.seq,
			state: "complete",
			runIds: [...(allocatedRuns.get(snapshot.childId) ?? [])].sort(),
		};
	});
	function input(runId: string): AgentLaunchInput {
		return {
			runId,
			type: "viewer-test",
			description: "viewer fixture",
			prompt: "fixture",
			systemPrompt: "fixture",
			promptMode: "append",
			cwd,
			configCwd: cwd,
			background: true,
		};
	}
	function idle(handle: AgentBackendHandle) {
		const receipt = backend.serializeHandle(handle);
		const snapshot = receipt && states.get(receipt.socketPath);
		if (!snapshot) throw new Error("No retained worker");
		snapshot.execution = "idle";
	}
	return {
		backend,
		refuseExitAcknowledgment: () => {
			rejectExitObservation = true;
		},
		allowExitAcknowledgment: () => {
			rejectExitObservation = false;
		},
		loseWorker(handle: AgentBackendHandle) {
			const receipt = backend.serializeHandle(handle);
			if (!receipt) throw new Error("Missing original worker");
			liveWorkers.delete(receipt.childId);
			for (const listener of [...(connections.get(receipt.socketPath) ?? [])]) listener(false);
		},
		async complete(handle: AgentBackendHandle) {
			const receipt = backend.serializeHandle(handle);
			const snapshot = receipt && states.get(receipt.socketPath);
			if (!snapshot) throw new Error("Missing original worker snapshot");
			snapshot.execution = "idle";
			snapshot.lastOutcome = { runId: handle.handle, status: "completed", result: "preserved-native" };
			await backend.status(handle);
		},
		observations,
		quiesce,
		viewer,
		worker,
		diagnostic,
		readState,
		partials,
		liveWorkers,
		input,
		idle,
		allowRecovery: () => {
			recover = true;
		},
		allowExitProof: () => {
			exitProof = true;
		},
		successfulViewer: () => {
			failViewer = false;
		},
		overrideRecovery: (value: (receipt: LauncherHandle) => LauncherHandle) => {
			recoveryOverride = value;
		},
	};
}

describe("partial viewer ownership and worker independence", () => {
	it("keeps failed presentation unavailable and durable without rejecting worker admission or spamming refresh", async () => {
		const h = harness();
		const handle = await h.backend.launch(h.input("first"));
		const receipt = h.backend.serializeHandle(handle);
		expect(receipt?.viewer).toEqual(h.partials.get(`${receipt?.childId}-viewer`));
		expect(h.backend.hasViewer(handle)).toBe(false);
		const available: boolean[] = [];
		h.backend.subscribePresentation(handle, (value) => available.push(value));
		expect(await h.backend.attach(handle)).toBe(false);
		for (let i = 0; i < 4; i++) await h.backend.status(handle);
		h.idle(handle);
		h.backend.setPresentationActive(false);
		for (let i = 0; i < 4; i++) await h.backend.status(handle);
		expect(h.viewer.launch).toHaveBeenCalledTimes(1);
		expect(h.viewer.terminate).not.toHaveBeenCalled();
		expect(h.viewer.recoverForCleanup).not.toHaveBeenCalled();
		expect(available).toEqual([false]);
		expect(h.diagnostic).toHaveBeenCalledTimes(1);
		expect(JSON.stringify(h.diagnostic.mock.calls)).not.toContain("fixture-only-never-log");
		expect(existsSync(join(receipt?.runDir ?? "", "terminal-bootstrap.json"))).toBe(true);
		expect(h.liveWorkers.size).toBe(1);
	});

	it("does not block another child or retained assignment after a viewer launch failure", async () => {
		const h = harness();
		const first = await h.backend.launch(h.input("first"));
		h.successfulViewer();
		const second = await h.backend.launch(h.input("second"));
		expect(h.backend.hasViewer(second)).toBe(true);
		h.idle(first);
		await h.backend.status(first);
		const assigned = await h.backend.assign(first, { runId: "retained", prompt: "next" });
		expect((await h.backend.status(assigned)).state).toBe("running");
		expect(h.backend.serializeHandle(first)?.viewer).toEqual(h.backend.serializeHandle(assigned)?.viewer);
		expect(h.liveWorkers.size).toBe(2);
	});

	it("terminates the verified worker but refuses aggregate disposal until partial viewer recovery succeeds", async () => {
		const h = harness();
		const handle = await h.backend.launch(h.input("first"));
		const original = h.backend.serializeHandle(handle);
		h.idle(handle);
		await expect(h.backend.dispose(handle)).rejects.toThrow("Viewer cleanup remains unverified");
		expect(h.worker.terminate).toHaveBeenCalledTimes(1);
		expect(h.liveWorkers.size).toBe(0);
		expect(h.viewer.terminate).not.toHaveBeenCalled();
		expect(h.backend.serializeHandle(handle)?.viewer).toEqual(original?.viewer);
		expect(() => h.backend.forgetRuns([handle.handle])).toThrow("unresolved");
		const reads = h.readState.mock.calls.length;
		await expect(h.backend.steer(handle, "no")).rejects.toThrow("exited");
		h.allowRecovery();
		await h.backend.dispose(handle);
		expect(h.readState.mock.calls.length).toBe(reads);
		expect(h.worker.terminate).toHaveBeenCalledTimes(1);
		expect(h.viewer.terminate).toHaveBeenCalledTimes(1);
		expect(h.viewer.terminate).toHaveBeenCalledWith(expect.objectContaining({ pid: 32_000 }));
		expect(h.backend.serializeHandle(handle)).toBeUndefined();
		expect(existsSync(join(original?.runDir ?? "", "terminal-bootstrap.json"))).toBe(false);
		expect(h.backend.forgetRuns([handle.handle])).toBe(1);
	});

	it("enforces worker termination without RPC or claiming viewer disposal, and preserves its receipt for retry", async () => {
		const h = harness();
		const handle = await h.backend.launch(h.input("first"));
		const reads = h.readState.mock.calls.length;
		const original = h.backend.serializeHandle(handle);
		const status = await h.backend.enforceTerminate(handle, 0);
		expect(status).toMatchObject({
			processExited: true,
			state: "stopped",
			detail: expect.stringContaining("unverified"),
		});
		expect(h.liveWorkers.size).toBe(0);
		expect(h.readState.mock.calls.length).toBe(reads);
		expect(h.backend.serializeHandle(handle)?.viewer).toEqual(original?.viewer);
		await expect(h.backend.dispose(handle)).rejects.toThrow("unverified");
		h.allowExitProof();
		await h.backend.dispose(handle);
		expect(h.worker.terminate).toHaveBeenCalledTimes(1);
		expect(h.viewer.terminate).not.toHaveBeenCalled();
		expect(h.backend.serializeHandle(handle)).toBeUndefined();
	});

	it.each(["child", "kind"])("does not signal a recovered viewer with a different %s", async (field) => {
		const h = harness();
		const handle = await h.backend.launch(h.input("first"));
		h.idle(handle);
		h.overrideRecovery((receipt) => ({
			...receipt,
			pid: 32_000,
			...(field === "child" ? { childId: "foreign-viewer" } : { kind: "tmux" as const }),
		}));
		await expect(h.backend.dispose(handle)).rejects.toThrow("unverified");
		expect(h.viewer.terminate).not.toHaveBeenCalled();
		expect(h.backend.serializeHandle(handle)?.viewer).toBeDefined();
	});

	it("does not treat the absence of a recovery port as permission to terminate a partial viewer", async () => {
		const h = harness();
		delete h.viewer.recoverForCleanup;
		const handle = await h.backend.launch(h.input("first"));
		h.idle(handle);
		await expect(h.backend.dispose(handle)).rejects.toThrow("unverified");
		expect(h.viewer.terminate).not.toHaveBeenCalled();
		h.allowExitProof();
		await h.backend.dispose(handle);
	});

	it("retains verified provenance when a formerly live viewer cannot be closed, and retries it without a recovery port", async () => {
		const h = harness();
		h.successfulViewer();
		delete h.viewer.recoverForCleanup;
		const handle = await h.backend.launch(h.input("first"));
		expect(h.backend.hasViewer(handle)).toBe(true);
		vi.mocked(h.viewer.terminate).mockRejectedValueOnce(new Error("injected temporary pane transport failure"));
		h.idle(handle);
		await h.backend.status(handle);
		expect(h.backend.hasViewer(handle)).toBe(false);
		await h.backend.dispose(handle);
		expect(h.viewer.terminate).toHaveBeenCalledTimes(2);
		expect(h.backend.serializeHandle(handle)).toBeUndefined();
	});
	it("preserves native index/process proof separately from unresolved presentation disposal", async () => {
		const h = harness(true);
		const handle = await h.backend.launch(h.input("native-observed"));
		h.idle(handle);
		await expect(h.backend.dispose(handle)).rejects.toThrow("unverified");
		expect(h.observations.filter((event) => event.kind === "process-exited")).toHaveLength(1);
		expect(h.observations.find((event) => event.kind === "run-index-closed")).toMatchObject({
			closure: { state: "complete", runIds: ["native-observed"] },
			producerProof: "child-quiesced-v1",
		});
		expect(h.backend.serializeHandle(handle)?.viewer).toBeDefined();
		expect(() => h.backend.forgetRuns([handle.handle])).toThrow("unresolved");
		h.allowRecovery();
		await h.backend.dispose(handle);
		expect(h.quiesce).toHaveBeenCalledTimes(1);
		expect(h.observations.filter((event) => event.kind === "process-exited")).toHaveLength(1);
	});

	it("keeps forced native inventory incomplete and performs no child RPC while a viewer is unresolved", async () => {
		const h = harness(true);
		const handle = await h.backend.launch(h.input("native-forced"));
		const reads = h.readState.mock.calls.length;
		await h.backend.enforceTerminate(handle, 0);
		expect(h.readState.mock.calls.length).toBe(reads);
		expect(h.quiesce).not.toHaveBeenCalled();
		expect(h.observations.find((event) => event.kind === "run-index-closed")).toMatchObject({
			closure: { state: "incomplete" },
		});
		expect(h.backend.serializeHandle(handle)?.viewer).toBeDefined();
		h.allowExitProof();
		await h.backend.dispose(handle);
	});

	it("terminates a recovered persisted worker independently, but retains the serialized viewer until proof returns", async () => {
		const h = harness();
		const handle = await h.backend.launch(h.input("persisted"));
		const receipt = h.backend.serializeHandle(handle);
		if (!receipt) throw new Error("Missing original receipt");
		const copy = structuredClone(receipt);
		const recovery = new ProcessAgentExecutionBackend({ launchers: [h.viewer, h.worker] });
		await expect(recovery.disposePersisted(copy)).resolves.toBe(false);
		expect(h.liveWorkers.size).toBe(0);
		expect(copy).toEqual(receipt);
		expect(h.viewer.terminate).not.toHaveBeenCalled();
		h.allowRecovery();
		await expect(recovery.disposePersisted(copy)).resolves.toBe(true);
		expect(h.viewer.terminate).toHaveBeenCalledTimes(1);
		expect(copy).toEqual(receipt);
	});

	it("waits for an in-flight viewer launch before releasing its receipt, without delaying worker enforcement", async () => {
		const h = harness();
		h.successfulViewer();
		const handle = await h.backend.launch(h.input("race-first"));
		h.idle(handle);
		await h.backend.status(handle);
		const opened = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		vi.mocked(h.viewer.launch).mockImplementationOnce(async (spec) => {
			opened.resolve();
			await finish.promise;
			throw new ProcessLaunchCleanupPendingError(
				"Injected late viewer failure",
				{},
				{ kind: "herdr", childId: spec.childId },
			);
		});
		const assignment = h.backend.assign(handle, { runId: "race-next", prompt: "fixture" });
		await opened.promise;
		const enforcement = h.backend.enforceTerminate(handle, 0);
		await vi.waitFor(() => expect(h.liveWorkers.size).toBe(0));
		finish.resolve();
		const assigned = await assignment;
		await enforcement;
		expect(h.backend.hasViewer(assigned)).toBe(false);
		expect(h.backend.serializeHandle(assigned)?.viewer).toEqual({
			kind: "herdr",
			childId: expect.stringContaining("-viewer"),
		});
		await expect(h.backend.dispose(assigned)).rejects.toThrow("unverified");
		h.allowExitProof();
		await h.backend.dispose(assigned);
	});
	it("does not let a verified viewer's transport failure prevent budget worker termination", async () => {
		const h = harness();
		h.successfulViewer();
		const handle = await h.backend.launch(h.input("verified-viewer-force"));
		vi.mocked(h.viewer.terminate).mockRejectedValueOnce(new Error("Injected viewer transport loss"));
		const status = await h.backend.enforceTerminate(handle, 0);
		expect(status).toMatchObject({ processExited: true, detail: expect.stringContaining("unverified") });
		expect(status.childExited).toBeUndefined();
		expect(h.liveWorkers.size).toBe(0);
		expect(h.backend.hasViewer(handle)).toBe(false);
		expect(h.backend.serializeHandle(handle)?.viewer).toBeDefined();
		await h.backend.dispose(handle);
		expect(h.backend.serializeHandle(handle)).toBeUndefined();
	});
	it.each([
		[undefined, false],
		["owner", false],
		["owner", true],
	] as const)(
		"manager retains aggregate cleanup ownership after worker exit (name: %s, ACK refused: %s)",
		async (name, refuseAck) => {
			const h = harness(refuseAck);
			const config = sanitizeSettings({ rememberAgents: true, backgroundByDefault: true });
			const registry = new AgentRegistry({ sources: [], loader: async () => [], settings: config });
			await registry.load();
			let rows: readonly PersistedRegistryEntry[] = [];
			const manager = new AgentManager({
				registry,
				settings: config,
				backends: [h.backend],
				cwd: h.input("x").cwd,
				configCwd: h.input("x").cwd,
				getSessionId: () => "fixture-sdk",
				teardownGraceMs: 0,
				registryStore: {
					readRegistry: () => [...rows],
					writeRegistry: (entries) => {
						rows = structuredClone(entries);
					},
					readHistory: () => [],
					recordCompleted() {},
				},
			});
			const shutdownObserver = vi.fn();
			manager.registerTeammateShutdownObserver(shutdownObserver);
			try {
				const run = await manager.spawn({
					type: "general-purpose",
					prompt: "fixture",
					run_in_background: true,
					...(name ? { name } : {}),
				});
				await vi.waitFor(() => expect(manager.get(run.id)?.status).toBe("running"));
				const handle = { kind: "process" as const, handle: run.id };
				const original = h.backend.serializeHandle(handle);
				if (refuseAck) h.refuseExitAcknowledgment();
				const result = await h.backend.enforceTerminate(handle, 0);
				await manager.whenSettled(run.id);
				await vi.waitFor(() => expect(manager.get(run.id)?.recoveryError).toContain("receipt retained"));
				expect(result.processExited).toBe(true);
				expect(result.childExited).toBeUndefined();
				expect(h.liveWorkers.size).toBe(0);
				expect(manager.hasLiveFocus(run.id)).toBe(false);
				const readFocus = vi.spyOn(h.backend, "readFocusState");
				await manager.readFocusState(run.id);
				expect(readFocus).not.toHaveBeenCalled();
				expect(manager.get(run.id)?.handle).toBeDefined();
				expect(rows).toEqual(
					expect.arrayContaining([
						expect.objectContaining({ id: run.id, handle: expect.objectContaining({ viewer: original?.viewer }) }),
					]),
				);
				await expect(manager.release(run.id)).rejects.toThrow(refuseAck ? "process-exited" : "unverified");
				if (name) {
					await expect(manager.shutdownTeammate(name)).rejects.toThrow(refuseAck ? "process-exited" : "unverified");
					expect(manager.teammateStatus(name)?.availability).toBe("unavailable");
				}
				expect(shutdownObserver).not.toHaveBeenCalled();
				expect(h.backend.serializeHandle(handle)?.viewer).toEqual(original?.viewer);
				h.allowExitAcknowledgment();
				h.allowRecovery();
				if (name) {
					await expect(manager.shutdownTeammate(name)).resolves.toBe(true);
					expect(shutdownObserver).toHaveBeenCalledTimes(1);
				} else await manager.release(run.id);
				expect(manager.get(run.id)?.handle).toBeUndefined();
				expect(h.backend.serializeHandle(handle)).toBeUndefined();
				expect(rows).toEqual([]);
			} finally {
				h.allowExitAcknowledgment();
				h.allowRecovery();
				await manager.dispose();
			}
		},
	);

	it.each(["absent", "foreign-child", "foreign-kind"])(
		"cold viewer cleanup refuses %s recovery without signaling",
		async (mode) => {
			const h = harness();
			if (mode === "absent") delete h.viewer.recoverForCleanup;
			else
				h.overrideRecovery((receipt) => ({
					...receipt,
					identity: { ...receipt.identity, startTime: "original-birth" },
					pid: 32_000,
					...(mode === "foreign-child" ? { childId: "foreign-viewer" } : { kind: "tmux" as const }),
				}));
			const handle = await h.backend.launch(h.input("cold-guard"));
			const original = h.backend.serializeHandle(handle);
			if (!original) throw new Error("Missing cold receipt");
			const copy = structuredClone(original);
			const recovery = new ProcessAgentExecutionBackend({ launchers: [h.worker, h.viewer] });
			await expect(recovery.disposePersisted(copy)).resolves.toBe(false);
			expect(h.liveWorkers.size).toBe(0);
			expect(h.viewer.terminate).not.toHaveBeenCalled();
			expect(copy).toEqual(original);
			h.allowExitProof();
			await expect(recovery.disposePersisted(copy)).resolves.toBe(true);
			expect(h.viewer.terminate).not.toHaveBeenCalled();
		},
	);
	it.each([false, true])(
		"reports reconnect-detected exit with a pending viewer (already settled: %s)",
		async (settled) => {
			vi.useFakeTimers();
			const h = harness(true);
			const handle = await h.backend.launch(h.input("spontaneous-exit"));
			if (settled) await h.complete(handle);
			const original = h.backend.serializeHandle(handle);
			const listener = vi.fn();
			h.backend.subscribe(handle, listener);
			h.loseWorker(handle);
			await vi.advanceTimersByTimeAsync(500);
			expect(listener).toHaveBeenLastCalledWith(
				expect.objectContaining(
					settled
						? { state: "completed", result: "preserved-native", processExited: true }
						: { state: "failed", outcomeUnavailable: true, processExited: true },
				),
			);
			const status = await h.backend.status(handle);
			expect(status.childExited).toBeUndefined();
			expect(status.processExited).toBe(true);
			expect(h.backend.serializeHandle(handle)?.viewer).toEqual(original?.viewer);
			expect(() => h.backend.forgetRuns([handle.handle])).toThrow("unresolved");
			const connections = vi.mocked(ChildRpcClient.prototype.connect).mock.calls.length;
			await vi.advanceTimersByTimeAsync(2_000);
			expect(vi.mocked(ChildRpcClient.prototype.connect).mock.calls.length).toBe(connections);
			expect(h.worker.terminate).not.toHaveBeenCalled();
			await expect(h.backend.dispose(handle)).rejects.toThrow("unverified");
			h.allowRecovery();
			await h.backend.dispose(handle);
			expect(h.backend.serializeHandle(handle)).toBeUndefined();
		},
	);
	it("reports physical reconnect loss while original exit acknowledgment remains pending", async () => {
		vi.useFakeTimers();
		const h = harness(true);
		const handle = await h.backend.launch(h.input("pending-exit-ack"));
		h.refuseExitAcknowledgment();
		h.allowRecovery();
		h.loseWorker(handle);
		await vi.advanceTimersByTimeAsync(500);
		expect(await h.backend.status(handle)).toMatchObject({ state: "failed", processExited: true });
		expect((await h.backend.status(handle)).childExited).toBeUndefined();
		expect(h.observations.filter((event) => event.kind === "process-exited")).toHaveLength(0);
		expect(h.backend.serializeHandle(handle)).toBeDefined();
		await expect(h.backend.dispose(handle)).rejects.toThrow("process-exited");
		h.allowExitAcknowledgment();
		await h.backend.dispose(handle);
		expect(h.observations.filter((event) => event.kind === "process-exited")).toHaveLength(1);
		expect(h.backend.serializeHandle(handle)).toBeUndefined();
	});
});
