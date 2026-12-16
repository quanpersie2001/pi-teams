import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	events: [] as string[],
	app: undefined as unknown,
	appOptions: undefined as unknown,
	settings: {
		peers: { enabled: true, scope: "project", policy: {} },
		tasks: { reminders: false, autoCascade: false },
		backend: {},
		rememberAgents: true,
	},
	loadSettings: vi.fn(),
	startPeerRuntime: vi.fn(),
	createApp: vi.fn(),
	shutdown: vi.fn(),
	uiCount: 0,
	uiTasks: [] as Array<{ create: (input: unknown) => unknown }>,
	rpcCount: 0,
	boardCount: 0,
	executionCount: 0,
	automationCount: 0,
	harnessId: 0,
}));

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@earendil-works/pi-coding-agent")>();
	return { ...actual, getAgentDir: () => "/tmp/pi-teams-native-session-lifecycle-agent" };
});
vi.mock("../../extension-src/pi-teams/app/focus-service.js", () => ({ createAgentFocusPort: () => ({}) }));
vi.mock("../../extension-src/pi-teams/app/index.js", () => ({
	createPiSubagentsApp: (options: unknown) => {
		mocks.appOptions = options;
		return mocks.createApp(options);
	},
}));
vi.mock("../../extension-src/pi-teams/app/task-automation-service.js", () => ({
	TaskAutomationService: class {
		private readonly id = ++mocks.automationCount;
		constructor() {
			mocks.events.push(`automation:create:${this.id}`);
		}
		dispose() {
			mocks.events.push(`automation:dispose:${this.id}`);
		}
	},
}));
vi.mock("../../extension-src/pi-teams/app/task-board-service.js", () => ({
	TaskBoardService: class {
		readonly id = ++mocks.boardCount;
		constructor() {
			mocks.events.push(`board:create:${this.id}`);
		}
		dispose() {
			mocks.events.push(`board:dispose:${this.id}`);
		}
		list() {
			return [];
		}
		subscribe() {
			return () => {};
		}
		watch() {
			return () => {};
		}
		create() {
			mocks.events.push(`board:task-create:${this.id}`);
		}
		update() {}
		cancel() {}
	},
}));
vi.mock("../../extension-src/pi-teams/app/task-execution-service.js", () => ({
	TaskExecutionService: class {
		private readonly id = ++mocks.executionCount;
		constructor() {
			mocks.events.push(`execution:create:${this.id}`);
		}
		freezeAdmissions() {
			mocks.events.push(`execution:freeze:${this.id}`);
		}
		dispose() {
			mocks.events.push(`execution:dispose:${this.id}`);
		}
	},
}));
vi.mock("../../extension-src/pi-teams/app/worktree-service.js", () => ({ WorktreeService: class {} }));
vi.mock("../../extension-src/pi-teams/domain/config.js", () => ({ DEFAULT_SUBAGENTS_SETTINGS: mocks.settings }));
vi.mock("../../extension-src/pi-teams/pi/agent-files.js", () => ({
	loadAgentMarkdownFiles: vi.fn(),
	resolveAgentSourceDirs: () => [],
}));
vi.mock("../../extension-src/pi-teams/pi/agent-mention-autocomplete.js", () => ({
	installAgentMentionAutocomplete: vi.fn(),
	installTeammateMentionRouting: vi.fn(() => () => {}),
}));
vi.mock("../../extension-src/pi-teams/pi/child-guard.js", () => ({ shouldSkipExtensionInChildSession: () => false }));
vi.mock("../../extension-src/pi-teams/pi/cli-flag.js", () => ({
	DISABLE_PI_TEAMS_FLAG: "disable-pi-teams",
	isDisabledByCli: () => false,
}));
vi.mock("../../extension-src/pi-teams/pi/commands.js", () => ({
	registerAgentsCommand: vi.fn(),
	registerBackendCommand: vi.fn(),
}));
vi.mock("../../extension-src/pi-teams/pi/config-host.js", () => ({
	loadSubagentsSettings: (...args: unknown[]) => mocks.loadSettings(...args),
}));
vi.mock("../../extension-src/pi-teams/pi/delivery-host.js", () => ({
	createPiDeliveryHost: () => ({}),
	installLeadMailbox: vi.fn(() => () => {}),
}));
vi.mock("../../extension-src/pi-teams/pi/model-tools.js", () => ({ registerModelTools: vi.fn() }));
vi.mock("../../extension-src/pi-teams/pi/peer-runtime.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../extension-src/pi-teams/pi/peer-runtime.js")>()),
	startPeerRuntime: (...args: unknown[]) => mocks.startPeerRuntime(...args),
}));
vi.mock("../../extension-src/pi-teams/pi/peer-tools.js", () => ({
	registerPeerTools: vi.fn(),
	reviewHeldMessages: vi.fn(),
}));
vi.mock("../../extension-src/pi-teams/pi/process-backend.js", () => ({
	ProcessAgentExecutionBackend: class {
		setLauncherHint() {}
	},
	resolveLauncherHint: () => undefined,
	resolveSessionLauncherHint: () => undefined,
}));
vi.mock("../../extension-src/pi-teams/pi/registry-host.js", () => ({
	createSubagentRunStore: () => ({}),
	teamsArtifactDir: () => `/tmp/pi-teams-native-session-lifecycle-artifacts-${mocks.harnessId}`,
}));
vi.mock("../../extension-src/pi-teams/pi/rpc.js", () => ({
	wireSubagentsRpc: () => {
		const id = ++mocks.rpcCount;
		mocks.events.push(`rpc:create:${id}`);
		return {
			announceReady: () => mocks.events.push(`rpc:ready:${id}`),
			dispose: () => mocks.events.push(`rpc:dispose:${id}`),
		};
	},
}));
vi.mock("../../extension-src/pi-teams/pi/settings-command.js", () => ({ registerSettingsCommand: vi.fn() }));
vi.mock("../../extension-src/pi-teams/pi/task-reminders.js", () => ({
	TaskReminderCadence: class {
		turnStart() {}
		taskToolUsed() {}
		consume() {
			return false;
		}
	},
	summarizeRelevantTasks: () => undefined,
}));
vi.mock("../../extension-src/pi-teams/pi/tasks-tools.js", () => ({ createTasksTools: () => [] }));
vi.mock("../../extension-src/pi-teams/pi/teammate-routing.js", () => ({
	eligibleTeammateNames: () => [],
	isTeammateMessageAvailable: () => false,
}));
vi.mock("../../extension-src/pi-teams/pi/teams-host.js", () => ({ createPiTeamStore: () => ({}) }));
vi.mock("../../extension-src/pi-teams/pi/tools.js", () => ({
	registerLeadSendMessageTool: vi.fn(),
	registerSubagentTools: vi.fn(),
}));
vi.mock("../../extension-src/pi-teams/pi/transcript-host.js", () => ({ createPiTranscriptSource: () => ({}) }));
vi.mock("../../extension-src/pi-teams/pi/ui-host.js", () => ({
	installSubagentsUi: (_ctx: unknown, options: { tasks: { create: (input: unknown) => unknown } }) => {
		mocks.uiTasks.push(options.tasks);
		const id = ++mocks.uiCount;
		mocks.events.push(`ui:create:${id}`);
		return {
			openAgents: vi.fn(),
			openTasks: () => mocks.events.push(`ui:open-tasks:${id}`),
			setInlineAgentsVisible: vi.fn(),
			refresh: vi.fn(),
			isMainEditorFocused: () => false,
			dispose: () => mocks.events.push(`ui:dispose:${id}`),
		};
	},
}));
vi.mock("../../extension-src/pi-teams/pi/worktree-host.js", () => ({
	createGitRunner: () => vi.fn(),
	worktreeTmpRoot: () => "/tmp/pi-teams-native-session-lifecycle-worktrees",
}));

import extension from "../../extension-src/pi-teams/pi/index.js";

type LifecycleHandler = (event: unknown, ctx: ExtensionContext) => unknown;
type AppFixture = {
	manager: { currentSettings: unknown; teammateStatus: () => undefined };
	registry: { availableTypes: string[] };
	delivery: { finishSpawnBatch: () => void; handleSessionSwitch: () => void };
	teams: { teamDir: string; current: { members: never[] } };
	mailbox: undefined;
	updateSettings: (settings: unknown) => void;
	sessionStart: (sessionId: string) => Promise<void>;
	sessionShutdown: () => Promise<void>;
};

function createHarness() {
	mocks.harnessId++;
	const handlers = new Map<string, LifecycleHandler[]>();
	const api = {
		registerFlag: vi.fn(),
		registerCommand: vi.fn(),
		registerTool: vi.fn(),
		getCommands: () => [],
		sendMessage: vi.fn(),
		on(event: string, handler: LifecycleHandler) {
			const listeners = handlers.get(event) ?? [];
			listeners.push(handler);
			handlers.set(event, listeners);
			return () => {};
		},
		events: { on: () => () => {}, emit: async () => {}, subscribe: () => () => {} },
	} as unknown as ExtensionAPI;
	const makeContext = (initialSessionId: string) => {
		let sessionId = initialSessionId;
		const ctx = {
			mode: "rpc",
			sessionManager: {
				getSessionId: () => sessionId,
				getCwd: () => "/tmp/pi-teams-native-session-lifecycle-project",
			},
			ui: { notify: vi.fn() },
		} as unknown as ExtensionContext;
		return { ctx, setSessionId: (next: string) => (sessionId = next) };
	};
	const app: AppFixture = {
		manager: { currentSettings: mocks.settings, teammateStatus: () => undefined },
		registry: { availableTypes: [] },
		delivery: {
			finishSpawnBatch: () => {},
			handleSessionSwitch: () => mocks.events.push("delivery:switch"),
		},
		teams: { teamDir: "/tmp/pi-teams-native-session-lifecycle-team", current: { members: [] } },
		mailbox: undefined,
		updateSettings: vi.fn(),
		sessionStart: async (sessionId: string) => {
			mocks.events.push(`app:start:${sessionId}`);
		},
		sessionShutdown: async () => {
			mocks.events.push("app:shutdown");
			await mocks.shutdown();
		},
	};
	mocks.createApp.mockReturnValue(app);
	mocks.app = app;
	mocks.loadSettings.mockImplementation(async () => mocks.settings);
	mocks.startPeerRuntime.mockResolvedValue(undefined);
	extension(api);
	const emit = async (type: string, ctx: ExtensionContext) => {
		for (const handler of [...(handlers.get(type) ?? [])]) await handler({ type }, ctx);
	};
	return { emit, makeContext, app };
}

function deferred<T>() {
	let resolve!: (value: T | PromiseLike<T>) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

function peer(sessionId: string, dispose: () => Promise<void> = async () => {}) {
	return {
		discovery: {} as never,
		messaging: {} as never,
		projectId: sessionId,
		setActivity: async () => {},
		dispose,
	};
}

describe("native session lifecycle fencing", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.events.length = 0;
		mocks.uiCount = 0;
		mocks.uiTasks.length = 0;
		mocks.rpcCount = 0;
		mocks.boardCount = 0;
		mocks.executionCount = 0;
		mocks.automationCount = 0;
		mocks.shutdown.mockResolvedValue(undefined);
	});

	it.each(["session_before_switch", "session_shutdown"] as const)(
		"invalidates paused peer creation on %s before app teardown and disposes the stale peer without old UI/RPC startup",
		async (teardownEvent) => {
			const { emit, makeContext } = createHarness();
			const oldCtx = makeContext("native-old");
			const newCtx = makeContext("native-new");
			const creation = deferred<ReturnType<typeof peer>>();
			const disposal = deferred<void>();
			const peerStarted = deferred<void>();
			const oldPeer = peer("native-old", () => {
				mocks.events.push("peer:dispose:native-old");
				return disposal.promise;
			});
			mocks.startPeerRuntime.mockImplementation(async ({ ctx }: { ctx: ExtensionContext }) => {
				if (ctx === oldCtx.ctx) {
					peerStarted.resolve();
					return creation.promise;
				}
				return peer("native-new", async () => {
					mocks.events.push("peer:dispose:native-new");
				});
			});

			const oldStart = emit("session_start", oldCtx.ctx);
			await peerStarted.promise;
			const teardown = emit(teardownEvent, oldCtx.ctx);
			expect(mocks.events).toContain("app:shutdown");
			await teardown;
			const newStart = emit("session_start", newCtx.ctx);
			await newStart;
			const newUiCreatedAt = mocks.events.indexOf("ui:create:1");
			const newRpcCreatedAt = mocks.events.indexOf("rpc:create:1");

			creation.resolve(oldPeer);
			await vi.waitFor(() => expect(mocks.events).toContain("peer:dispose:native-old"));
			expect(mocks.events).not.toContain("app:start:native-old");
			expect(mocks.events.indexOf("ui:create:1")).toBe(newUiCreatedAt);
			expect(mocks.events.indexOf("rpc:create:1")).toBe(newRpcCreatedAt);
			disposal.resolve();
			await oldStart;
		},
	);

	it("keeps delayed old shutdown cleanup from disposing new handles or clearing the new context", async () => {
		const { emit, makeContext } = createHarness();
		const oldCtx = makeContext("native-old");
		const newCtx = makeContext("native-new");
		const peerDisposal = deferred<void>();
		const appShutdown = deferred<void>();
		mocks.shutdown.mockImplementation(() => appShutdown.promise);
		let oldDisposeCalls = 0;
		mocks.startPeerRuntime.mockImplementation(async ({ ctx }: { ctx: ExtensionContext }) => {
			const sessionId = ctx.sessionManager.getSessionId();
			if (sessionId === "native-old")
				return peer("native-old", () => {
					oldDisposeCalls++;
					mocks.events.push("peer:dispose:native-old");
					return oldDisposeCalls === 1 ? peerDisposal.promise : Promise.resolve();
				});
			return peer("native-new", async () => {
				mocks.events.push("peer:dispose:native-new");
			});
		});
		await emit("session_start", oldCtx.ctx);
		const teardown = emit("session_shutdown", oldCtx.ctx);
		expect(mocks.events).toContain("app:shutdown");
		const newStart = emit("session_start", newCtx.ctx);
		await Promise.resolve();
		expect(mocks.events).not.toContain("app:start:native-new");
		appShutdown.resolve();
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(mocks.events).not.toContain("app:start:native-new");
		peerDisposal.resolve();
		await Promise.all([teardown, newStart]);
		expect(mocks.events).toContain("app:start:native-new");

		const newHandlesStillActive = mocks.events.slice(mocks.events.indexOf("ui:create:2") + 1);
		expect(newHandlesStillActive).not.toContain("ui:dispose:2");
		expect(newHandlesStillActive).not.toContain("rpc:dispose:2");
		expect((mocks.appOptions as { getSessionId: () => string }).getSessionId()).toBe("native-new");
	});

	it("captures the context session ID before asynchronous settings loading", async () => {
		const { emit, makeContext } = createHarness();
		const context = makeContext("captured-session");
		const settingsLoad = deferred<typeof mocks.settings>();
		mocks.loadSettings.mockReturnValueOnce(settingsLoad.promise);
		const starting = emit("session_start", context.ctx);
		context.setSessionId("changed-during-await");
		settingsLoad.resolve(mocks.settings);
		await starting;
		expect(mocks.events).toContain("app:start:captured-session");
		expect(mocks.events).not.toContain("app:start:changed-during-await");
	});

	it("disposes detached RPC and UI handles exactly once during session switching", async () => {
		const { emit, makeContext } = createHarness();
		const oldContext = makeContext("native-old");
		await emit("session_start", oldContext.ctx);
		await emit("session_before_switch", oldContext.ctx);
		await emit("session_start", makeContext("native-new").ctx);
		expect(mocks.events.filter((event) => event === "ui:dispose:1")).toHaveLength(1);
		expect(mocks.events.filter((event) => event === "rpc:dispose:1")).toHaveLength(1);
		expect(mocks.events).not.toContain("ui:dispose:2");
		expect(mocks.events).not.toContain("rpc:dispose:2");
	});

	it("does not retarget a retained old task UI callback to the new team's board", async () => {
		const { emit, makeContext } = createHarness();
		const oldContext = makeContext("native-old");
		await emit("session_start", oldContext.ctx);
		const oldTasks = mocks.uiTasks[0];
		if (!oldTasks) throw new Error("missing task UI port");
		await emit("session_before_switch", oldContext.ctx);
		await emit("session_start", makeContext("native-new").ctx);
		oldTasks.create({ title: "old queued action" });
		expect(mocks.events).not.toContain("board:task-create:2");
	});

	it("does not clear a replacement context when the SDK reuses its context object", async () => {
		const { emit, makeContext } = createHarness();
		const context = makeContext("native-old");
		await emit("session_start", context.ctx);
		const gate = deferred<void>();
		mocks.shutdown.mockReturnValueOnce(gate.promise);
		const shutdown = emit("session_shutdown", context.ctx);
		context.setSessionId("native-new");
		const start = emit("session_start", context.ctx);
		gate.resolve();
		await Promise.all([shutdown, start]);
		expect((mocks.appOptions as { getSessionId: () => string }).getSessionId()).toBe("native-new");
	});

	it("disposes a newly created peer if current app startup fails", async () => {
		const { emit, makeContext, app } = createHarness();
		const failure = new Error("app startup failed");
		const dispose = vi.fn(async () => {});
		mocks.startPeerRuntime.mockResolvedValueOnce(peer("failed-start", dispose));
		app.sessionStart = async () => {
			throw failure;
		};
		await expect(emit("session_start", makeContext("failed-start").ctx)).rejects.toBe(failure);
		expect(dispose).toHaveBeenCalledOnce();
		expect(mocks.uiCount).toBe(0);
		expect(mocks.rpcCount).toBe(0);
		expect((mocks.appOptions as { getSessionId: () => string }).getSessionId()).toBe("unknown-session");
	});

	it("retains startup and cleanup failures when peer disposal also fails", async () => {
		const { emit, makeContext, app } = createHarness();
		const startupError = new Error("startup failed");
		const cleanupError = new Error("peer cleanup failed");
		app.sessionStart = async () => {
			throw startupError;
		};
		mocks.startPeerRuntime.mockResolvedValueOnce(
			peer("failed-start", async () => {
				throw cleanupError;
			}),
		);
		const outcome = await emit("session_start", makeContext("failed-start").ctx).catch((error: unknown) => error);
		expect(outcome).toBeInstanceOf(AggregateError);
		expect((outcome as AggregateError).errors).toEqual([startupError, cleanupError]);
	});

	it("does not clear a reused new context after delayed failed-start peer cleanup", async () => {
		const { emit, makeContext, app } = createHarness();
		const context = makeContext("failed-start");
		const cleanupStarted = deferred<void>();
		const cleanupGate = deferred<void>();
		const failure = new Error("old startup failed");
		const normalStart = app.sessionStart;
		app.sessionStart = async (id) => {
			if (id === "failed-start") throw failure;
			await normalStart(id);
		};
		mocks.startPeerRuntime.mockResolvedValueOnce(
			peer("failed-start", async () => {
				cleanupStarted.resolve();
				await cleanupGate.promise;
			}),
		);
		const failedStart = emit("session_start", context.ctx).catch((error: unknown) => error);
		await cleanupStarted.promise;
		context.setSessionId("native-new");
		const newStart = emit("session_start", context.ctx);
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(mocks.events).not.toContain("app:start:native-new");
		cleanupGate.resolve();
		await newStart;
		expect(await failedStart).toBe(failure);
		expect((mocks.appOptions as { getSessionId: () => string }).getSessionId()).toBe("native-new");
	});

	it("retains task service and board after failed finalization until explicit shutdown retry", async () => {
		const { emit, makeContext } = createHarness();
		const oldCtx = makeContext("native-old");
		const nextCtx = makeContext("native-new");
		await emit("session_start", oldCtx.ctx);
		const failure = new Error("task settlement remains unresolved");
		mocks.shutdown.mockRejectedValueOnce(failure);
		await expect(emit("session_shutdown", oldCtx.ctx)).rejects.toBe(failure);
		expect(mocks.events).not.toContain("execution:dispose:1");
		expect(mocks.events).not.toContain("board:dispose:1");
		await expect(emit("session_start", nextCtx.ctx)).rejects.toBe(failure);
		await emit("session_shutdown", oldCtx.ctx);
		expect(mocks.events.filter((entry) => entry === "execution:dispose:1")).toHaveLength(1);
		expect(mocks.events.filter((entry) => entry === "board:dispose:1")).toHaveLength(1);
		await emit("session_start", nextCtx.ctx);
		expect(mocks.events).toContain("execution:create:2");
	});

	it("allows startup after an explicit successful retry of failed manager teardown", async () => {
		const { emit, makeContext } = createHarness();
		const oldContext = makeContext("native-old");
		const nextContext = makeContext("native-new");
		const failure = new Error("retryable manager cleanup");
		mocks.shutdown.mockRejectedValueOnce(failure);
		await expect(emit("session_shutdown", oldContext.ctx)).rejects.toBe(failure);
		await expect(emit("session_start", nextContext.ctx)).rejects.toBe(failure);
		await emit("session_shutdown", oldContext.ctx);
		await emit("session_start", nextContext.ctx);
		expect(mocks.events).toContain("app:start:native-new");
	});

	it.each(["session_before_switch", "session_shutdown"] as const)(
		"retains failed peer cleanup after %s until explicit retry succeeds",
		async (event) => {
			const { emit, makeContext } = createHarness();
			const context = makeContext("native-old");
			const next = makeContext("native-new");
			const failure = new Error("peer cleanup refused");
			const dispose = vi
				.fn()
				.mockRejectedValueOnce(failure)
				.mockRejectedValueOnce(failure)
				.mockResolvedValue(undefined);
			mocks.startPeerRuntime.mockResolvedValueOnce(peer("native-old", dispose));
			await emit("session_start", context.ctx);
			await expect(emit(event, context.ctx)).rejects.toBe(failure);
			await expect(emit("session_start", next.ctx)).rejects.toBe(failure);
			expect(mocks.events).not.toContain("app:start:native-new");
			await expect(emit(event, context.ctx)).rejects.toBe(failure);
			await emit(event, context.ctx);
			await emit("session_start", next.ctx);
			expect(dispose).toHaveBeenCalledTimes(3);
			expect(mocks.events).toContain("app:start:native-new");
		},
	);

	it("retries a failed startup's retained peer before initializing a new session", async () => {
		const { emit, makeContext, app } = createHarness();
		const startError = new Error("startup failed");
		const dispose = vi.fn().mockRejectedValueOnce(new Error("cleanup failed")).mockResolvedValue(undefined);
		mocks.startPeerRuntime.mockResolvedValueOnce(peer("failed-start", dispose));
		const originalStart = app.sessionStart;
		app.sessionStart = async () => {
			throw startError;
		};
		await expect(emit("session_start", makeContext("failed-start").ctx)).rejects.toBeInstanceOf(AggregateError);
		app.sessionStart = originalStart;
		await emit("session_start", makeContext("native-new").ctx);
		expect(dispose).toHaveBeenCalledTimes(2);
		expect(mocks.events).toContain("app:start:native-new");
	});

	it("retains partial peer construction cleanup before allowing a later session", async () => {
		const { PeerRuntimeCleanupPendingError } = await import("../../extension-src/pi-teams/pi/peer-runtime.js");
		const { emit, makeContext } = createHarness();
		const context = makeContext("failed-peer-construction");
		const next = makeContext("native-new");
		const failure = new Error("partial cleanup still failed");
		const dispose = vi.fn().mockRejectedValueOnce(failure).mockResolvedValue(undefined);
		const error = new PeerRuntimeCleanupPendingError([new Error("construction failed")], { dispose });
		mocks.startPeerRuntime.mockRejectedValueOnce(error);
		await expect(emit("session_start", context.ctx)).rejects.toBe(error);
		await expect(emit("session_start", next.ctx)).rejects.toBe(failure);
		expect(mocks.events).not.toContain("app:start:native-new");
		await emit("session_before_switch", context.ctx);
		await emit("session_start", next.ctx);
		expect(dispose).toHaveBeenCalledTimes(2);
		expect(mocks.events).toContain("app:start:native-new");
	});

	it("keeps a failed app shutdown as a fail-closed barrier for new startup", async () => {
		const { emit, makeContext } = createHarness();
		const context = makeContext("native-old");
		const nextContext = makeContext("native-new");
		const failure = new Error("native manager teardown failed");
		mocks.shutdown.mockRejectedValueOnce(failure);
		await expect(emit("session_shutdown", context.ctx)).rejects.toBe(failure);
		await expect(emit("session_start", nextContext.ctx)).rejects.toBe(failure);
		expect(mocks.events).not.toContain("app:start:native-new");
	});
});
