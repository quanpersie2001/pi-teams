import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	SessionResourceBudget,
	type SessionResourceBudgetCheckpoint,
} from "../../extension-src/pi-teams/app/session-resource-budget.js";
import {
	type AgentBackendHandle,
	AgentLaunchCleanupPendingError,
	type AgentLaunchInput,
	type WorkerPromptPolicy,
} from "../../extension-src/pi-teams/domain/backend.js";
import type { ChildEvent, ChildSessionUsage, ChildState } from "../../extension-src/pi-teams/domain/child-protocol.js";
import type { ChildLaunchSpec, ProcessLauncher } from "../../extension-src/pi-teams/domain/process-launcher.js";
import type {
	ProcessResourceLifecycle,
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
	const promise = new Promise<T>((resolvePromise) => {
		resolve = resolvePromise;
	});
	return { promise, resolve };
}

interface BackendInternals {
	runs: Map<
		string,
		{
			child?: {
				bootstrap: { childId: string; socketPath: string };
				client: ChildRpcClient;
				snapshot?: ChildState;
			};
		}
	>;
}

interface WorkerPromptHarness {
	backend: ProcessAgentExecutionBackend;
	cwd: string;
	root: string;
	launcher: ProcessLauncher;
	launches: ChildLaunchSpec[];
	states: Map<string, ChildState>;
}

function childState(childId: string, pid: number, usage?: ChildSessionUsage): ChildState {
	return {
		childId,
		pid,
		execution: "idle",
		transcript: { items: [], cursor: 0, offset: 0, truncated: false },
		seq: 1,
		...(usage
			? {
					focus: {
						cwd: "/fixture/project",
						thinking: "off",
						sessionUsage: usage,
						capabilities: { models: [], thinking: [], commands: [] },
					},
				}
			: {}),
	};
}

function workerPromptHarness(
	options: {
		resourceLifecycle?: ProcessResourceLifecycle;
		makeState?: (childId: string, pid: number) => ChildState;
	} = {},
): WorkerPromptHarness {
	const root = mkdtempSync(join(tmpdir(), "worker-prompt-policy-"));
	roots.push(root);
	const cwd = join(root, "project");
	mkdirSync(cwd);
	const states = new Map<string, ChildState>();
	const launches: ChildLaunchSpec[] = [];
	let pid = 25_000;
	const launcher: ProcessLauncher = {
		kind: "headless",
		available: vi.fn(async () => true),
		async launch(spec) {
			launches.push(spec);
			const bootstrap = JSON.parse(readFileSync(spec.env.PI_TEAMS_BOOTSTRAP as string, "utf8")) as {
				childId: string;
				socketPath: string;
			};
			states.set(
				bootstrap.socketPath,
				options.makeState?.(bootstrap.childId, pid) ?? childState(bootstrap.childId, pid),
			);
			return { kind: "headless", childId: spec.childId, pid: pid++ };
		},
		alive: vi.fn(async () => true),
		cleanupExited: vi.fn(async () => false),
		terminate: vi.fn(async () => {}),
	};
	const backend = new ProcessAgentExecutionBackend({
		launchers: [launcher],
		connectTimeoutMs: 100,
		...(options.resourceLifecycle !== undefined ? { resourceLifecycle: options.resourceLifecycle } : {}),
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
	vi.spyOn(ChildRpcClient.prototype, "prompt").mockResolvedValue();
	vi.spyOn(ChildRpcClient.prototype, "admitAssignment").mockResolvedValue();
	return { backend, cwd, root, launcher, launches, states };
}

async function accountingHarness(resourceLifecycle?: ProcessResourceLifecycle) {
	const harness = workerPromptHarness({
		...(resourceLifecycle ? { resourceLifecycle } : {}),
		makeState: (childId, pid) =>
			childState(childId, pid, {
				scope: "session",
				sourceId: `native:${createHash("sha256").update(childId).digest("hex")}`,
				tokensComplete: true,
				cacheWarmingDisabled: true,
				inputTokens: 0,
				outputTokens: 0,
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
				cost: 0,
			}),
	});
	let checkpoint: SessionResourceBudgetCheckpoint | undefined;
	const scope = new SessionResourceBudget({
		limits: { maxRuns: 4, maxWallSeconds: 0, maxTokens: 100, maxCost: 10 },
		store: {
			load: () => undefined,
			persist: (value) => {
				checkpoint = structuredClone(value);
			},
		},
		assertWritable: () => {},
		onStop: () => {},
		getLeadUsage: async () => ({
			scope: "session",
			sourceId: `native:${"a".repeat(64)}`,
			tokensComplete: true,
			inputTokens: 0,
			outputTokens: 0,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			cost: 0,
		}),
	});
	await scope.observeLead();
	await scope.reserveRun("observed");
	await scope.reserveRun("next-worker");
	harness.backend.setWorkerPromptPolicy(scope.workerPromptPolicy);
	return { ...harness, scope, checkpoint: () => checkpoint };
}

function launchInput(runId: string, cwd: string): AgentLaunchInput {
	return {
		runId,
		type: "worker-prompt-policy-test",
		description: "worker prompt policy fixture",
		prompt: "SECRET PROMPT: do not pass to policy",
		systemPrompt: "SECRET SYSTEM PROMPT",
		promptMode: "append",
		cwd,
		configCwd: cwd,
		background: true,
	};
}

function internals(backend: ProcessAgentExecutionBackend): BackendInternals {
	return backend as unknown as BackendInternals;
}

function childFor(backend: ProcessAgentExecutionBackend, handle: AgentBackendHandle) {
	const child = internals(backend).runs.get(handle.handle)?.child;
	if (!child) throw new Error(`No attached child for ${handle.handle}`);
	return child;
}

function emitMailboxAssignment(backend: ProcessAgentExecutionBackend, handle: AgentBackendHandle, runId: string): void {
	const child = childFor(backend, handle);
	const listeners = (child.client as unknown as { listeners: Set<(event: ChildEvent) => void> }).listeners;
	const event: ChildEvent = {
		type: "event",
		seq: Date.now(),
		childId: child.bootstrap.childId,
		event: "mailbox_assignment",
		payload: { runId },
	};
	for (const listener of [...listeners]) listener(event);
}

function nativeUsage(inputTokens: number): ChildSessionUsage {
	return {
		scope: "session",
		sourceId: `native:${"a".repeat(64)}`,
		inputTokens,
		outputTokens: 23,
		cacheReadTokens: 31,
		cacheWriteTokens: 7,
		tokensComplete: false,
		cost: 0.125,
	};
}

describe("worker prompt policy", () => {
	it("waits for deferred policy admission before issuing the actual RPC prompt", async () => {
		const harness = workerPromptHarness();
		const entered = deferred<void>();
		const gate = deferred<void>();
		const policy: WorkerPromptPolicy = {
			admit: vi.fn(async () => {
				entered.resolve();
				await gate.promise;
			}),
		};
		harness.backend.setWorkerPromptPolicy(policy);

		const launching = harness.backend.launch(launchInput("deferred-admit", harness.cwd));
		await entered.promise;
		expect(ChildRpcClient.prototype.prompt).not.toHaveBeenCalled();
		gate.resolve();
		const handle = await launching;

		expect(ChildRpcClient.prototype.prompt).toHaveBeenCalledExactlyOnceWith(
			"deferred-admit",
			"SECRET PROMPT: do not pass to policy",
		);
		const bootstrapPath = harness.launches[0]?.env.PI_TEAMS_BOOTSTRAP as string;
		const bootstrap = JSON.parse(readFileSync(bootstrapPath, "utf8")) as Record<string, unknown>;
		expect(bootstrap).not.toHaveProperty("workerPromptPolicy");
		expect(harness.backend.serializeHandle(handle)).not.toHaveProperty("workerPromptPolicy");
		await harness.backend.dispose(handle);
	});

	it.each(["initial launch", "cold resume"])("denies %s before prompt and preserves verified cleanup", async (mode) => {
		const harness = workerPromptHarness();
		const policy: WorkerPromptPolicy = {
			admit: vi.fn(async () => {
				throw new Error("worker budget denied");
			}),
		};
		harness.backend.setWorkerPromptPolicy(policy);
		const runId = mode === "initial launch" ? "denied-initial" : "denied-resume";

		if (mode === "initial launch") {
			await expect(harness.backend.launch(launchInput(runId, harness.cwd))).rejects.toThrow("worker budget denied");
		} else {
			const sessionDir = join(harness.root, "saved-session");
			mkdirSync(sessionDir);
			const sessionFile = join(sessionDir, "native.jsonl");
			writeFileSync(
				join(sessionDir, "bootstrap.json"),
				JSON.stringify({ configCwd: harness.cwd, systemPrompt: "saved system prompt", promptMode: "append" }),
			);
			await expect(
				harness.backend.resume({
					runId,
					sessionFile,
					prompt: "SECRET RESUME PROMPT",
					cwd: harness.cwd,
					background: true,
				}),
			).rejects.toThrow("worker budget denied");
		}

		expect(ChildRpcClient.prototype.prompt).not.toHaveBeenCalled();
		expect(harness.launcher.terminate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: "headless" }));
		expect(harness.backend.serializeHandle({ kind: "process", handle: runId })).toBeUndefined();
		expect(internals(harness.backend).runs.has(runId)).toBe(false);
		expect(harness.launches).toHaveLength(1);
	});

	it("retains an owned cleanup receipt when denial cleanup cannot be verified", async () => {
		const observed: ProcessResourceObservation[] = [];
		const lifecycle: ProcessResourceLifecycle = {
			prepare: async () => {},
			activate: async () => {},
			observe: async (_context, event) => {
				observed.push(event);
			},
		};
		const harness = workerPromptHarness({ resourceLifecycle: lifecycle });
		harness.backend.setWorkerPromptPolicy({
			admit: async () => {
				throw new Error("denied with cleanup pending");
			},
		});
		vi.mocked(harness.launcher.terminate).mockRejectedValueOnce(new Error("termination unverified"));

		const failure = await harness.backend
			.launch(launchInput("denied-cleanup-pending", harness.cwd))
			.catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(AgentLaunchCleanupPendingError);
		if (!(failure instanceof AgentLaunchCleanupPendingError)) throw new Error("Missing retained cleanup receipt");
		expect(harness.backend.serializeHandle(failure.handle)).toMatchObject({
			kind: "process",
			childId: expect.any(String),
			launcher: expect.objectContaining({ childId: expect.any(String) }),
		});
		expect(ChildRpcClient.prototype.prompt).not.toHaveBeenCalled();
		expect(observed).toEqual([]);
		expect(internals(harness.backend).runs.has("denied-cleanup-pending")).toBe(false);

		await harness.backend.dispose(failure.handle);
		expect(harness.backend.serializeHandle(failure.handle)).toBeUndefined();
		expect(observed).toEqual([
			expect.objectContaining({ kind: "run-index-closed", closure: expect.objectContaining({ state: "incomplete" }) }),
			expect.objectContaining({ kind: "process-exited", proof: "launcher-terminate" }),
		]);
		expect(observed[0]).not.toHaveProperty("producerProof");
	});

	it("denies retained assignment before indexing or publishing a new run and leaves the old outcome intact", async () => {
		const indexed: string[] = [];
		const lifecycle: ProcessResourceLifecycle = {
			prepare: async () => {},
			activate: async () => {},
			observe: async (_context, event) => {
				if (event.kind === "run-index") indexed.push(event.runId);
			},
		};
		const harness = workerPromptHarness({ resourceLifecycle: lifecycle });
		let denyRetained = true;
		const policy: WorkerPromptPolicy = {
			admit: async ({ runId }) => {
				if (runId === "retained-denied" && denyRetained) throw new Error("retained worker denied");
			},
		};
		harness.backend.setWorkerPromptPolicy(policy);
		const parent = await harness.backend.launch(launchInput("retained-parent", harness.cwd));
		const child = childFor(harness.backend, parent);
		const state = harness.states.get(child.bootstrap.socketPath);
		if (!state) throw new Error("Missing native state fixture");
		state.seq += 1;
		state.lastOutcome = { runId: parent.handle, status: "completed", result: "previous result" };
		const oldOutcome = await harness.backend.status(parent);
		expect(oldOutcome).toMatchObject({ state: "completed", result: "previous result" });
		const prompt = vi.mocked(ChildRpcClient.prototype.prompt);
		prompt.mockClear();

		await expect(
			harness.backend.assign(parent, { runId: "retained-denied", prompt: "must not be sent" }),
		).rejects.toThrow("retained worker denied");

		expect(prompt).not.toHaveBeenCalled();
		expect(indexed).not.toContain("retained-denied");
		expect(internals(harness.backend).runs.has("retained-denied")).toBe(false);
		expect(await harness.backend.status(parent)).toEqual(oldOutcome);

		denyRetained = false;
		await harness.backend.assign(parent, { runId: "retained-denied", prompt: "retry after admission" });
		expect(indexed).toContain("retained-denied");
		expect(prompt).toHaveBeenCalledExactlyOnceWith("retained-denied", "retry after admission", {});
		await harness.backend.dispose(parent);
	});

	it("captures policy before allocation awaits and retains it after the setter is replaced", async () => {
		const harness = workerPromptHarness();
		const model = deferred<{ model: string }>();
		vi.mocked(harness.backend.prepareModel).mockReturnValue(model.promise);
		const policyA: WorkerPromptPolicy = { admit: vi.fn(async () => {}) };
		const policyB: WorkerPromptPolicy = {
			admit: vi.fn(async () => {
				throw new Error("wrong policy");
			}),
		};
		harness.backend.setWorkerPromptPolicy(policyA);
		const launching = harness.backend.launch(launchInput("captured-policy-parent", harness.cwd));
		harness.backend.setWorkerPromptPolicy(policyB);
		model.resolve({ model: "fixture/model" });
		const parent = await launching;

		await harness.backend.assign(parent, { runId: "captured-policy-next", prompt: "continue" });

		expect(policyA.admit).toHaveBeenCalledTimes(2);
		expect(policyA.admit).toHaveBeenLastCalledWith(expect.objectContaining({ runId: "captured-policy-next" }));
		expect(policyB.admit).not.toHaveBeenCalled();
		await harness.backend.dispose(parent);
	});

	it("rechecks retained child control after deferred policy admission", async () => {
		const entered = deferred<void>();
		const gate = deferred<void>();
		const indexed: string[] = [];
		const lifecycle: ProcessResourceLifecycle = {
			prepare: async () => {},
			activate: async () => {},
			observe: async (_context, event) => {
				if (event.kind === "run-index") indexed.push(event.runId);
			},
		};
		const harness = workerPromptHarness({ resourceLifecycle: lifecycle });
		harness.backend.setWorkerPromptPolicy({
			admit: async ({ runId }) => {
				if (runId !== "scope-lost-next") return;
				entered.resolve();
				await gate.promise;
			},
		});
		const parent = await harness.backend.launch(launchInput("scope-lost-parent", harness.cwd));
		const prompt = vi.mocked(ChildRpcClient.prototype.prompt);
		prompt.mockClear();
		const assigning = harness.backend.assign(parent, { runId: "scope-lost-next", prompt: "must not be sent" });
		await entered.promise;
		harness.backend.detach(parent);
		gate.resolve();

		await expect(assigning).rejects.toThrow(/authenticated connection/);
		expect(prompt).not.toHaveBeenCalled();
		expect(indexed).not.toContain("scope-lost-next");
		expect(internals(harness.backend).runs.has("scope-lost-next")).toBe(false);
		await harness.backend.dispose(parent);
	});

	it("refreshes mailbox state and denies before sending admit_assignment", async () => {
		const order: string[] = [];
		const harness = workerPromptHarness();
		const policy: WorkerPromptPolicy = {
			admit: vi.fn(async ({ runId }) => {
				if (runId === "mailbox-denied") {
					order.push("policy");
					throw new Error("mailbox worker denied");
				}
			}),
		};
		harness.backend.setWorkerPromptPolicy(policy);
		const parent = await harness.backend.launch(launchInput("mailbox-parent", harness.cwd));
		const prompt = vi.mocked(ChildRpcClient.prototype.prompt);
		prompt.mockClear();
		emitMailboxAssignment(harness.backend, parent, "mailbox-denied");
		await new Promise<void>((resolve) => setImmediate(resolve));

		const stateImplementation = vi.mocked(ChildRpcClient.prototype.state).getMockImplementation();
		if (!stateImplementation) throw new Error("Missing state RPC fixture");
		vi.mocked(ChildRpcClient.prototype.state).mockImplementation(async function (this: ChildRpcClient) {
			order.push("state");
			return stateImplementation.call(this);
		});
		const admit = vi.mocked(ChildRpcClient.prototype.admitAssignment);
		admit.mockImplementation(async () => {
			order.push("admit_assignment");
		});

		await expect(harness.backend.admitAssignment({ kind: "process", handle: "mailbox-denied" })).rejects.toThrow(
			"mailbox worker denied",
		);

		expect(order).toEqual(["state", "policy"]);
		expect(admit).not.toHaveBeenCalled();
		expect(prompt).not.toHaveBeenCalled();
		expect(internals(harness.backend).runs.has("mailbox-denied")).toBe(true);
		await harness.backend.dispose(parent);
	});

	it("passes copied cumulative session usage, not the per-run usage projection", async () => {
		const firstUsage = nativeUsage(100);
		const harness = workerPromptHarness({
			makeState: (childId, pid) => ({
				...childState(childId, pid, firstUsage),
				usage: { inputTokens: 4, outputTokens: 5, cacheReadTokens: 6, cacheWriteTokens: 7, totalTokens: 15 },
			}),
		});
		const inputs: Parameters<WorkerPromptPolicy["admit"]>[0][] = [];
		harness.backend.setWorkerPromptPolicy({
			admit: async (input) => {
				inputs.push(input);
			},
		});
		const parent = await harness.backend.launch(launchInput("usage-parent", harness.cwd));
		const child = childFor(harness.backend, parent);
		const storedSessionUsage = child.snapshot?.focus?.sessionUsage;
		expect(inputs[0]?.usage).toEqual(firstUsage);
		expect(inputs[0]?.usage).not.toBe(storedSessionUsage);
		expect(inputs[0]?.usage).not.toEqual(child.snapshot?.usage);
		expect(Object.keys(inputs[0] ?? {}).sort()).toEqual(["childId", "runId", "usage"]);
		expect(JSON.stringify(inputs[0])).not.toContain("SECRET PROMPT");
		expect(JSON.stringify(inputs[0])).not.toContain(harness.cwd);

		const updatedUsage = nativeUsage(250);
		const state = harness.states.get(child.bootstrap.socketPath);
		if (!state?.focus) throw new Error("Missing native session usage fixture");
		state.seq += 1;
		state.focus.sessionUsage = updatedUsage;
		await harness.backend.assign(parent, { runId: "usage-retained", prompt: "next" });
		expect(inputs[1]?.usage).toEqual(updatedUsage);
		expect(inputs[1]?.usage).not.toBe(child.snapshot?.focus?.sessionUsage);
		expect(inputs[1]?.usage).not.toEqual(child.snapshot?.usage);
		await harness.backend.dispose(parent);
	});

	it("denies the next prompt and persists unknown coverage when an admitted producer cannot be refreshed", async () => {
		const fx = await accountingHarness();
		const first = await fx.backend.launch(launchInput("observed", fx.cwd));
		const originalState = vi.mocked(ChildRpcClient.prototype.state).getMockImplementation();
		if (!originalState) throw new Error("Missing state fixture");
		try {
			vi.mocked(ChildRpcClient.prototype.state).mockRejectedValueOnce(new Error("state channel lost"));
			await fx.backend.status(first);
			expect(fx.checkpoint()?.snapshot.coverage).toEqual({ tokens: false, cost: false });
			await expect(fx.backend.launch(launchInput("next-worker", fx.cwd))).rejects.toThrow();
			expect(ChildRpcClient.prototype.prompt).toHaveBeenCalledTimes(1);
		} finally {
			vi.mocked(ChildRpcClient.prototype.state).mockImplementation(originalState);
			await fx.backend.dispose(first);
			await fx.scope.flushAndClose();
		}
	});

	it("invalidates accounting before a failed exit-receipt write, retaining that receipt and denying another prompt", async () => {
		let failExit = true;
		const lifecycle: ProcessResourceLifecycle = {
			prepare: async () => {},
			activate: async () => {},
			observe: async (_context, event) => {
				if (event.kind === "process-exited" && failExit) throw new Error("exit receipt unavailable");
			},
		};
		const fx = await accountingHarness(lifecycle);
		const first = await fx.backend.launch(launchInput("observed", fx.cwd));
		let pending: AgentBackendHandle | undefined;
		try {
			await expect(fx.backend.dispose(first)).rejects.toThrow(/observation failed/);
			expect(fx.backend.serializeHandle(first)).toBeDefined();
			expect(fx.checkpoint()?.snapshot.coverage).toEqual({ tokens: false, cost: false });
			const failure = await fx.backend.launch(launchInput("next-worker", fx.cwd)).catch((error: unknown) => error);
			expect(failure).toBeInstanceOf(Error);
			if (failure instanceof AgentLaunchCleanupPendingError) pending = failure.handle;
			expect(ChildRpcClient.prototype.prompt).toHaveBeenCalledTimes(1);
		} finally {
			failExit = false;
			await fx.backend.dispose(first);
			if (pending) await fx.backend.dispose(pending);
			await fx.scope.flushAndClose();
		}
	});

	it("keeps child mailbox metadata on its original publisher and excludes payload content", async () => {
		const fx = workerPromptHarness();
		const first = vi.fn();
		const replacement = vi.fn();
		fx.backend.setCausalTrace(first);
		const handle = await fx.backend.launch(launchInput("traced", fx.cwd));
		fx.backend.setCausalTrace(replacement);
		const child = childFor(fx.backend, handle);
		const listeners = (child.client as unknown as { listeners: Set<(event: ChildEvent) => void> }).listeners;
		for (const listener of [...listeners])
			listener({
				type: "event",
				seq: 100,
				childId: child.bootstrap.childId,
				event: "mailbox_trace",
				payload: { direction: "received", messageId: "message-1", text: "SECRET_TEXT", hmac: "SECRET_HMAC" },
			});
		expect(first).toHaveBeenCalledWith({ event: "message.received", messageId: "message-1" });
		expect(replacement).not.toHaveBeenCalled();
		expect(JSON.stringify(first.mock.calls)).not.toContain("SECRET");
		await fx.backend.dispose(handle);
	});
	it("preserves launch, retained, and mailbox behavior without a policy", async () => {
		const harness = workerPromptHarness();
		const order: string[] = [];
		const stateImplementation = vi.mocked(ChildRpcClient.prototype.state).getMockImplementation();
		const admitImplementation = vi.mocked(ChildRpcClient.prototype.admitAssignment).getMockImplementation();
		if (!stateImplementation || !admitImplementation) throw new Error("Missing RPC fixture implementations");
		vi.mocked(ChildRpcClient.prototype.state).mockImplementation(async function (this: ChildRpcClient) {
			order.push("state");
			return stateImplementation.call(this);
		});
		vi.mocked(ChildRpcClient.prototype.prompt).mockImplementation(async () => {
			order.push("prompt");
		});
		vi.mocked(ChildRpcClient.prototype.admitAssignment).mockImplementation(async function (
			this: ChildRpcClient,
			runId,
		) {
			order.push("admit_assignment");
			return admitImplementation.call(this, runId);
		});

		const parent = await harness.backend.launch(launchInput("no-policy-parent", harness.cwd));
		expect(order).toEqual(["prompt", "state"]);
		order.length = 0;
		await harness.backend.assign(parent, { runId: "no-policy-retained", prompt: "continue" });
		expect(order).toEqual(["prompt", "state"]);
		order.length = 0;
		await harness.backend.admitAssignment(parent);
		expect(order).toEqual(["admit_assignment"]);
		await harness.backend.dispose(parent);
	});
});
