import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isSerializableBackendHandle } from "../../extension-src/pi-teams/app/run-registry.js";
import { AgentLaunchCleanupPendingError, type AgentLaunchInput } from "../../extension-src/pi-teams/domain/backend.js";
import {
	type ChildEvent,
	ChildProtocolError,
	type ChildState,
} from "../../extension-src/pi-teams/domain/child-protocol.js";
import {
	type ChildLaunchSpec,
	type LauncherHandle,
	ProcessLaunchCleanupPendingError,
	type ProcessLauncher,
} from "../../extension-src/pi-teams/domain/process-launcher.js";
import type {
	ProcessResourceLifecycle,
	ProcessResourceLifecycleContext,
	ProcessResourceObservation,
} from "../../extension-src/pi-teams/domain/runtime-resource.js";
import { ChildRpcClient } from "../../extension-src/pi-teams/pi/child-rpc-client.js";
import { ProcessAgentExecutionBackend } from "../../extension-src/pi-teams/pi/process-backend.js";

const roots: string[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((resolvePromise, rejectPromise) => {
		resolve = resolvePromise;
		reject = rejectPromise;
	});
	return { promise, resolve, reject };
}

interface FakeChildAllocationLog {
	childId: string;
	pid: number;
	seq: number;
	runIds: Set<string>;
}
interface ResourceHarness {
	backend: ProcessAgentExecutionBackend;
	cwd: string;
	launcher: ProcessLauncher;
	launches: ChildLaunchSpec[];
	childLogs: Map<string, FakeChildAllocationLog>;
}

function resourceHarness(resourceLifecycle?: ProcessResourceLifecycle): ResourceHarness {
	const root = mkdtempSync(join(tmpdir(), "backend-resource-lifecycle-"));
	roots.push(root);
	const cwd = join(root, "project");
	mkdirSync(cwd);
	const states = new Map<string, ChildState>();
	const childLogs = new Map<string, FakeChildAllocationLog>();
	const launches: ChildLaunchSpec[] = [];
	let pid = 24_000;
	const capturedObserve = resourceLifecycle?.observe;
	const fixtureLifecycle: ProcessResourceLifecycle | undefined = resourceLifecycle
		? {
				prepare(context) {
					childLogs.set(context.childId, {
						childId: context.childId,
						pid: 0,
						seq: 0,
						runIds: new Set([context.runId]),
					});
					return resourceLifecycle.prepare(context);
				},
				activate: (context) => resourceLifecycle.activate(context),
				...(capturedObserve
					? {
							observe(context, event) {
								return capturedObserve.call(resourceLifecycle, context, event);
							},
						}
					: {}),
			}
		: undefined;
	const launcher: ProcessLauncher = {
		kind: "headless",
		available: vi.fn(async () => true),
		async launch(spec) {
			launches.push(spec);
			const bootstrap = JSON.parse(readFileSync(spec.env.PI_TEAMS_BOOTSTRAP as string, "utf8")) as {
				childId: string;
				socketPath: string;
			};
			const childPid = pid++;
			states.set(bootstrap.socketPath, {
				childId: bootstrap.childId,
				pid: childPid,
				execution: "idle",
				transcript: { items: [], cursor: 0, offset: 0, truncated: false },
				seq: 0,
			});
			const log = childLogs.get(bootstrap.childId);
			if (log) log.pid = childPid;
			return { kind: "headless", childId: spec.childId, pid: childPid };
		},
		alive: vi.fn(async () => true),
		cleanupExited: vi.fn(async () => false),
		terminate: vi.fn(async () => {}),
	};
	const backend = new ProcessAgentExecutionBackend({
		launchers: [launcher],
		connectTimeoutMs: 100,
		...(fixtureLifecycle !== undefined ? { resourceLifecycle: fixtureLifecycle } : {}),
	});
	vi.spyOn(backend, "prepareModel").mockResolvedValue({ model: "fixture/model" });
	vi.spyOn(ChildRpcClient.prototype, "connect").mockImplementation(function (this: ChildRpcClient) {
		const socketPath = (this as unknown as { socketPath: string }).socketPath;
		const state = states.get(socketPath);
		if (!state) return Promise.reject(new Error("missing fixture child state"));
		return Promise.resolve(structuredClone(state));
	});
	vi.spyOn(ChildRpcClient.prototype, "state").mockImplementation(async function (this: ChildRpcClient) {
		const socketPath = (this as unknown as { socketPath: string }).socketPath;
		const state = states.get(socketPath);
		if (!state) throw new Error("missing fixture child state");
		return structuredClone(state);
	});
	vi.spyOn(ChildRpcClient.prototype, "prompt").mockImplementation(async function (this: ChildRpcClient, runId) {
		const socketPath = (this as unknown as { socketPath: string }).socketPath;
		const state = states.get(socketPath);
		if (state) childLogs.get(state.childId)?.runIds.add(runId);
	});
	fakeChildLogsByBackend.set(backend, childLogs);
	vi.spyOn(ChildRpcClient.prototype, "quiesceRunIndex").mockImplementation(async function (this: ChildRpcClient) {
		const socketPath = (this as unknown as { socketPath: string }).socketPath;
		const state = states.get(socketPath);
		const log = state && childLogs.get(state.childId);
		if (!state || !log) throw new Error("missing independent fake child allocation log");
		return {
			version: 1,
			childId: log.childId,
			pid: log.pid,
			finalSeq: log.seq,
			state: "complete",
			runIds: [...log.runIds].sort(),
		};
	});
	return { backend, cwd, launcher, launches, childLogs };
}

function launchInput(runId: string, cwd: string): AgentLaunchInput {
	return {
		runId,
		type: "resource-lifecycle-test",
		description: "private resource lifecycle fixture",
		prompt: "DO NOT EXPOSE THIS PROMPT",
		systemPrompt: "private bootstrap text",
		promptMode: "append",
		cwd,
		configCwd: cwd,
		background: true,
		team: {
			teamDir: join(cwd, ".pi", "teams", "team"),
			teamKey: "private-team-key",
			teammateName: "worker",
			membershipId: "membership-incarnation-7",
		},
	};
}

function expectAllowlistedContext(context: ProcessResourceLifecycleContext, runId: string): void {
	expect(Object.keys(context).sort()).toEqual(["childId", "membershipId", "runDir", "runId", "sessionDir"]);
	expect(context).toMatchObject({ runId, membershipId: "membership-incarnation-7" });
	expect(JSON.stringify(context)).not.toContain("DO NOT EXPOSE THIS PROMPT");
	expect(JSON.stringify(context)).not.toContain("private-team-key");
}

interface ResourceRunInternals {
	child?: { bootstrap: { childId: string }; client: ChildRpcClient };
	history?: { transcriptKey: string };
	status?: { childExited?: boolean };
}
interface ResourceObservationInternals {
	pending: { runId: string }[];
	pendingNotifications: Set<string>;
	indexedRunIds: Set<string>;
	overflowed: boolean;
	closed: boolean;
	expectedRunIds: Set<string>;
	lastObservedSeq: number;
	indexFault?: string;
}
interface ResourceBackendInternals {
	runs: Map<string, ResourceRunInternals>;
	children: Map<string, unknown>;
	resourceObservationStates: Map<string, ResourceObservationInternals>;
}
const fakeChildLogsByBackend = new WeakMap<ProcessAgentExecutionBackend, Map<string, FakeChildAllocationLog>>();

function resourceInternals(backend: ProcessAgentExecutionBackend): ResourceBackendInternals {
	return backend as unknown as ResourceBackendInternals;
}

function emitMailboxAssignment(
	backend: ProcessAgentExecutionBackend,
	handle: { handle: string },
	runId: string,
	seq?: number,
): void {
	const child = resourceInternals(backend).runs.get(handle.handle)?.child;
	if (!child) throw new Error(`No attached child for ${handle.handle}`);
	const listeners = (child.client as unknown as { listeners: Set<(event: ChildEvent) => void> }).listeners;
	const log = fakeChildLogsByBackend.get(backend)?.get(child.bootstrap.childId);
	if (log) {
		log.runIds.add(runId);
		log.seq = seq ?? log.seq + 1;
	}
	const event: ChildEvent = {
		type: "event",
		seq:
			log?.seq ??
			seq ??
			(resourceInternals(backend).resourceObservationStates.get(child.bootstrap.childId)?.lastObservedSeq ?? 0) + 1,
		childId: child.bootstrap.childId,
		event: "mailbox_assignment",
		payload: { runId },
	};
	for (const listener of [...listeners]) listener(event);
}

function childIdFor(backend: ProcessAgentExecutionBackend, handle: { handle: string }): string {
	const child = resourceInternals(backend).runs.get(handle.handle)?.child;
	if (!child) throw new Error(`No attached child for ${handle.handle}`);
	return child.bootstrap.childId;
}

describe("process backend private-resource lifecycle", () => {
	it("closes the exact original, retained and mailbox set before process exit", async () => {
		const events: ProcessResourceObservation[] = [];
		const harness = resourceHarness({
			prepare: async () => {},
			activate: async () => {},
			observe: async (_context, event) => {
				events.push(event);
			},
		});
		const first = await harness.backend.launch(launchInput("final-original", harness.cwd));
		const next = await harness.backend.assign(first, { runId: "final-retained", prompt: "next" });
		harness.backend.subscribeAssignments(next, () => {});
		emitMailboxAssignment(harness.backend, next, "final-mailbox");
		const childId = childIdFor(harness.backend, next);
		await harness.backend.flushResourceObservations(childId);
		await harness.backend.dispose(next);
		expect([...(harness.childLogs.get(childId)?.runIds ?? [])].sort()).toEqual([
			"final-mailbox",
			"final-original",
			"final-retained",
		]);
		expect(events.map((event) => event.kind)).toEqual(["run-index", "run-index", "run-index-closed", "process-exited"]);
		expect(events[2]).toEqual({
			kind: "run-index-closed",
			closure: {
				state: "complete",
				runIds: ["final-mailbox", "final-original", "final-retained"],
				closedAt: expect.any(Number),
			},
			producerProof: "child-quiesced-v1",
		});
		expect(Object.isFrozen(events[2])).toBe(true);
		if (events[2]?.kind !== "run-index-closed") throw new Error("Missing closure");
		expect(Object.isFrozen(events[2].closure)).toBe(true);
		if (events[2].closure.state !== "complete") throw new Error("Missing complete set");
		expect(Object.isFrozen(events[2].closure.runIds)).toBe(true);
	});

	it.each(["unsupported", "timeout", "invalid", "overflow", "pid-mismatch", "extra-child-id"] as const)(
		"fails closed when child finality is %s",
		async (failure) => {
			const events: ProcessResourceObservation[] = [];
			const harness = resourceHarness({
				prepare: async () => {},
				activate: async () => {},
				observe: async (_context, event) => {
					events.push(event);
				},
			});
			const handle = await harness.backend.launch(launchInput(`finality-${failure}`, harness.cwd));
			const childId = childIdFor(harness.backend, handle);
			const log = harness.childLogs.get(childId);
			if (!log) throw new Error("Missing independent fake child log");
			const barrier = vi.mocked(ChildRpcClient.prototype.quiesceRunIndex);
			barrier.mockImplementationOnce(async function (this: ChildRpcClient) {
				if (failure === "unsupported") throw new ChildProtocolError("unsupported_method", "unsupported");
				if (failure === "timeout") throw new ChildProtocolError("timeout", "deadline");
				if (failure === "extra-child-id") log.runIds.add("unseen-child-run");
				if (failure === "overflow")
					return {
						version: 1,
						childId,
						pid: log.pid,
						finalSeq: log.seq,
						state: "incomplete",
						runIds: [...log.runIds].sort(),
						reason: "run-id-capacity",
					};
				return {
					version: 1,
					childId,
					pid: failure === "pid-mismatch" ? log.pid + 1 : log.pid,
					finalSeq: log.seq,
					state: "complete",
					runIds: failure === "invalid" ? [...log.runIds, ...log.runIds].sort() : [...log.runIds].sort(),
				};
			});

			await harness.backend.dispose(handle);

			const closure = events.find((event) => event.kind === "run-index-closed");
			expect(closure).toMatchObject({
				kind: "run-index-closed",
				closure: { state: "incomplete" },
			});
			if (closure?.kind !== "run-index-closed") throw new Error("Missing final index event");
			expect(closure.producerProof).toBeUndefined();
			if (failure === "extra-child-id")
				expect(resourceInternals(harness.backend).runs.has("unseen-child-run")).toBe(false);
			expect(barrier).toHaveBeenCalledTimes(1);
		},
	);

	it("does not lose a delayed mailbox frame across the fence/listener boundary", async () => {
		const events: ProcessResourceObservation[] = [];
		const harness = resourceHarness({
			prepare: async () => {},
			activate: async () => {},
			observe: async (_context, event) => {
				events.push(event);
			},
		});
		const handle = await harness.backend.launch(launchInput("delayed-mailbox", harness.cwd));
		const childId = childIdFor(harness.backend, handle);
		const child = resourceInternals(harness.backend).runs.get(handle.handle)?.child;
		const log = harness.childLogs.get(childId);
		if (!child || !log) throw new Error("Missing independent child fixture");
		const client = child.client as unknown as { listeners: Set<(event: ChildEvent) => void> };
		const barrier = vi.mocked(ChildRpcClient.prototype.quiesceRunIndex);
		barrier.mockImplementationOnce(async function (this: ChildRpcClient) {
			expect((this as unknown as { listeners: Set<unknown> }).listeners.size).toBeGreaterThan(0);
			log.runIds.add("late-mailbox-run");
			log.seq += 1;
			return {
				version: 1,
				childId,
				pid: log.pid,
				finalSeq: log.seq,
				state: "complete",
				runIds: [...log.runIds].sort(),
			};
		});
		await harness.backend.dispose(handle);
		expect(client.listeners.size).toBe(0);
		const lateFrame: ChildEvent = {
			type: "event",
			seq: log.seq,
			childId,
			event: "mailbox_assignment",
			payload: { runId: "late-mailbox-run" },
		};
		for (const listener of [...client.listeners]) listener(lateFrame);
		expect(resourceInternals(harness.backend).runs.has("late-mailbox-run")).toBe(false);
		const closure = events.find((event) => event.kind === "run-index-closed");
		expect(closure).toMatchObject({ kind: "run-index-closed", closure: { state: "incomplete" } });
		if (closure?.kind !== "run-index-closed") throw new Error("Missing closure");
		expect(closure.producerProof).toBeUndefined();
	});

	it.each(["gap", "reject", "unfinished"] as const)(
		"keeps COMPLETE impossible when a pre-fence state read is %s",
		async (result) => {
			const events: ProcessResourceObservation[] = [];
			const harness = resourceHarness({
				prepare: async () => {},
				activate: async () => {},
				observe: async (_context, event) => {
					events.push(event);
				},
			});
			const handle = await harness.backend.launch(launchInput(`held-read-${result}`, harness.cwd));
			const child = resourceInternals(harness.backend).runs.get(handle.handle)?.child;
			if (!child) throw new Error("Missing child connection");
			const baseRead = vi.mocked(ChildRpcClient.prototype.state).getMockImplementation();
			if (!baseRead) throw new Error("Missing fake state reader");
			const baseline = await baseRead.call(child.client);
			const entered = deferred<void>();
			const read = deferred<ChildState>();
			vi.mocked(ChildRpcClient.prototype.state).mockImplementationOnce(function (this: ChildRpcClient) {
				entered.resolve();
				return read.promise;
			});
			const pendingStatus = harness.backend.status(handle);
			await entered.promise;
			await harness.backend.dispose(handle);
			const captured = events.find((event) => event.kind === "run-index-closed");
			expect(captured).toMatchObject({ kind: "run-index-closed", closure: { state: "incomplete" } });
			if (captured?.kind !== "run-index-closed") throw new Error("Missing captured closure");
			expect(captured.producerProof).toBeUndefined();
			if (result === "reject") read.reject(new Error("state deadline"));
			else read.resolve({ ...baseline, ...(result === "gap" ? { seq: baseline.seq + 2 } : {}) });
			await pendingStatus;
			expect(events.filter((event) => event.kind === "run-index-closed")).toHaveLength(1);
			expect(events.find((event) => event.kind === "run-index-closed")).toBe(captured);
			expect(captured.closure.state).toBe("incomplete");
		},
	);

	it("never upgrades a recovered index observation failure to COMPLETE", async () => {
		const events: ProcessResourceObservation[] = [];
		let fail = true;
		const harness = resourceHarness({
			prepare: async () => {},
			activate: async () => {},
			observe: async (_context, event) => {
				events.push(event);
				if (event.kind === "run-index" && fail) throw new Error("index acknowledgment lost");
			},
		});
		const handle = await harness.backend.launch(launchInput("sticky-original", harness.cwd));
		await expect(harness.backend.assign(handle, { runId: "sticky-next", prompt: "next" })).rejects.toThrow(/run-index/);
		fail = false;
		await harness.backend.flushResourceObservations(childIdFor(harness.backend, handle));
		await harness.backend.dispose(handle);
		expect(events.map((event) => event.kind)).toEqual(["run-index", "run-index", "run-index-closed", "process-exited"]);
		expect(events[2]).toEqual({
			kind: "run-index-closed",
			closure: { state: "incomplete", reason: "observation-failed", closedAt: expect.any(Number) },
		});
	});

	it.each(["detach", "disconnect"] as const)("retains a sticky index gap after %s", async (gap) => {
		const events: ProcessResourceObservation[] = [];
		const harness = resourceHarness({
			prepare: async () => {},
			activate: async () => {},
			observe: async (_context, event) => {
				events.push(event);
			},
		});
		const handle = await harness.backend.launch(launchInput("gap-original", harness.cwd));
		const child = resourceInternals(harness.backend).runs.get(handle.handle)?.child;
		if (!child) throw new Error("Missing child");
		if (gap === "detach") harness.backend.detach(handle);
		else
			for (const listener of (child.client as unknown as { connectionListeners: Set<(connected: boolean) => void> })
				.connectionListeners)
				listener(false);
		await harness.backend.dispose(handle);
		expect(events).toEqual([
			{
				kind: "run-index-closed",
				closure: { state: "incomplete", reason: "observation-failed", closedAt: expect.any(Number) },
			},
			expect.objectContaining({ kind: "process-exited" }),
		]);
	});

	it.each(["", "../invalid"])("cannot claim COMPLETE after malformed mailbox ID %j", async (id) => {
		const events: ProcessResourceObservation[] = [];
		const harness = resourceHarness({
			prepare: async () => {},
			activate: async () => {},
			observe: async (_context, event) => {
				events.push(event);
			},
		});
		const handle = await harness.backend.launch(launchInput("malformed-original", harness.cwd));
		emitMailboxAssignment(harness.backend, handle, id);
		await harness.backend.dispose(handle);
		expect(events).toEqual([
			{
				kind: "run-index-closed",
				closure: { state: "incomplete", reason: "ambiguous-association", closedAt: expect.any(Number) },
			},
			expect.objectContaining({ kind: "process-exited" }),
		]);
	});

	it.each(["startup", "event", "snapshot"] as const)(
		"keeps a sticky %s sequence gap despite later successful state reads",
		async (gap) => {
			const events: ProcessResourceObservation[] = [];
			const harness = resourceHarness({
				prepare: async () => {},
				activate: async () => {},
				observe: async (_context, event) => {
					events.push(event);
				},
			});
			const read = vi.mocked(ChildRpcClient.prototype.state).getMockImplementation();
			if (!read) throw new Error("Missing state reader");
			if (gap === "startup")
				vi.mocked(ChildRpcClient.prototype.state).mockImplementationOnce(async function (this: ChildRpcClient) {
					return { ...(await read.call(this)), seq: 7 };
				});
			const handle = await harness.backend.launch(launchInput("sequence-original", harness.cwd));
			if (gap === "event") {
				emitMailboxAssignment(harness.backend, handle, "sequence-mailbox", 7);
				await harness.backend.flushResourceObservations(childIdFor(harness.backend, handle));
			}
			if (gap === "snapshot") {
				vi.mocked(ChildRpcClient.prototype.state).mockImplementationOnce(async function (this: ChildRpcClient) {
					return { ...(await read.call(this)), seq: 7 };
				});
				await harness.backend.status(handle);
			}
			await harness.backend.dispose(handle);
			expect(events).toContainEqual({
				kind: "run-index-closed",
				closure: {
					state: "incomplete",
					reason: gap === "startup" ? "launch-observation-gap" : "observation-failed",
					closedAt: expect.any(Number),
				},
			});
			expect(events.some((event) => event.kind === "run-index-closed" && event.closure.state === "complete")).toBe(
				false,
			);
		},
	);

	it("prepares before allocation, activates after bootstrap, then launches", async () => {
		const order: string[] = [];
		let context: ProcessResourceLifecycleContext | undefined;
		const lifecycle: ProcessResourceLifecycle = {
			prepare: vi.fn(async (resource) => {
				order.push("prepare");
				context = resource;
				expect(existsSync(resource.runDir)).toBe(false);
			}),
			activate: vi.fn(async (resource) => {
				order.push("activate");
				const bootstrapFile = join(resource.runDir, "bootstrap.json");
				expect(existsSync(resource.runDir)).toBe(true);
				expect(existsSync(bootstrapFile)).toBe(true);
				const bootstrap = JSON.parse(readFileSync(bootstrapFile, "utf8")) as {
					token: string;
					socketPath: string;
				};
				expect(bootstrap.token).toBeTruthy();
				expect(existsSync(dirname(bootstrap.socketPath))).toBe(true);
				expect(context).toBe(resource);
			}),
		};
		const harness = resourceHarness(lifecycle);
		const nativeLaunch = harness.launcher.launch.bind(harness.launcher);
		vi.spyOn(harness.launcher, "launch").mockImplementation(async (spec) => {
			order.push("launch");
			return nativeLaunch(spec);
		});
		const handle = await harness.backend.launch(launchInput("ordered-run", harness.cwd));
		expect(order).toEqual(["prepare", "activate", "launch"]);
		if (!context) throw new Error("Lifecycle context was not provided");
		expectAllowlistedContext(context, "ordered-run");
		expect(context.runDir).toContain(join(harness.cwd, ".pi", "teams", "sessions"));
		expect(context.sessionDir).toBe(context.runDir);
		expect(harness.launches).toHaveLength(1);
		await harness.backend.dispose(handle);
	});

	it("does not allocate files or launch when prepare refuses", async () => {
		const lifecycle: ProcessResourceLifecycle = {
			prepare: vi.fn(async () => {
				throw new Error("prepare refused");
			}),
			activate: vi.fn(async () => {}),
		};
		const harness = resourceHarness(lifecycle);
		await expect(harness.backend.launch(launchInput("prepare-refused", harness.cwd))).rejects.toThrow(
			/prepare refused/,
		);
		expect(existsSync(join(harness.cwd, ".pi"))).toBe(false);
		expect(harness.launches).toHaveLength(0);
		expect(lifecycle.activate).not.toHaveBeenCalled();
	});

	it("does not launch when activation refuses after private artifacts exist", async () => {
		let context: ProcessResourceLifecycleContext | undefined;
		const lifecycle: ProcessResourceLifecycle = {
			prepare: vi.fn(async (resource) => {
				context = resource;
			}),
			activate: vi.fn(async () => {
				throw new Error("activation refused");
			}),
		};
		const harness = resourceHarness(lifecycle);
		await expect(harness.backend.launch(launchInput("activation-refused", harness.cwd))).rejects.toThrow(
			/activation refused/,
		);
		if (!context) throw new Error("Lifecycle prepare was not called");
		expect(existsSync(join(context.runDir, "bootstrap.json"))).toBe(true);
		expect(harness.launches).toHaveLength(0);
	});

	it("fences a launch when the lifecycle changes during activation", async () => {
		const activating = deferred<void>();
		const entered = deferred<void>();
		const oldLifecycle: ProcessResourceLifecycle = {
			prepare: vi.fn(async () => {}),
			activate: vi.fn(() => {
				entered.resolve(undefined);
				return activating.promise;
			}),
		};
		const nextLifecycle: ProcessResourceLifecycle = {
			prepare: vi.fn(async () => {}),
			activate: vi.fn(async () => {}),
		};
		const harness = resourceHarness(oldLifecycle);
		const pending = harness.backend.launch(launchInput("activation-race", harness.cwd));
		await entered.promise;
		harness.backend.setResourceLifecycle(nextLifecycle);
		activating.resolve(undefined);
		await expect(pending).rejects.toThrow(/lifecycle changed during child launch/);
		expect(harness.launches).toHaveLength(0);
		expect(nextLifecycle.activate).not.toHaveBeenCalled();
	});

	it("fences a launch when the lifecycle changes during model preparation", async () => {
		const model = deferred<{ model: string }>();
		const oldLifecycle: ProcessResourceLifecycle = {
			prepare: vi.fn(async () => {}),
			activate: vi.fn(async () => {}),
		};
		const nextLifecycle: ProcessResourceLifecycle = {
			prepare: vi.fn(async () => {}),
			activate: vi.fn(async () => {}),
		};
		const harness = resourceHarness(oldLifecycle);
		vi.spyOn(harness.backend, "prepareModel").mockReturnValue(model.promise);
		const pending = harness.backend.launch(launchInput("model-race", harness.cwd));
		harness.backend.setResourceLifecycle(nextLifecycle);
		model.resolve({ model: "fixture/model" });
		await expect(pending).rejects.toThrow(/lifecycle changed during child launch/);
		expect(oldLifecycle.prepare).not.toHaveBeenCalled();
		expect(nextLifecycle.prepare).not.toHaveBeenCalled();
		expect(existsSync(join(harness.cwd, ".pi"))).toBe(false);
		expect(harness.launches).toHaveLength(0);
	});

	it("fences a launch when the lifecycle changes during its prepare callback", async () => {
		const preparing = deferred<void>();
		const entered = deferred<void>();
		const oldLifecycle: ProcessResourceLifecycle = {
			prepare: vi.fn(() => {
				entered.resolve(undefined);
				return preparing.promise;
			}),
			activate: vi.fn(async () => {}),
		};
		const nextLifecycle: ProcessResourceLifecycle = {
			prepare: vi.fn(async () => {}),
			activate: vi.fn(async () => {}),
		};
		const harness = resourceHarness(oldLifecycle);
		const pending = harness.backend.launch(launchInput("prepare-race", harness.cwd));
		await entered.promise;
		harness.backend.setResourceLifecycle(nextLifecycle);
		preparing.resolve(undefined);
		await expect(pending).rejects.toThrow(/lifecycle changed during child launch/);
		expect(existsSync(join(harness.cwd, ".pi"))).toBe(false);
		expect(harness.launches).toHaveLength(0);
		expect(nextLifecycle.prepare).not.toHaveBeenCalled();
	});

	it("disconnects an authenticated client when its lifecycle becomes stale during connection", async () => {
		const lifecycle = { prepare: async () => {}, activate: async () => {} };
		const harness = resourceHarness(lifecycle);
		const connect = vi.mocked(ChildRpcClient.prototype.connect).getMockImplementation();
		if (!connect) throw new Error("Missing connection fixture");
		const entered = deferred<void>();
		const gate = deferred<void>();
		vi.mocked(ChildRpcClient.prototype.connect).mockImplementation(async function (this: ChildRpcClient) {
			const state = await connect.call(this);
			entered.resolve(undefined);
			await gate.promise;
			return state;
		});
		const disconnect = vi.spyOn(ChildRpcClient.prototype, "disconnect");
		vi.mocked(harness.launcher.terminate).mockRejectedValue(new Error("termination unverified"));
		const pending = harness.backend.launch(launchInput("stale-connect", harness.cwd));
		await entered.promise;
		harness.backend.setResourceLifecycle(undefined);
		gate.resolve(undefined);
		const failure = await pending.catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(AgentLaunchCleanupPendingError);
		expect(disconnect).toHaveBeenCalledTimes(1);
		if (!(failure instanceof AgentLaunchCleanupPendingError)) throw new Error("Missing receipt");
		expect(harness.backend.serializeHandle(failure.handle)).toBeDefined();
		vi.mocked(harness.launcher.cleanupExited).mockResolvedValue(true);
		await harness.backend.dispose(failure.handle);
	});

	it("does not admit a prompt failure from a replaced lifecycle", async () => {
		const harness = resourceHarness({ prepare: async () => {}, activate: async () => {} });
		vi.mocked(ChildRpcClient.prototype.prompt).mockImplementation(async () => {
			harness.backend.setResourceLifecycle(undefined);
			throw new ChildProtocolError("prompt_failed", "native prompt failed");
		});
		await expect(harness.backend.launch(launchInput("stale-prompt", harness.cwd))).rejects.toThrow(
			/native prompt failed/,
		);
		expect(harness.launcher.terminate).toHaveBeenCalledTimes(1);
		expect(harness.backend.serializeHandle({ kind: "process", handle: "stale-prompt" })).toBeUndefined();
	});

	it("retains ownership when a native launch receipt arrives after lifecycle replacement", async () => {
		const lifecycle: ProcessResourceLifecycle = {
			prepare: vi.fn(async () => {}),
			activate: vi.fn(async () => {}),
		};
		const harness = resourceHarness(lifecycle);
		const launchEntered = deferred<void>();
		const receipt = deferred<LauncherHandle>();
		let nativeReceipt: LauncherHandle | undefined;
		vi.spyOn(harness.launcher, "launch").mockImplementation((spec: ChildLaunchSpec) => {
			nativeReceipt = { kind: "headless", childId: spec.childId, pid: 24_000, identity: { start: "owned" } };
			launchEntered.resolve(undefined);
			return receipt.promise;
		});
		vi.mocked(harness.launcher.terminate).mockRejectedValue(new Error("termination unverified"));
		const pending = harness.backend.launch(launchInput("late-receipt", harness.cwd));
		await launchEntered.promise;
		if (!nativeReceipt) throw new Error("Native launch did not create its receipt");
		const lateReceipt = nativeReceipt;
		harness.backend.setResourceLifecycle(undefined);
		receipt.resolve(lateReceipt);
		const failure = await pending.catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(AgentLaunchCleanupPendingError);
		if (!(failure instanceof AgentLaunchCleanupPendingError)) throw new Error("Missing retained launch receipt");
		expect(harness.launcher.terminate).toHaveBeenCalledExactlyOnceWith(lateReceipt);
		const serialized = harness.backend.serializeHandle(failure.handle);
		expect(serialized).toMatchObject({
			kind: "process",
			childId: expect.any(String),
			runDir: expect.any(String),
			launcher: lateReceipt,
		});
		expect(serialized).toHaveProperty("token");
		expect(harness.launches).toHaveLength(0);
		expect(ChildRpcClient.prototype.connect).not.toHaveBeenCalled();
		vi.mocked(harness.launcher.cleanupExited).mockResolvedValue(true);
		await harness.backend.dispose(failure.handle);
		expect(harness.backend.serializeHandle(failure.handle)).toBeUndefined();
	});

	it.each(["prepare", "allocation", "bootstrap", "activate"])(
		"retains exact never-launched proof after %s failure and failed acknowledgment",
		async (phase) => {
			const seen: ProcessResourceObservation[] = [];
			const closures: ProcessResourceObservation[] = [];
			let failAck = true;
			const lifecycle: ProcessResourceLifecycle = {
				prepare: async (context) => {
					if (phase === "prepare") throw new Error("prepare refused");
					if (phase === "allocation") {
						mkdirSync(dirname(context.runDir), { recursive: true });
						writeFileSync(context.runDir, "blocked allocation");
					}
					if (phase === "bootstrap") mkdirSync(join(context.runDir, "bootstrap.json"), { recursive: true });
				},
				activate: async () => {
					throw new Error("activate refused");
				},
				async observe(context, event) {
					expect(this).toBe(lifecycle);
					expectAllowlistedContext(context, "never-run");
					if (event.kind === "run-index-closed") closures.push(event);
					else seen.push(event);
					if (event.kind === "never-launched" && failAck) throw new Error("receipt unavailable");
				},
			};
			const harness = resourceHarness(lifecycle);
			vi.spyOn(Date, "now").mockReturnValue(456_789);
			const failure = await harness.backend
				.launch(launchInput("never-run", harness.cwd))
				.catch((error: unknown) => error);
			if (!(failure instanceof AgentLaunchCleanupPendingError)) throw new Error("Missing pre-child receipt");
			const serialized = harness.backend.serializeHandle(failure.handle);
			expect(isSerializableBackendHandle(serialized)).toBe(true);
			expect(serialized?.preChild).toMatchObject({
				version: 1,
				launchInvoked: false,
				observation: { kind: "never-launched", proof: "launcher-not-invoked", observedAt: 456_789 },
			});
			if (!serialized) throw new Error("Missing serialization");
			expect(await harness.backend.disposePersisted(JSON.parse(JSON.stringify(serialized)))).toBe(false);
			const replacement = vi.fn(async () => {});
			lifecycle.observe = replacement;
			harness.backend.setResourceLifecycle({ prepare: async () => {}, activate: async () => {}, observe: replacement });
			failAck = false;
			const status = await harness.backend.enforceTerminate(failure.handle, 0);
			expect(status.childExited).toBeUndefined();
			expect(seen).toHaveLength(2);
			expect(seen[1]).toBe(seen[0]);
			if (phase === "prepare") expect(closures).toHaveLength(0);
			else
				expect(closures).toEqual([
					{
						kind: "run-index-closed",
						closure: { state: "complete", runIds: ["never-run"], closedAt: 456_789 },
						producerProof: "never-launched-v1",
					},
				]);
			expect(replacement).not.toHaveBeenCalled();
			expect(harness.launcher.terminate).not.toHaveBeenCalled();
			expect(harness.launches).toHaveLength(0);
			expect(harness.backend.serializeHandle(failure.handle)).toBeUndefined();
		},
	);

	it("keeps invoked launch rejection without a native handle ambiguous and reserved", async () => {
		const observe = vi.fn(async (_context: ProcessResourceLifecycleContext, _event: ProcessResourceObservation) => {});
		const harness = resourceHarness({ prepare: async () => {}, activate: async () => {}, observe });
		vi.spyOn(harness.launcher, "launch").mockRejectedValue(new Error("ambiguous native launch rejection"));
		const failure = await harness.backend
			.launch(launchInput("invoked-unknown", harness.cwd))
			.catch((error: unknown) => error);
		if (!(failure instanceof AgentLaunchCleanupPendingError)) throw new Error("Missing invoked launch receipt");
		expect(harness.backend.serializeHandle(failure.handle)?.preChild).toMatchObject({ launchInvoked: true });
		expect(harness.backend.serializeHandle(failure.handle)?.preChild?.observation).toBeUndefined();
		await expect(harness.backend.dispose(failure.handle)).rejects.toThrow(/no verified native/);
		await expect(harness.backend.launch(launchInput("invoked-unknown", harness.cwd))).rejects.toThrow(/identity/);
		expect(() => harness.backend.forgetRuns(["invoked-unknown"])).toThrow(/unresolved/);
		expect(observe).not.toHaveBeenCalled();
		expect(harness.launcher.terminate).not.toHaveBeenCalled();
		expect(harness.launcher.cleanupExited).not.toHaveBeenCalled();
	});

	it("never upgrades a partial launcher error receipt into signaling or legacy cold authority", async () => {
		const harness = resourceHarness();
		vi.spyOn(harness.launcher, "launch").mockImplementation(async (spec) => {
			throw new ProcessLaunchCleanupPendingError("partial identity", undefined, {
				kind: "headless",
				childId: spec.childId,
			});
		});
		const failure = await harness.backend
			.launch(launchInput("partial-pre-child", harness.cwd))
			.catch((error: unknown) => error);
		if (!(failure instanceof AgentLaunchCleanupPendingError)) throw new Error("Missing partial cleanup receipt");
		const serialized = harness.backend.serializeHandle(failure.handle);
		expect(serialized?.preChild).toMatchObject({ launchInvoked: true });
		if (!serialized) throw new Error("Missing serializable partial receipt");
		expect(await harness.backend.disposePersisted(serialized)).toBe(false);
		await expect(harness.backend.dispose(failure.handle)).rejects.toThrow(/no verified native/);
		expect(harness.launcher.terminate).not.toHaveBeenCalled();
		expect(harness.backend.serializeHandle(failure.handle)?.preChild).toBeDefined();
		harness.launcher.recoverForCleanup = vi.fn(async (partial) => ({
			...partial,
			pid: 24_999,
			identity: { start: "verified" },
		}));
		vi.mocked(harness.launcher.terminate).mockRejectedValueOnce(new Error("termination still unverified"));
		await expect(harness.backend.dispose(failure.handle)).rejects.toThrow(/termination still unverified/);
		const recovered = harness.backend.serializeHandle(failure.handle);
		expect(recovered?.preChild).toBeUndefined();
		expect(recovered?.launcher).toMatchObject({ pid: 24_999, identity: { start: "verified" } });
		await harness.backend.dispose(failure.handle);
		expect(harness.backend.serializeHandle(failure.handle)).toBeUndefined();
	});

	it("retains positive pre-child exit proof across observer failure without repeating native signals", async () => {
		const seen: ProcessResourceObservation[] = [];
		let fail = true;
		const harness = resourceHarness({
			prepare: async () => {},
			activate: async () => {},
			observe: async (_context, event) => {
				if (event.kind !== "run-index-closed") seen.push(event);
				if (event.kind === "process-exited" && fail) throw new Error("exit ack unavailable");
			},
		});
		vi.mocked(ChildRpcClient.prototype.connect).mockRejectedValue(new Error("failed before child construction"));
		const failure = await harness.backend
			.launch(launchInput("pre-child-exit", harness.cwd))
			.catch((error: unknown) => error);
		if (!(failure instanceof AgentLaunchCleanupPendingError)) throw new Error("Missing positive exit receipt");
		expect(seen[0]).toMatchObject({ kind: "process-exited", proof: "launcher-terminate" });
		const serialized = harness.backend.serializeHandle(failure.handle);
		expect(serialized?.preChild?.launchInvoked).toBe(true);
		if (!serialized?.preChild) throw new Error("Missing recovery metadata");
		delete serialized.preChild.observation;
		expect(harness.backend.serializeHandle(failure.handle)?.preChild?.observation).toEqual(seen[0]);
		fail = false;
		await harness.backend.dispose(failure.handle);
		expect(seen).toHaveLength(2);
		expect(seen[1]).toBe(seen[0]);
		expect(harness.launcher.terminate).toHaveBeenCalledTimes(1);
		expect(harness.backend.serializeHandle(failure.handle)).toBeUndefined();
	});

	it("coalesces concurrent pre-child acknowledgment retries", async () => {
		let attempts = 0;
		const entered = deferred<void>();
		const gate = deferred<void>();
		const harness = resourceHarness({
			prepare: async () => {},
			activate: async () => {
				throw new Error("not launched");
			},
			observe: async (_context, event) => {
				if (event.kind === "run-index-closed") return;
				if (++attempts === 1) throw new Error("first acknowledgment unavailable");
				entered.resolve();
				await gate.promise;
			},
		});
		const failure = await harness.backend
			.launch(launchInput("coalesced-never", harness.cwd))
			.catch((error: unknown) => error);
		if (!(failure instanceof AgentLaunchCleanupPendingError)) throw new Error("Missing never-launched receipt");
		const first = harness.backend.dispose(failure.handle);
		await entered.promise;
		const second = harness.backend.dispose(failure.handle);
		expect(attempts).toBe(2);
		expect(harness.backend.serializeHandle(failure.handle)).toBeDefined();
		gate.resolve();
		await Promise.all([first, second]);
		expect(attempts).toBe(2);
		expect(harness.backend.serializeHandle(failure.handle)).toBeUndefined();
		expect(harness.launcher.terminate).not.toHaveBeenCalled();
	});

	it("uses positively verified cleanupExited for a native receipt before child construction", async () => {
		const seen: ProcessResourceObservation[] = [];
		const harness = resourceHarness({
			prepare: async () => {},
			activate: async () => {},
			observe: async (_context, event) => {
				if (event.kind !== "run-index-closed") seen.push(event);
			},
		});
		vi.mocked(ChildRpcClient.prototype.connect).mockRejectedValue(new Error("connection unavailable"));
		vi.mocked(harness.launcher.terminate).mockRejectedValue(new Error("termination unknown"));
		vi.mocked(harness.launcher.cleanupExited).mockResolvedValue(true);
		await expect(harness.backend.launch(launchInput("pre-child-cleanup-exited", harness.cwd))).rejects.toThrow(
			/connection unavailable/,
		);
		expect(seen).toEqual([expect.objectContaining({ kind: "process-exited", proof: "cleanup-exited" })]);
		expect(harness.backend.serializeHandle({ kind: "process", handle: "pre-child-cleanup-exited" })).toBeUndefined();
	});

	it("indexes a retained assignment before creating or prompting its backend run", async () => {
		const order: string[] = [];
		const lifecycle: ProcessResourceLifecycle = {
			prepare: async () => {},
			activate: async () => {},
			observe: vi.fn(async (_context, event) => {
				if (event.kind === "run-index") order.push(`index:${event.runId}`);
			}),
		};
		const harness = resourceHarness(lifecycle);
		const handle = await harness.backend.launch(launchInput("assign-parent", harness.cwd));
		const prompt = vi.mocked(ChildRpcClient.prototype.prompt);
		prompt.mockClear();
		prompt.mockImplementation(async (runId) => {
			order.push(`prompt:${runId}`);
		});

		await harness.backend.assign(handle, { runId: "assign-next", prompt: "continue" });

		expect(order).toEqual(["index:assign-next", "prompt:assign-next"]);
		expect(resourceInternals(harness.backend).runs.has("assign-next")).toBe(true);
		await harness.backend.dispose(handle);
	});

	it("reserves retained IDs across children before the first index await", async () => {
		const entered = deferred<void>();
		const gate = deferred<void>();
		const observed: string[] = [];
		const harness = resourceHarness({
			prepare: async () => {},
			activate: async () => {},
			observe: async (context, event) => {
				if (event.kind !== "run-index") return;
				observed.push(context.childId);
				entered.resolve();
				await gate.promise;
			},
		});
		const first = await harness.backend.launch(launchInput("reserve-parent-1", harness.cwd));
		const second = await harness.backend.launch(launchInput("reserve-parent-2", harness.cwd));
		const assignment = harness.backend.assign(first, { runId: "reserved-next", prompt: "continue" });
		await entered.promise;
		await expect(harness.backend.assign(second, { runId: "reserved-next", prompt: "no" })).rejects.toThrow(/identity/);
		await expect(harness.backend.launch(launchInput("reserved-next", harness.cwd))).rejects.toThrow(/identity/);
		gate.resolve();
		await assignment;
		expect(observed).toEqual([childIdFor(harness.backend, first)]);
		await harness.backend.dispose(first);
		await harness.backend.dispose(second);
	});

	it("treats a same-child initial mailbox replay during launch as a duplicate", async () => {
		const observe = vi.fn(async (_context: ProcessResourceLifecycleContext, _event: ProcessResourceObservation) => {});
		const harness = resourceHarness({ prepare: async () => {}, activate: async () => {}, observe });
		vi.mocked(ChildRpcClient.prototype.prompt).mockImplementation(async (runId) => {
			emitMailboxAssignment(harness.backend, { handle: runId }, runId);
		});
		const handle = await harness.backend.launch(launchInput("initial-replay", harness.cwd));
		await harness.backend.flushResourceObservations(childIdFor(harness.backend, handle));
		expect(observe).not.toHaveBeenCalled();
		await harness.backend.dispose(handle);
		expect(observe).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ kind: "process-exited" }));
	});

	it("rejects foreign mailbox reuse of a retained launch receipt without a run record", async () => {
		let failExit = true;
		const observed: ProcessResourceObservation[] = [];
		const harness = resourceHarness({
			prepare: async () => {},
			activate: async () => {},
			observe: async (_context, event) => {
				observed.push(event);
				if (event.kind === "process-exited" && failExit) throw new Error("exit receipt unavailable");
			},
		});
		const other = await harness.backend.launch(launchInput("receipt-other", harness.cwd));
		const backend = harness.backend as unknown as { createRun(runId: string, child: unknown): unknown };
		const createRun = backend.createRun.bind(backend);
		vi.spyOn(backend, "createRun").mockImplementation((runId, child) => {
			if (runId === "receipt-reserved") throw new Error("failure before initial run insertion");
			return createRun(runId, child);
		});
		const failure = await harness.backend
			.launch(launchInput("receipt-reserved", harness.cwd))
			.catch((error: unknown) => error);
		if (!(failure instanceof AgentLaunchCleanupPendingError)) throw new Error("Missing retained receipt");
		expect(resourceInternals(harness.backend).runs.has("receipt-reserved")).toBe(false);
		expect(harness.backend.serializeHandle(failure.handle)).toBeDefined();
		emitMailboxAssignment(harness.backend, other, "receipt-reserved");
		await expect(harness.backend.flushResourceObservations(childIdFor(harness.backend, other))).rejects.toThrow(
			/completeness/,
		);
		expect(resourceInternals(harness.backend).runs.has("receipt-reserved")).toBe(false);
		expect(observed.some((event) => event.kind === "run-index")).toBe(false);
		failExit = false;
		await harness.backend.dispose(failure.handle);
		await harness.backend.dispose(other);
		expect(observed).toContainEqual(
			expect.objectContaining({
				kind: "run-index-closed",
				closure: expect.objectContaining({ state: "incomplete", reason: "ambiguous-association" }),
			}),
		);
	});

	it("keeps a failed index bound to its original child across admission retries", async () => {
		let fail = true;
		const observe = vi.fn(async (_context: ProcessResourceLifecycleContext, event: ProcessResourceObservation) => {
			if (event.kind === "run-index" && fail) throw new Error("index unavailable");
		});
		const harness = resourceHarness({ prepare: async () => {}, activate: async () => {}, observe });
		const first = await harness.backend.launch(launchInput("failed-index-parent-1", harness.cwd));
		const second = await harness.backend.launch(launchInput("failed-index-parent-2", harness.cwd));
		await expect(harness.backend.assign(first, { runId: "failed-index-next", prompt: "continue" })).rejects.toThrow(
			/run-index/,
		);
		await expect(harness.backend.assign(second, { runId: "failed-index-next", prompt: "no" })).rejects.toThrow(
			/another child/,
		);
		await expect(harness.backend.launch(launchInput("failed-index-next", harness.cwd))).rejects.toThrow(/identity/);
		fail = false;
		await harness.backend.assign(first, { runId: "failed-index-next", prompt: "retry" });
		await harness.backend.dispose(first);
		await harness.backend.dispose(second);
	});

	it.each([false, true])("retains failed mailbox listener delivery (deferred=%s)", async (deferredDelivery) => {
		const harness = resourceHarness({ prepare: async () => {}, activate: async () => {}, observe: async () => {} });
		const handle = await harness.backend.launch(launchInput("listener-parent", harness.cwd));
		const childId = childIdFor(harness.backend, handle);
		let fail = true;
		const listener = vi.fn(() => {
			if (fail) throw new Error("listener unavailable");
		});
		if (!deferredDelivery) harness.backend.subscribeAssignments(handle, listener);
		emitMailboxAssignment(harness.backend, handle, "listener-next");
		await harness.backend.flushResourceObservations(childId);
		if (deferredDelivery) harness.backend.subscribeAssignments(handle, listener);
		expect(
			resourceInternals(harness.backend)
				.resourceObservationStates.get(childId)
				?.pendingNotifications.has("listener-next"),
		).toBe(true);
		fail = false;
		await harness.backend.flushResourceObservations(childId);
		expect(listener).toHaveBeenLastCalledWith({ runId: "listener-next" });
		expect(resourceInternals(harness.backend).resourceObservationStates.get(childId)?.pendingNotifications.size).toBe(
			0,
		);
		const calls = listener.mock.calls.length;
		await harness.backend.flushResourceObservations(childId);
		expect(listener).toHaveBeenCalledTimes(calls);
		await harness.backend.dispose(handle);
	});

	it("refuses an unindexed direct prompt and can retry the retained ID explicitly", async () => {
		let attempts = 0;
		const lifecycle: ProcessResourceLifecycle = {
			prepare: async () => {},
			activate: async () => {},
			observe: vi.fn(async (_context, event) => {
				if (event.kind !== "run-index") return;
				attempts++;
				if (attempts === 1) throw new Error("index unavailable");
			}),
		};
		const harness = resourceHarness(lifecycle);
		const handle = await harness.backend.launch(launchInput("refuse-parent", harness.cwd));
		const prompt = vi.mocked(ChildRpcClient.prototype.prompt);
		prompt.mockClear();

		await expect(harness.backend.assign(handle, { runId: "refuse-next", prompt: "must not send" })).rejects.toThrow(
			/run-index/,
		);
		expect(prompt).not.toHaveBeenCalled();
		expect(resourceInternals(harness.backend).runs.has("refuse-next")).toBe(false);
		expect(
			resourceInternals(harness.backend).resourceObservationStates.get(childIdFor(harness.backend, handle))?.pending,
		).toHaveLength(1);

		await harness.backend.flushResourceObservations(childIdFor(harness.backend, handle));
		await harness.backend.assign(handle, { runId: "refuse-next", prompt: "retry" });
		expect(attempts).toBe(2);
		expect(prompt).toHaveBeenCalledExactlyOnceWith("refuse-next", "retry", {});
		await harness.backend.dispose(handle);
	});

	it("rechecks child control after an awaited run-index and never prompts a detached child", async () => {
		const entered = deferred<void>();
		const gate = deferred<void>();
		const lifecycle: ProcessResourceLifecycle = {
			prepare: async () => {},
			activate: async () => {},
			observe: vi.fn(async (_context, event) => {
				if (event.kind !== "run-index") return;
				entered.resolve(undefined);
				await gate.promise;
			}),
		};
		const harness = resourceHarness(lifecycle);
		const handle = await harness.backend.launch(launchInput("detach-parent", harness.cwd));
		const prompt = vi.mocked(ChildRpcClient.prototype.prompt);
		prompt.mockClear();
		const assigning = harness.backend.assign(handle, { runId: "detach-next", prompt: "must not send" });
		await entered.promise;
		harness.backend.detach(handle);
		gate.resolve(undefined);

		await expect(assigning).rejects.toThrow(/authenticated connection/);
		expect(prompt).not.toHaveBeenCalled();
		expect(resourceInternals(harness.backend).runs.has("detach-next")).toBe(false);
	});

	it("flush joins an index queued between a drain finishing and its completion callback", async () => {
		const entered = deferred<void>();
		const gate = deferred<void>();
		let emitSecond = () => {};
		const harness = resourceHarness({
			prepare: async () => {},
			activate: async () => {},
			observe: async (_context, event) => {
				if (event.kind !== "run-index") return;
				if (event.runId === "drain-first") queueMicrotask(() => queueMicrotask(emitSecond));
				if (event.runId === "drain-second") {
					entered.resolve(undefined);
					await gate.promise;
				}
			},
		});
		const handle = await harness.backend.launch(launchInput("drain-parent", harness.cwd));
		emitSecond = () => emitMailboxAssignment(harness.backend, handle, "drain-second");
		emitMailboxAssignment(harness.backend, handle, "drain-first");
		let flushed = false;
		const flushing = harness.backend.flushResourceObservations(childIdFor(harness.backend, handle)).then(() => {
			flushed = true;
		});
		await entered.promise;
		await new Promise<void>((resolve) => setImmediate(resolve));
		try {
			expect(flushed).toBe(false);
		} finally {
			gate.resolve(undefined);
			await flushing;
			await harness.backend.dispose(handle);
		}
	});

	it("retains mailbox bookkeeping before subscription and notifies only after durable indexing", async () => {
		const entered = deferred<void>();
		const gate = deferred<void>();
		const lifecycle: ProcessResourceLifecycle = {
			prepare: async () => {},
			activate: async () => {},
			observe: vi.fn(async (_context, event) => {
				if (event.kind !== "run-index" || event.source !== "mailbox") return;
				entered.resolve(undefined);
				await gate.promise;
			}),
		};
		const harness = resourceHarness(lifecycle);
		const handle = await harness.backend.launch(launchInput("mailbox-parent", harness.cwd));
		const listener = vi.fn();

		emitMailboxAssignment(harness.backend, handle, "mailbox-before-subscribe");
		await entered.promise;
		expect(resourceInternals(harness.backend).runs.has("mailbox-before-subscribe")).toBe(true);
		harness.backend.subscribeAssignments(handle, listener);
		expect(listener).not.toHaveBeenCalled();
		gate.resolve(undefined);
		await harness.backend.flushResourceObservations(childIdFor(harness.backend, handle));

		expect(listener).toHaveBeenCalledExactlyOnceWith({ runId: "mailbox-before-subscribe" });
		emitMailboxAssignment(harness.backend, handle, "mailbox-before-subscribe");
		await harness.backend.flushResourceObservations(childIdFor(harness.backend, handle));
		expect(listener).toHaveBeenCalledTimes(1);
		await harness.backend.dispose(handle);
	});

	it("retains callback failure for explicit retry and delivers a mailbox notification once", async () => {
		let attempts = 0;
		const lifecycle: ProcessResourceLifecycle = {
			prepare: async () => {},
			activate: async () => {},
			observe: vi.fn(async (_context, event) => {
				if (event.kind !== "run-index" || event.source !== "mailbox") return;
				attempts++;
				if (attempts === 1) throw new Error("index unavailable");
			}),
		};
		const harness = resourceHarness(lifecycle);
		const diagnostic = vi.spyOn(console, "error").mockImplementation(() => {});
		const handle = await harness.backend.launch(launchInput("retry-parent", harness.cwd));
		const childId = childIdFor(harness.backend, handle);
		const listener = vi.fn();
		harness.backend.subscribeAssignments(handle, listener);

		emitMailboxAssignment(harness.backend, handle, "mailbox-retry");
		await expect(harness.backend.flushResourceObservations(childId)).rejects.toThrow(/run-index/);
		expect(listener).not.toHaveBeenCalled();
		expect(diagnostic).toHaveBeenCalled();
		expect(resourceInternals(harness.backend).resourceObservationStates.get(childId)?.pending).toHaveLength(1);

		await harness.backend.flushResourceObservations(childId);
		expect(listener).toHaveBeenCalledExactlyOnceWith({ runId: "mailbox-retry" });
		emitMailboxAssignment(harness.backend, handle, "mailbox-retry");
		await harness.backend.flushResourceObservations(childId);
		expect(attempts).toBe(2);
		expect(listener).toHaveBeenCalledTimes(1);
		await harness.backend.dispose(handle);
	});

	it("uses the observer and frozen context captured by the existing child after lifecycle replacement", async () => {
		let captured: ProcessResourceLifecycleContext | undefined;
		const oldObserve = vi.fn(
			async (_context: ProcessResourceLifecycleContext, _event: ProcessResourceObservation) => {},
		);
		const oldLifecycle: ProcessResourceLifecycle = {
			prepare: vi.fn(async (context) => {
				captured = context;
			}),
			activate: async () => {},
			observe: oldObserve,
		};
		const nextObserve = vi.fn(
			async (_context: ProcessResourceLifecycleContext, _event: ProcessResourceObservation) => {},
		);
		const nextLifecycle: ProcessResourceLifecycle = {
			prepare: async () => {},
			activate: async () => {},
			observe: nextObserve,
		};
		const harness = resourceHarness(oldLifecycle);
		const handle = await harness.backend.launch(launchInput("captured-parent", harness.cwd));
		harness.backend.setResourceLifecycle(nextLifecycle);
		await harness.backend.assign(handle, { runId: "captured-next", prompt: "continue" });

		if (!captured) throw new Error("Initial resource context was not captured");
		expect(Object.isFrozen(captured)).toBe(true);
		expect(oldObserve).toHaveBeenCalledWith(captured, {
			kind: "run-index",
			runId: "captured-next",
			source: "retained-assign",
		});
		expect(nextObserve).not.toHaveBeenCalled();
		await harness.backend.dispose(handle);
	});

	it("deduplicates mailbox IDs per child and fences cross-child run-ID collisions", async () => {
		const observations: { childId: string; event: ProcessResourceObservation }[] = [];
		const lifecycle: ProcessResourceLifecycle = {
			prepare: async () => {},
			activate: async () => {},
			observe: vi.fn(async (context, event) => {
				observations.push({ childId: context.childId, event });
			}),
		};
		const harness = resourceHarness(lifecycle);
		const first = await harness.backend.launch(launchInput("collision-parent-1", harness.cwd));
		const second = await harness.backend.launch(launchInput("collision-parent-2", harness.cwd));
		const firstChildId = childIdFor(harness.backend, first);
		const secondChildId = childIdFor(harness.backend, second);

		emitMailboxAssignment(harness.backend, first, "shared-mailbox-run");
		await harness.backend.flushResourceObservations(firstChildId);
		emitMailboxAssignment(harness.backend, first, "shared-mailbox-run");
		await harness.backend.flushResourceObservations(firstChildId);
		expect(
			observations.filter(({ event }) => event.kind === "run-index" && event.runId === "shared-mailbox-run"),
		).toHaveLength(1);

		emitMailboxAssignment(harness.backend, second, "shared-mailbox-run");
		await expect(harness.backend.flushResourceObservations(secondChildId)).rejects.toThrow(/child|association/i);
		expect(resourceInternals(harness.backend).runs.get("shared-mailbox-run")?.child?.bootstrap.childId).toBe(
			firstChildId,
		);
		expect(observations.map(({ childId }) => childId)).toEqual([firstChildId]);
		await harness.backend.dispose(first);
		await harness.backend.dispose(second);
		expect(observations).toContainEqual({
			childId: secondChildId,
			event: expect.objectContaining({
				kind: "run-index-closed",
				closure: expect.objectContaining({ state: "incomplete", reason: "ambiguous-association" }),
			}),
		});
	});

	it("bounds allocated mailbox IDs and closes faulted metadata only as INCOMPLETE", async () => {
		let attempts = 0;
		const exitObservations: ProcessResourceObservation[] = [];
		const closures: ProcessResourceObservation[] = [];
		const lifecycle: ProcessResourceLifecycle = {
			prepare: async () => {},
			activate: async () => {},
			observe: vi.fn(async (_context, event) => {
				if (event.kind === "process-exited") {
					exitObservations.push(event);
					return;
				}
				if (event.kind === "run-index-closed") closures.push(event);
				if (event.kind !== "run-index") return;
				attempts++;
				if (attempts === 1) throw new Error("first write failed");
			}),
		};
		const harness = resourceHarness(lifecycle);
		const diagnostic = vi.spyOn(console, "error").mockImplementation(() => {});
		const handle = await harness.backend.launch(launchInput("bounded-parent", harness.cwd));
		const childId = childIdFor(harness.backend, handle);
		for (let index = 0; index < 4_097; index++)
			emitMailboxAssignment(harness.backend, handle, `bounded-mailbox-${index}`);
		const state = resourceInternals(harness.backend).resourceObservationStates.get(childId);
		if (!state) throw new Error("Missing child resource observation state");
		expect(state.pending.length).toBe(127);
		expect(state.expectedRunIds.size).toBe(128);
		expect(state.indexFault).toBe("run-id-capacity");
		expect(state.pending.length + state.pendingNotifications.size + state.indexedRunIds.size).toBeLessThanOrEqual(
			4_096,
		);
		expect(state.overflowed).toBe(false);
		expect(diagnostic).toHaveBeenCalled();

		await expect(harness.backend.flushResourceObservations(childId)).rejects.toThrow(/run-index/);
		await expect(harness.backend.flushResourceObservations(childId)).rejects.toThrow(/completeness|overflow/i);
		expect(state.pending).toHaveLength(0);
		await harness.backend.dispose(handle);
		expect(resourceInternals(harness.backend).children.has(childId)).toBe(false);
		expect(state.closed).toBe(true);
		expect(state).not.toHaveProperty("client");
		expect(state).not.toHaveProperty("bootstrap");
		expect(exitObservations).toHaveLength(1);
		expect(closures).toEqual([
			{
				kind: "run-index-closed",
				closure: { state: "incomplete", reason: "run-id-capacity", closedAt: expect.any(Number) },
			},
		]);
		expect(state.expectedRunIds.size).toBe(128);
		expect(attempts).toBe(128);
	});

	it("retains a verified exit fact and ownership when its observer rejects", async () => {
		const seen: ProcessResourceObservation[] = [];
		let attempts = 0;
		const lifecycle: ProcessResourceLifecycle = {
			prepare: async () => {},
			activate: async () => {},
			async observe(_context, event) {
				expect(this).toBe(lifecycle);
				if (event.kind !== "run-index-closed") seen.push(event);
				if (event.kind === "process-exited" && attempts++ === 0) throw new Error("exit receipt unavailable");
			},
		};
		const harness = resourceHarness(lifecycle);
		const handle = await harness.backend.launch(launchInput("exit-retry", harness.cwd));
		const childId = childIdFor(harness.backend, handle);
		vi.spyOn(Date, "now").mockReturnValue(123_456);

		await expect(harness.backend.dispose(handle)).rejects.toThrow(/process-exited|exit receipt/);

		const state = resourceInternals(harness.backend).resourceObservationStates.get(childId);
		expect(state).toBeDefined();
		expect(resourceInternals(harness.backend).children.has(childId)).toBe(true);
		expect(harness.backend.serializeHandle(handle)).toBeDefined();
		expect(harness.launcher.terminate).toHaveBeenCalledTimes(1);
		expect(seen).toHaveLength(1);
		expect(seen[0]).toEqual({
			kind: "process-exited",
			proof: "launcher-terminate",
			verifiedAt: 123_456,
		});
		expect(Object.isFrozen(seen[0])).toBe(true);

		const replacement = vi.fn(
			async (_context: ProcessResourceLifecycleContext, _event: ProcessResourceObservation) => {},
		);
		harness.backend.setResourceLifecycle({ prepare: async () => {}, activate: async () => {}, observe: replacement });
		await harness.backend.dispose(handle);

		expect(replacement).not.toHaveBeenCalled();
		expect(seen).toHaveLength(2);
		expect(seen[1]).toBe(seen[0]);
		expect(harness.launcher.terminate).toHaveBeenCalledTimes(1);
		expect(resourceInternals(harness.backend).children.has(childId)).toBe(false);
	});

	it("drains retained indexes before exit and retries the exact terminal fact", async () => {
		const seen: ProcessResourceObservation[] = [];
		const indexEntered = deferred<void>();
		const indexGate = deferred<void>();
		let indexAttempts = 0;
		let exitAttempts = 0;
		const lifecycle: ProcessResourceLifecycle = {
			prepare: async () => {},
			activate: async () => {},
			observe: vi.fn(async (_context, event) => {
				if (event.kind !== "run-index-closed") seen.push(event);
				if (event.kind === "run-index" && indexAttempts++ === 0) {
					indexEntered.resolve(undefined);
					await indexGate.promise;
					throw new Error("index write failed");
				}
				if (event.kind === "process-exited" && exitAttempts++ === 0) throw new Error("exit write failed");
			}),
		};
		const harness = resourceHarness(lifecycle);
		const diagnostic = vi.spyOn(console, "error").mockImplementation(() => {});
		const handle = await harness.backend.launch(launchInput("exit-index-parent", harness.cwd));
		const childId = childIdFor(harness.backend, handle);
		emitMailboxAssignment(harness.backend, handle, "exit-index-pending");
		await indexEntered.promise;
		vi.spyOn(Date, "now").mockReturnValue(234_567);
		const disposing = harness.backend.dispose(handle);
		await vi.waitFor(() => expect(harness.launcher.terminate).toHaveBeenCalledTimes(1));
		indexGate.resolve(undefined);

		await expect(disposing).rejects.toThrow(/run-index/);
		expect(seen.map((event) => event.kind)).toEqual(["run-index"]);
		expect(resourceInternals(harness.backend).children.has(childId)).toBe(true);

		await expect(harness.backend.flushResourceObservations(childId)).rejects.toThrow(/process-exited/);
		expect(seen.map((event) => event.kind)).toEqual(["run-index", "run-index", "process-exited"]);
		const terminal = seen[2];
		expect(terminal).toEqual({ kind: "process-exited", proof: "launcher-terminate", verifiedAt: 234_567 });
		expect(Object.isFrozen(terminal)).toBe(true);
		expect(diagnostic).toHaveBeenCalled();
		expect(harness.backend.serializeHandle(handle)).toBeDefined();

		await harness.backend.dispose(handle);

		expect(seen).toHaveLength(4);
		expect(seen[3]).toBe(terminal);
		expect(harness.launcher.terminate).toHaveBeenCalledTimes(1);
		expect(resourceInternals(harness.backend).children.has(childId)).toBe(false);
	});

	it("uses cleanup-exited only for a positively verified existing child", async () => {
		const seen: ProcessResourceObservation[] = [];
		const lifecycle: ProcessResourceLifecycle = {
			prepare: async () => {},
			activate: async () => {},
			observe: async (_context, event) => {
				if (event.kind !== "run-index-closed") seen.push(event);
			},
		};
		const harness = resourceHarness(lifecycle);
		const handle = await harness.backend.launch(launchInput("cleanup-exited-child", harness.cwd));
		harness.backend.detach(handle);
		vi.mocked(ChildRpcClient.prototype.connect).mockRejectedValue(new Error("socket unavailable"));
		vi.mocked(harness.launcher.cleanupExited).mockResolvedValue(true);
		vi.spyOn(Date, "now").mockReturnValue(345_678);

		await harness.backend.dispose(handle);

		expect(seen).toEqual([{ kind: "process-exited", proof: "cleanup-exited", verifiedAt: 345_678 }]);
		expect(harness.launcher.terminate).not.toHaveBeenCalled();
	});

	it("retains an existing child after launch-failure exit acknowledgment fails", async () => {
		const seen: ProcessResourceObservation[] = [];
		let attempts = 0;
		const harness = resourceHarness({
			prepare: async () => {},
			activate: async () => {},
			observe: async (_context, event) => {
				if (event.kind !== "run-index-closed") seen.push(event);
				if (event.kind === "process-exited" && attempts++ === 0) throw new Error("failed launch receipt unavailable");
			},
		});
		vi.mocked(ChildRpcClient.prototype.prompt).mockRejectedValue(new Error("launch failed after connection"));
		const failure = await harness.backend
			.launch(launchInput("failed-launch-child", harness.cwd))
			.catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(AgentLaunchCleanupPendingError);
		if (!(failure instanceof AgentLaunchCleanupPendingError)) throw new Error("Missing cleanup ownership");
		expect(harness.backend.serializeHandle(failure.handle)).toBeDefined();
		expect(seen).toHaveLength(1);
		expect(seen[0]).toMatchObject({ kind: "process-exited", proof: "launcher-terminate" });
		await harness.backend.dispose(failure.handle);
		expect(seen).toHaveLength(2);
		expect(seen[1]).toBe(seen[0]);
		expect(harness.launcher.terminate).toHaveBeenCalledTimes(1);
		expect(harness.backend.serializeHandle(failure.handle)).toBeUndefined();
	});

	it("retains reconnect exit acknowledgment failure without publishing childExited", async () => {
		vi.useFakeTimers();
		try {
			let attempts = 0;
			const harness = resourceHarness({
				prepare: async () => {},
				activate: async () => {},
				observe: async (_context, event) => {
					if (event.kind === "process-exited" && attempts++ === 0) throw new Error("reconnect receipt unavailable");
				},
			});
			const handle = await harness.backend.launch(launchInput("reconnect-child", harness.cwd));
			const childId = childIdFor(harness.backend, handle);
			const run = resourceInternals(harness.backend).runs.get(handle.handle);
			if (!run?.child) throw new Error("Missing child");
			Object.assign(run.child, { connected: false });
			vi.mocked(ChildRpcClient.prototype.connect).mockRejectedValue(new Error("connection lost"));
			vi.mocked(harness.launcher.cleanupExited).mockResolvedValue(true);
			(harness.backend as unknown as { scheduleReconnect(child: unknown): void }).scheduleReconnect(run.child);
			await vi.advanceTimersByTimeAsync(500);
			expect(attempts).toBe(1);
			expect(run.status?.childExited).toBeUndefined();
			expect(harness.backend.serializeHandle(handle)).toBeDefined();
			expect(resourceInternals(harness.backend).children.has(childId)).toBe(true);
			await harness.backend.flushResourceObservations(childId);
			await harness.backend.dispose(handle);
			expect(attempts).toBe(2);
			expect(harness.launcher.cleanupExited).toHaveBeenCalledTimes(1);
			expect(harness.launcher.terminate).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});

	it("does not infer exit from disconnection, terminal API failure, or a missing handle", async () => {
		const observe = vi.fn(async (_context: ProcessResourceLifecycleContext, _event: ProcessResourceObservation) => {});
		const harness = resourceHarness({ prepare: async () => {}, activate: async () => {}, observe });
		const handle = await harness.backend.launch(launchInput("no-exit-proof", harness.cwd));
		harness.backend.detach(handle);
		vi.mocked(ChildRpcClient.prototype.connect).mockRejectedValue(new Error("socket unavailable"));
		vi.mocked(harness.launcher.cleanupExited).mockResolvedValue(false);

		await expect(harness.backend.dispose(handle)).rejects.toThrow(/socket unavailable/);
		await expect(harness.backend.dispose({ kind: "process", handle: "missing-process-handle" })).rejects.toThrow();
		expect(observe).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ kind: "process-exited" }));
		expect(harness.launcher.terminate).not.toHaveBeenCalled();
	});

	it("delays childExited for linked siblings until force-kill exit acknowledgment", async () => {
		const seen: ProcessResourceObservation[] = [];
		const indexes: ProcessResourceObservation[] = [];
		let exitAttempts = 0;
		const lifecycle: ProcessResourceLifecycle = {
			prepare: async () => {},
			activate: async () => {},
			observe: vi.fn(async (_context, event) => {
				if (event.kind === "run-index-closed") indexes.push(event);
				if (event.kind !== "process-exited") return;
				seen.push(event);
				if (exitAttempts++ === 0) throw new Error("force-kill receipt unavailable");
			}),
		};
		const harness = resourceHarness(lifecycle);
		const parent = await harness.backend.launch(launchInput("force-parent", harness.cwd));
		await harness.backend.assign(parent, { runId: "force-sibling", prompt: "linked run" });
		const forceKill = vi.fn(async (_handle: LauncherHandle) => {});
		harness.launcher.forceKill = forceKill;
		vi.mocked(harness.launcher.terminate).mockRejectedValue(new Error("graceful exit unconfirmed"));
		const parentRun = resourceInternals(harness.backend).runs.get(parent.handle);
		const siblingRun = resourceInternals(harness.backend).runs.get("force-sibling");

		await expect(harness.backend.enforceTerminate(parent, 0)).resolves.toMatchObject({ processExited: true });
		expect(parentRun?.status?.childExited).toBeUndefined();
		expect(siblingRun?.status?.childExited).toBeUndefined();
		expect(forceKill).toHaveBeenCalledTimes(1);
		expect(ChildRpcClient.prototype.quiesceRunIndex).not.toHaveBeenCalled();
		expect(indexes).toEqual([
			{
				kind: "run-index-closed",
				closure: { state: "incomplete", reason: "observation-failed", closedAt: expect.any(Number) },
			},
		]);
		expect(resourceInternals(harness.backend).children.has(childIdFor(harness.backend, parent))).toBe(true);

		await harness.backend.enforceTerminate(parent, 0);

		expect(seen).toHaveLength(2);
		expect(seen[1]).toBe(seen[0]);
		expect(seen[0]).toMatchObject({ kind: "process-exited", proof: "force-kill" });
		expect(forceKill).toHaveBeenCalledTimes(1);
		expect(parentRun?.status?.childExited).toBe(true);
		expect(siblingRun?.status?.childExited).toBe(true);
	});

	it("keeps no-observer mailbox notification behavior synchronous", async () => {
		const harness = resourceHarness();
		const handle = await harness.backend.launch(launchInput("sync-parent", harness.cwd));
		const listener = vi.fn();
		harness.backend.subscribeAssignments(handle, listener);

		emitMailboxAssignment(harness.backend, handle, "sync-mailbox-run");

		expect(listener).toHaveBeenCalledExactlyOnceWith({ runId: "sync-mailbox-run" });
		await harness.backend.dispose(handle);
	});
});
