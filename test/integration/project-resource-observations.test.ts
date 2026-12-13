import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, onTestFailed, vi } from "vitest";
import { createPiSubagentsApp, type PiSubagentsApp } from "../../extension-src/pi-teams/app/index.js";
import { ProjectCleanupService } from "../../extension-src/pi-teams/app/project-cleanup-service.js";
import { TaskBoardService } from "../../extension-src/pi-teams/app/task-board-service.js";
import { TaskExecutionService } from "../../extension-src/pi-teams/app/task-execution-service.js";
import type { AgentBackendHandle } from "../../extension-src/pi-teams/domain/backend.js";
import type { ChildState } from "../../extension-src/pi-teams/domain/child-protocol.js";
import { sanitizeSettings } from "../../extension-src/pi-teams/domain/config.js";
import type { ChildLaunchSpec, ProcessLauncher } from "../../extension-src/pi-teams/domain/process-launcher.js";
import type {
	ProcessResourceLifecycle,
	ProcessResourceObservation,
} from "../../extension-src/pi-teams/domain/runtime-resource.js";
import type { WorkflowArtifactHandoffPort } from "../../extension-src/pi-teams/domain/workflow-artifact.js";
import { ChildRpcClient } from "../../extension-src/pi-teams/pi/child-rpc-client.js";
import { ProjectCleanupHostAdapter } from "../../extension-src/pi-teams/pi/cleanup-host.js";
import type { ScopedCleanupIdentity } from "../../extension-src/pi-teams/pi/cleanup-ownership.js";
import { createNativeCleanupSession } from "../../extension-src/pi-teams/pi/native-cleanup-session.js";
import { createNativeTaskPublication } from "../../extension-src/pi-teams/pi/native-task-publication.js";
import { ProcessAgentExecutionBackend } from "../../extension-src/pi-teams/pi/process-backend.js";
import { createProjectSessionController } from "../../extension-src/pi-teams/pi/project-session-controller.js";
import { createSubagentRunStore } from "../../extension-src/pi-teams/pi/registry-host.js";
import { createTaskArtifactHost } from "../../extension-src/pi-teams/pi/task-artifact-host.js";
import { createPiTeamStore } from "../../extension-src/pi-teams/pi/teams-host.js";
import { createWorkflowArtifactHost } from "../../extension-src/pi-teams/pi/workflow-artifact-host.js";

const roots: string[] = [];
const apps: PiSubagentsApp[] = [];
afterEach(async () => {
	for (const app of apps.splice(0)) await app.sessionShutdown().catch(() => {});
	vi.restoreAllMocks();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const identity: ScopedCleanupIdentity = {
	pid: process.pid,
	birthId: "resource-self",
	nonce: "123e4567-e89b-12d3-a456-426614174000",
	hostId: "b".repeat(64),
};
function fixture(
	transformWorkflow?: (port: WorkflowArtifactHandoffPort) => WorkflowArtifactHandoffPort,
	idFactory?: () => string,
	enableRetirement = false,
) {
	const cwd = mkdtempSync(join(tmpdir(), "project-observations-"));
	roots.push(cwd);
	mkdirSync(join(cwd, ".pi"));
	const host = new ProjectCleanupHostAdapter({ configCwd: cwd, getLockIdentity: () => identity });
	const ownership = { getSelfIdentity: async () => identity, proveOwner: async () => "live" as const };
	const controller = createProjectSessionController({
		configCwd: cwd,
		...(enableRetirement ? { runStore: () => store } : {}),
		ownership,
	});
	const states = new Map<string, ChildState>();
	const childLogs = new Map<string, Set<string>>();
	let pid = 25_000;
	const launcher: ProcessLauncher = {
		kind: "headless",
		available: async () => true,
		launch: vi.fn(async (spec: ChildLaunchSpec) => {
			const bootstrap = JSON.parse(readFileSync(spec.env.PI_TEAMS_BOOTSTRAP as string, "utf8")) as {
				socketPath: string;
			};
			const unit = (await host.readCatalog()).units.find((unit) => unit.childId === spec.childId);
			expect(unit).toMatchObject({
				phase: "active",
				runDirIdentity: expect.any(Object),
				sessionDirIdentity: expect.any(Object),
			});
			const childPid = pid++;
			states.set(bootstrap.socketPath, {
				childId: spec.childId,
				pid: childPid,
				execution: "idle",
				transcript: { items: [], cursor: 0, offset: 0, truncated: false },
				seq: 0,
			});
			childLogs.set(spec.childId, new Set());
			return { kind: "headless" as const, childId: spec.childId, pid: childPid };
		}),
		alive: async () => true,
		terminate: vi.fn(async () => {}),
		cleanupExited: vi.fn(async () => false),
	};
	const backend = new ProcessAgentExecutionBackend({ launchers: [launcher], connectTimeoutMs: 100 });
	vi.spyOn(backend, "prepareModel").mockResolvedValue({ model: "fixture/model" });
	function state(client: ChildRpcClient) {
		const socket = (client as unknown as { socketPath: string }).socketPath;
		const value = states.get(socket);
		if (!value) throw new Error("Missing fixture state");
		return value;
	}
	vi.spyOn(ChildRpcClient.prototype, "connect").mockImplementation(async function (this: ChildRpcClient) {
		return structuredClone(state(this));
	});
	vi.spyOn(ChildRpcClient.prototype, "state").mockImplementation(async function (this: ChildRpcClient) {
		return structuredClone(state(this));
	});
	vi.spyOn(ChildRpcClient.prototype, "control").mockImplementation(async function (this: ChildRpcClient) {
		return structuredClone(state(this));
	});
	vi.spyOn(ChildRpcClient.prototype, "admitAssignment").mockResolvedValue();

	vi.spyOn(ChildRpcClient.prototype, "prompt").mockImplementation(async function (this: ChildRpcClient, runId) {
		expect((await host.readCatalog()).units.some((unit) => unit.runIds.includes(runId))).toBe(true);
		const snapshot = state(this);
		childLogs.get(snapshot.childId)?.add(runId);
		Object.assign(snapshot, { execution: "running", currentRunId: runId });
	});
	vi.spyOn(ChildRpcClient.prototype, "quiesceRunIndex").mockImplementation(async function (this: ChildRpcClient) {
		const snapshot = state(this);
		const runIds = childLogs.get(snapshot.childId);
		if (!runIds) throw new Error("Missing independent fake child allocation log");
		return {
			version: 1,
			childId: snapshot.childId,
			pid: snapshot.pid,
			finalSeq: snapshot.seq,
			state: "complete",
			runIds: [...runIds].sort(),
		};
	});
	const store = createSubagentRunStore(cwd, {
		getHostId: () => controller.hostId,
		assertWritable: (writerId) => controller.assertWritable(writerId),
	});
	let workflowHost: ReturnType<typeof createWorkflowArtifactHost> | undefined;
	const app = createPiSubagentsApp({
		sources: [],
		loader: async () => [],
		settings: sanitizeSettings({ backgroundByDefault: true }),
		backends: [backend],
		cwd,
		configCwd: cwd,
		getSessionId: () => "observations-native",
		...(idFactory ? { managerOverrides: { idFactory } } : {}),
		createWorkflowArtifacts: (assertWritable) => {
			const port = createWorkflowArtifactHost({
				root: join(cwd, ".pi", "teams"),
				...(assertWritable ? { assertWritable } : {}),
			});
			workflowHost = port;
			return transformWorkflow ? transformWorkflow(port) : port;
		},
		sessionController: controller,
		runStore: store,
		createTeamStore: (sessionId, assertWritable) =>
			createPiTeamStore(cwd, sessionId, { ...(assertWritable ? { assertWritable } : {}) }),
	});
	apps.push(app);
	async function complete(handle: AgentBackendHandle) {
		const receipt = backend.serializeHandle(handle);
		if (!receipt) throw new Error("Missing live child receipt");
		const current = states.get(receipt.socketPath);
		if (!current) throw new Error("Missing native snapshot");
		const bootstrap = JSON.parse(readFileSync(join(receipt.runDir, "bootstrap.json"), "utf8")) as {
			sessionDir: string;
		};
		const sessionFile = join(bootstrap.sessionDir, "session.jsonl");
		writeFileSync(sessionFile, '{"type":"session","version":3,"id":"fixture"}\n');
		const resultFile = join(
			bootstrap.sessionDir,
			"runs",
			createHash("sha256").update(handle.handle).digest("hex"),
			"result.md",
		);
		mkdirSync(dirname(resultFile), { recursive: true });
		writeFileSync(resultFile, "full durable output");
		Object.assign(current, {
			execution: "idle",
			sessionFile,
			lastOutcome: { runId: handle.handle, status: "completed", result: "full durable output", resultFile },
		});
		delete current.currentRunId;
		await backend.status(handle);
		await app.manager.whenSettled(handle.handle);
		return { ...receipt, fullResultFile: resultFile, nativeSessionFile: sessionFile };
	}
	return {
		app,
		backend,
		launcher,
		host,
		controller,
		store,
		cwd,
		complete,
		ownership,
		workflowHost: () => {
			if (!workflowHost) throw new Error("Missing concrete workflow host");
			return workflowHost;
		},
	};
}

describe.skipIf(process.platform === "win32")("native backend observations into project catalog", () => {
	it("composes actual native sources, targeted shutdown and manual dryrun without enabling apply", async () => {
		const fx = fixture(undefined, undefined, true);
		await fx.app.sessionStart("observations-native");
		const team = fx.app.teams;
		const guard = fx.app.sessionWriteGuard();
		if (!team || !guard) throw new Error("Missing native task scope");
		const publication = createNativeTaskPublication({
			configCwd: fx.cwd,
			teamDir: team.teamDir,
			assertWritable: guard,
		});
		if (!publication) throw new Error("Native publisher was not installed");
		const board = new TaskBoardService({ teamDir: team.teamDir, self: "lead", assertWritable: guard, publication });
		const execution = new TaskExecutionService({ board, manager: fx.app.manager });
		const cleanup = createNativeCleanupSession({
			sessionId: "observations-native",
			controller: fx.controller,
			ownership: fx.ownership,
			manager: fx.app.manager,
			board,
			publication,
			runStore: fx.store,
			workflow: fx.workflowHost(),
		});
		try {
			expect((await cleanup.auditStartup())?.trigger).toBe("project_start");
			expect(await cleanup.auditStartup()).toBeUndefined();
			const run = await fx.app.manager.spawn({
				type: "general-purpose",
				name: "native-cleanup-worker",
				prompt: "fixture",
				run_in_background: true,
			});
			await vi.waitFor(() => expect(fx.app.manager.get(run.id)?.status).toBe("running"));
			const handle = fx.app.manager.get(run.id)?.handle;
			if (!handle) throw new Error("Missing native child handle");
			const source = await fx.complete(handle);
			await fx.app.manager.shutdownTeammate("native-cleanup-worker");
			await vi.waitFor(async () => expect((await fx.host.readCatalog()).units[0]?.phase).toBe("shutdown_ready"));
			const report = await cleanup.collect({ trigger: "manual", mode: "dry-run" });
			expect(report.actions.length).toBeGreaterThan(0);
			expect(existsSync(source.runDir)).toBe(true);
			expect(existsSync(source.nativeSessionFile)).toBe(true);
			expect(fx.workflowHost().readSync(run.id)?.result).toBe("full durable output");
			await expect(cleanup.collect({ trigger: "manual", mode: "apply", confirmPlanId: report.planId })).rejects.toThrow(
				/disabled/,
			);
			cleanup.stopObserving();
			await fx.app.sessionShutdown();
			await expect(cleanup.collect({ trigger: "manual", mode: "dry-run" })).rejects.toThrow(/sealed/);
			expect(existsSync(source.runDir)).toBe(true);
		} finally {
			cleanup.stopObserving();
			execution.dispose();
			board.dispose();
		}
	});

	it("drains the actual success observer before the one ending audit without fabricating a terminal runtime snapshot", async () => {
		const fx = fixture(undefined, undefined, true);
		await fx.app.sessionStart("observations-native");
		const team = fx.app.teams;
		const guard = fx.app.sessionWriteGuard();
		if (!team || !guard) throw new Error("Missing native task scope");
		const publication = createNativeTaskPublication({
			configCwd: fx.cwd,
			teamDir: team.teamDir,
			assertWritable: guard,
		});
		if (!publication) throw new Error("Missing native publication");
		const board = new TaskBoardService({ teamDir: team.teamDir, self: "lead", publication });
		const execution = new TaskExecutionService({ board, manager: fx.app.manager });
		const register = fx.controller.registerCleanupMaintenance.bind(fx.controller);
		let finalReport: unknown;
		vi.spyOn(fx.controller, "registerCleanupMaintenance").mockImplementation((authority, maintenance) => {
			const seal = maintenance.seal;
			const final = maintenance.finalSessionEnd;
			return register(authority, {
				seal: () => seal.call(maintenance),
				finalSessionEnd: async () => {
					const result = await final.call(maintenance);
					finalReport = result;
					return result;
				},
			});
		});
		const cleanup = createNativeCleanupSession({
			sessionId: "observations-native",
			controller: fx.controller,
			ownership: fx.ownership,
			manager: fx.app.manager,
			board,
			publication,
			runStore: fx.store,
			workflow: fx.workflowHost(),
		});
		try {
			const run = await fx.app.manager.spawn({
				type: "general-purpose",
				name: "ending-cleanup-worker",
				prompt: "fixture",
				run_in_background: true,
			});
			await vi.waitFor(() => expect(fx.app.manager.get(run.id)?.status).toBe("running"));
			const handle = fx.app.manager.get(run.id)?.handle;
			if (!handle) throw new Error("Missing native handle");
			const source = await fx.complete(handle);
			await fx.app.manager.shutdownTeammate("ending-cleanup-worker");
			cleanup.stopObserving();
			// No wait-for-ready shortcut: controller must join the already registered work.
			await fx.app.sessionShutdown();
			expect(finalReport).toMatchObject({ trigger: "session_end", mode: "dry-run", actions: [] });
			expect(existsSync(source.runDir)).toBe(true);
			expect(existsSync(source.nativeSessionFile)).toBe(true);
		} finally {
			cleanup.stopObserving();
			execution.dispose();
			board.dispose();
		}
	});

	it("registers before launch and retains disposed output/cold-resume data without declaring collection readiness", async () => {
		const fx = fixture();
		await fx.app.sessionStart("observations-native");
		const run = await fx.app.manager.spawn({
			type: "general-purpose",
			name: "worker",
			prompt: "fixture",
			run_in_background: true,
		});
		await vi.waitFor(() => expect(fx.app.manager.get(run.id)?.status).toBe("running"));
		const handle = fx.app.manager.get(run.id)?.handle;
		if (!handle) throw new Error("Missing admitted handle");
		const receipt = await fx.complete(handle);
		await fx.app.manager.release(run.id);
		expect((await fx.host.readCatalog()).units[0]).toMatchObject({
			phase: "disposed_retained",
			runIds: [run.id],
			disposalReceipt: { kind: "verified-process-disposal", runId: run.id },
			runIndexReceipt: {
				state: "complete",
				originalRunId: run.id,
				runIds: [run.id],
				producerProof: "child-quiesced-v1",
			},
		});
		await fx.app.sessionShutdown();
		const catalog = await fx.host.readCatalog();
		expect(catalog.units[0]?.phase).toBe("disposed_retained");
		expect(catalog.sessions[0]?.state).toBe("ended");
		expect(existsSync(receipt.fullResultFile)).toBe(true);
		expect(fx.store.readHistory().find((entry) => entry.id === run.id)?.sessionFile).toBe(
			join(receipt.runDir, "session.jsonl"),
		);
		await fx.app.sessionStart("observations-native");
		expect((await fx.host.readCatalog()).sessions.filter((lease) => lease.state === "active")).toHaveLength(1);
	});

	it("durably indexes retained assignments before prompt and preserves their immutable outputs", async () => {
		const fx = fixture();
		await fx.app.sessionStart("observations-native");
		const first = await fx.app.manager.spawn({
			type: "general-purpose",
			name: "retained-worker",
			prompt: "first",
			run_in_background: true,
		});
		await vi.waitFor(() => expect(fx.app.manager.get(first.id)?.status).toBe("running"));
		const firstHandle = fx.app.manager.get(first.id)?.handle;
		if (!firstHandle) throw new Error("Missing first handle");
		const original = await fx.complete(firstHandle);
		const second = await fx.app.manager.spawn({
			type: "general-purpose",
			name: "retained-worker",
			prompt: "second",
			run_in_background: true,
		});
		await vi.waitFor(() => {
			const current = fx.app.manager.get(second.id);
			if (current?.status === "error") throw new Error(current.error);
			expect(current?.status).toBe("running");
		});
		const secondHandle = fx.app.manager.get(second.id)?.handle;
		if (!secondHandle) throw new Error("Missing retained handle");
		const continued = await fx.complete(secondHandle);
		expect(fx.launcher.launch).toHaveBeenCalledTimes(1);
		expect((await fx.host.readCatalog()).units[0]?.runIds).toEqual([first.id, second.id]);
		expect(original.fullResultFile).not.toBe(continued.fullResultFile);
		await fx.app.manager.release(second.id);
		await fx.app.sessionShutdown();
		expect(existsSync(original.fullResultFile)).toBe(true);
		expect(existsSync(continued.fullResultFile)).toBe(true);
		expect((await fx.host.readCatalog()).units[0]?.phase).toBe("disposed_retained");
	});

	it("indexes a cold-resumed child against the shared original session directory", async () => {
		const fx = fixture();
		await fx.app.sessionStart("observations-native");
		const first = await fx.app.manager.spawn({
			type: "general-purpose",
			name: "cold-worker",
			prompt: "first",
			run_in_background: true,
		});
		await vi.waitFor(() => expect(fx.app.manager.get(first.id)?.status).toBe("running"));
		const handle = fx.app.manager.get(first.id)?.handle;
		if (!handle) throw new Error("Missing source handle");
		const source = await fx.complete(handle);
		await fx.app.manager.release(first.id);
		const resumed = await fx.app.manager.resume(first.id, "cold follow-up", { run_in_background: true });
		await vi.waitFor(() => expect(fx.app.manager.get(resumed.id)?.status).toBe("running"));
		const resumedHandle = fx.app.manager.get(resumed.id)?.handle;
		if (!resumedHandle) throw new Error("Missing resumed handle");
		const outcome = await fx.complete(resumedHandle);
		const units = (await fx.host.readCatalog()).units;
		expect(units).toHaveLength(2);
		expect(units[0]?.childId).not.toBe(units[1]?.childId);
		expect(units[0]?.sessionDirId).toBe(units[1]?.sessionDirId);
		expect(units[1]?.runIds).toEqual([resumed.id]);
		await fx.app.manager.release(resumed.id);
		await fx.app.sessionShutdown();
		expect(existsSync(source.fullResultFile)).toBe(true);
		expect(existsSync(outcome.fullResultFile)).toBe(true);
		expect((await fx.host.readCatalog()).units.every((unit) => unit.phase === "disposed_retained")).toBe(true);
	});

	it("records never-launched from actual pre-child failure without process-disposal fabrication", async () => {
		const fx = fixture();
		const setLifecycle = fx.backend.setResourceLifecycle.bind(fx.backend);
		vi.spyOn(fx.backend, "setResourceLifecycle").mockImplementation((lifecycle) =>
			setLifecycle(
				lifecycle
					? {
							prepare: (context) => lifecycle.prepare(context),
							activate: async (context) => {
								await lifecycle.activate(context);
								throw new Error("activation deliberately refused");
							},
							observe: (context, event) => lifecycle.observe?.(context, event) ?? Promise.resolve(),
						}
					: undefined,
			),
		);
		await fx.app.sessionStart("observations-native");
		const run = await fx.app.manager.spawn({
			type: "general-purpose",
			prompt: "never invoke launcher",
			run_in_background: true,
		});
		await fx.app.manager.whenSettled(run.id);
		expect(fx.app.manager.get(run.id)?.status).toBe("error");
		expect(fx.launcher.launch).not.toHaveBeenCalled();
		expect(fx.launcher.terminate).not.toHaveBeenCalled();
		await fx.app.sessionShutdown();
		expect((await fx.host.readCatalog()).units[0]).toMatchObject({
			phase: "disposed_retained",
			neverLaunchedReceipt: { kind: "verified-never-launched", runId: run.id },
			runIndexReceipt: {
				state: "complete",
				originalRunId: run.id,
				runIds: [run.id],
				producerProof: "never-launched-v1",
			},
		});
		expect((await fx.host.readCatalog()).units[0]?.disposalReceipt).toBeUndefined();
	});

	it("protects never-launched private references when no full-output handoff exists", async () => {
		const fx = fixture(undefined, undefined, true);
		const setLifecycle = fx.backend.setResourceLifecycle.bind(fx.backend);
		vi.spyOn(fx.backend, "setResourceLifecycle").mockImplementation((lifecycle) =>
			setLifecycle(
				lifecycle
					? {
							...lifecycle,
							activate: async (context) => {
								await lifecycle.activate(context);
								throw new Error("activation deliberately refused");
							},
						}
					: undefined,
			),
		);
		await fx.app.sessionStart("observations-native");
		const team = fx.app.teams;
		const guard = fx.app.sessionWriteGuard();
		if (!team || !guard) throw new Error("Missing task-reference scope");
		const board = new TaskBoardService({ teamDir: team.teamDir, self: "lead", assertWritable: guard });
		const execution = new TaskExecutionService({ board, manager: fx.app.manager });
		try {
			const run = await fx.app.manager.spawn({
				type: "general-purpose",
				name: "never-launched-worker",
				prompt: "never invoke launcher",
				run_in_background: true,
			});
			await fx.app.manager.whenSettled(run.id);
			expect(fx.app.manager.get(run.id)?.status).toBe("error");
			expect(fx.launcher.launch).not.toHaveBeenCalled();
			expect(fx.launcher.terminate).not.toHaveBeenCalled();
			const before = fx.store.readReferenceSnapshot?.();
			expect(before?.history.some((entry) => "id" in entry && entry.id === run.id)).toBe(true);
			const retiring = vi.spyOn(fx.store, "retirePrivateReferences");
			const forgetting = vi.spyOn(fx.backend, "forgetRuns");
			await fx.app.manager.shutdownTeammate("never-launched-worker");
			expect(retiring).not.toHaveBeenCalled();
			expect(forgetting).not.toHaveBeenCalled();
			expect(fx.store.isRetiredRun?.(run.id)).toBe(false);
			expect(fx.store.readHistory().some((entry) => entry.id === run.id)).toBe(true);
			expect(fx.app.manager.getHistoricalRun(run.id)?.status).toBe("error");
			const unit = (await fx.host.readCatalog()).units[0];
			expect(unit).toMatchObject({
				phase: "disposed_retained",
				neverLaunchedReceipt: { kind: "verified-never-launched", runId: run.id },
			});
			expect(unit?.disposalReceipt).toBeUndefined();
			expect(existsSync(join(fx.cwd, ".pi", "teams", "sessions", unit?.childId ?? "missing"))).toBe(true);
		} finally {
			execution.dispose();
			board.dispose();
		}
	});

	it("retries the exact durable final-index event before acknowledging exit", async () => {
		const fx = fixture();
		const setLifecycle = fx.backend.setResourceLifecycle.bind(fx.backend);
		const events: ProcessResourceObservation[] = [];
		let fail = true;
		vi.spyOn(fx.backend, "setResourceLifecycle").mockImplementation((lifecycle) =>
			setLifecycle(
				lifecycle
					? {
							prepare: (context) => lifecycle.prepare(context),
							activate: (context) => lifecycle.activate(context),
							observe: async (context, event) => {
								await lifecycle.observe?.(context, event);
								events.push(event);
								if (event.kind === "run-index-closed" && fail) throw new Error("final index acknowledgment lost");
							},
						}
					: undefined,
			),
		);
		await fx.app.sessionStart("observations-native");
		const run = await fx.app.manager.spawn({
			type: "general-purpose",
			name: "final-index-retry",
			prompt: "fixture",
			run_in_background: true,
		});
		await vi.waitFor(() => expect(fx.app.manager.get(run.id)?.status).toBe("running"));
		const handle = fx.app.manager.get(run.id)?.handle;
		if (!handle) throw new Error("Missing child");
		await fx.complete(handle);
		await expect(fx.app.manager.release(run.id)).rejects.toThrow(/run-index closure/);
		const before = (await fx.host.readCatalog()).units[0];
		expect(before?.runIndexReceipt).toMatchObject({
			state: "complete",
			runIds: [run.id],
			originalRunId: run.id,
			producerProof: "child-quiesced-v1",
		});
		expect(before?.disposalReceipt).toBeUndefined();
		expect(events.map((event) => event.kind)).toEqual(["run-index-closed"]);
		fail = false;
		await fx.app.manager.release(run.id);
		expect(events.map((event) => event.kind)).toEqual(["run-index-closed", "run-index-closed", "process-exited"]);
		expect(events[1]).toBe(events[0]);
		expect((await fx.host.readCatalog()).units[0]?.runIndexReceipt).toEqual(before?.runIndexReceipt);
		expect(fx.launcher.terminate).toHaveBeenCalledTimes(1);
		await fx.app.sessionShutdown();
	});

	it("records invoked startup observation gaps as INCOMPLETE independently of verified disposal", async () => {
		const fx = fixture();
		vi.mocked(ChildRpcClient.prototype.connect).mockRejectedValueOnce(new Error("startup authentication unavailable"));
		await fx.app.sessionStart("observations-native");
		const run = await fx.app.manager.spawn({ type: "general-purpose", prompt: "fixture", run_in_background: true });
		await fx.app.manager.whenSettled(run.id);
		expect((await fx.host.readCatalog()).units[0]).toMatchObject({
			runIndexReceipt: { state: "incomplete", reason: "launch-observation-gap", originalRunId: run.id },
			disposalReceipt: { kind: "verified-process-disposal", runId: run.id },
			phase: "disposed_retained",
		});
		expect(fx.launcher.terminate).toHaveBeenCalledTimes(1);
		const unit = (await fx.host.readCatalog()).units[0];
		if (!unit) throw new Error("Missing cleanup unit");
		await fx.app.sessionShutdown();
		await expect(
			new ProjectCleanupService({ host: fx.host }).markShutdownReady(unit.leaseId, unit.childId),
		).rejects.toThrow(/positive complete run-index/);
		expect((await fx.host.readCatalog()).units[0]?.runIndexReceipt).toEqual(unit.runIndexReceipt);
	});

	it("retries an already persisted exit acknowledgment without signaling the process twice", async () => {
		const fx = fixture();
		const setLifecycle = fx.backend.setResourceLifecycle.bind(fx.backend);
		const seen: ProcessResourceObservation[] = [];
		let failAck = true;
		vi.spyOn(fx.backend, "setResourceLifecycle").mockImplementation((lifecycle) => {
			if (!lifecycle) return setLifecycle(undefined);
			const captured: ProcessResourceLifecycle = {
				prepare: (context) => lifecycle.prepare(context),
				activate: (context) => lifecycle.activate(context),
				observe: async (context, event) => {
					await lifecycle.observe?.(context, event);
					if (event.kind === "process-exited") {
						seen.push(event);
						if (failAck) throw new Error("durable acknowledgment reply lost");
					}
				},
			};
			setLifecycle(captured);
		});
		await fx.app.sessionStart("observations-native");
		const run = await fx.app.manager.spawn({
			type: "general-purpose",
			name: "retry-worker",
			prompt: "fixture",
			run_in_background: true,
		});
		await vi.waitFor(() => expect(fx.app.manager.get(run.id)?.status).toBe("running"));
		const handle = fx.app.manager.get(run.id)?.handle;
		if (!handle) throw new Error("Missing admitted handle");
		await fx.complete(handle);
		await expect(fx.app.manager.release(run.id)).rejects.toThrow(/process-exited/);
		expect(fx.backend.serializeHandle(handle)).toBeDefined();
		fx.controller.assertWritable("observations-native");
		failAck = false;
		await fx.app.manager.release(run.id);
		expect(seen).toHaveLength(2);
		expect(seen[1]).toBe(seen[0]);
		expect(fx.launcher.terminate).toHaveBeenCalledTimes(1);
		await fx.app.sessionShutdown();
	});

	it("hands workflow output off before membership removal and preserves source on promotion failure", async () => {
		let fail = true;
		const fx = fixture((port) => ({
			read: (id) => port.read(id),
			promote: async (input) => {
				if (fail) throw new Error("workflow handoff unavailable");
				return port.promote(input);
			},
		}));
		await fx.app.sessionStart("observations-native");
		const run = await fx.app.manager.spawn({
			type: "general-purpose",
			name: "handoff-worker",
			prompt: "fixture",
			run_in_background: true,
		});
		await vi.waitFor(() => expect(fx.app.manager.get(run.id)?.status).toBe("running"));
		const handle = fx.app.manager.get(run.id)?.handle;
		if (!handle) throw new Error("Missing handoff handle");
		const source = await fx.complete(handle);
		await expect(fx.app.manager.shutdownTeammate("handoff-worker")).rejects.toThrow(/handoff unavailable/);
		expect(fx.app.teams?.current?.members.some((member) => member.name === "handoff-worker")).toBe(true);
		expect(existsSync(source.fullResultFile)).toBe(true);
		fail = false;
		await fx.app.manager.shutdownTeammate("handoff-worker");
		expect(fx.app.teams?.current?.members.some((member) => member.name === "handoff-worker")).toBe(false);
		rmSync(source.fullResultFile);
		expect(await fx.app.manager.getResult(run.id)).toContain("full durable output");
		await fx.app.sessionShutdown();
		expect(fx.app.manager.get(run.id)).toBeUndefined();
		expect(await fx.app.manager.getResult(run.id)).toContain("full durable output");
	});

	it("reads exact revision-bound task output independently of the deleted private result source", async () => {
		const fx = fixture();
		await fx.app.sessionStart("observations-native");
		const team = fx.app.teams;
		const guard = fx.app.sessionWriteGuard();
		if (!team?.current || !guard) throw new Error("Missing team/controller authority");
		const board = new TaskBoardService({ teamDir: team.teamDir, self: "lead", assertWritable: guard });
		const taskHost = createTaskArtifactHost({
			root: join(fx.cwd, ".pi", "teams"),
			teamId: team.current.teamId,
			assertWritable: guard,
		});
		const execution = new TaskExecutionService({
			board,
			manager: fx.app.manager,
			artifactRoot: join(fx.cwd, ".pi", "teams"),
			artifactHandoff: taskHost,
		});
		try {
			const task = board.create({
				title: "Preserve complete task output",
				spec: { acceptanceCriteria: ["Full artifact survives private source deletion"] },
			});
			const attempt = await execution.execute(task.id, {
				actor: { name: "lead", coordinator: true },
				type: "general-purpose",
			});
			await vi.waitFor(() => expect(fx.app.manager.get(attempt.runId)?.status).toBe("running"));
			const handle = fx.app.manager.get(attempt.runId)?.handle;
			if (!handle) throw new Error("Missing task run handle");
			const source = await fx.complete(handle);
			expect(
				(await execution.output(task.id, { actor: { name: "lead", coordinator: true }, wait: true })).result,
			).toContain("full durable output");
			const promoted = await taskHost.read(task.id, attempt.runId);
			expect(promoted?.manifest).toMatchObject({
				taskId: task.id,
				runId: attempt.runId,
				requirementRevision: task.requirementRevision,
			});
			await fx.app.sessionShutdown();
			rmSync(source.fullResultFile);
			expect((await execution.output(task.id, { actor: { name: "lead", coordinator: true } })).result).toContain(
				"full durable output",
			);
			expect((await taskHost.read(task.id, attempt.runId))?.manifest).toEqual(promoted?.manifest);
		} finally {
			execution.dispose();
			board.dispose();
		}
	});

	it.each([false, true])(
		"joins task settlement before clearing rememberAgents=false state (persistent conflict=%s)",
		async (persistentConflict) => {
			const fx = fixture();
			fx.app.updateSettings(sanitizeSettings({ backgroundByDefault: true, rememberAgents: false }));
			await fx.app.sessionStart("observations-native");
			const team = fx.app.teams;
			const guard = fx.app.sessionWriteGuard();
			if (!team?.current || !guard) throw new Error("Missing task authority");
			const board = new TaskBoardService({ teamDir: team.teamDir, self: "lead", assertWritable: guard });
			const artifactHandoff = createTaskArtifactHost({
				root: join(fx.cwd, ".pi", "teams"),
				teamId: team.current.teamId,
				assertWritable: guard,
			});
			const execution = new TaskExecutionService({ board, manager: fx.app.manager, artifactHandoff });
			const settle = board.settleAttempt.bind(board);
			let allowSettlement = false;
			vi.spyOn(board, "settleAttempt").mockImplementation((...args) => {
				if (!allowSettlement) throw new Error("Task board conflict: finalization fixture");
				return settle(...args);
			});
			const entered = Promise.withResolvers<void>();
			const drain = execution.drainSettlements.bind(execution);
			vi.spyOn(execution, "drainSettlements").mockImplementation(() => {
				entered.resolve();
				return drain();
			});
			let shutdown: Promise<unknown> | undefined;
			try {
				const task = board.create({ title: "Durably settle before lease end" });
				const attempt = await execution.execute(task.id, {
					actor: { name: "lead", coordinator: true },
					type: "general-purpose",
				});
				await vi.waitFor(() => expect(fx.app.manager.get(attempt.runId)?.status).toBe("running"));
				const handle = fx.app.manager.get(attempt.runId)?.handle;
				if (!handle) throw new Error("Missing task handle");
				const source = await fx.complete(handle);
				shutdown = fx.app.sessionShutdown().catch((error: unknown) => error);
				await entered.promise;
				fx.controller.assertWritable("observations-native");
				expect(fx.app.manager.get(attempt.runId)?.status).toBe("completed");
				expect(board.get(task.id)?.attempts[0]?.status).toBe("running");
				expect(fx.store.readHistory()).toEqual([]);
				if (persistentConflict) {
					expect(await shutdown).toBeInstanceOf(Error);
					fx.controller.assertWritable("observations-native");
					expect(fx.app.manager.get(attempt.runId)).toBeDefined();
					expect(existsSync(source.fullResultFile)).toBe(true);
					allowSettlement = true;
					shutdown = fx.app.sessionShutdown();
				} else allowSettlement = true;
				await shutdown;
				expect(board.get(task.id)?.attempts[0]?.status).toBe("completed");
				expect(fx.app.manager.get(attempt.runId)).toBeUndefined();
				expect(fx.store.readHistory()).toEqual([]);
				expect((await execution.output(task.id, { actor: { name: "lead", coordinator: true } })).result).toBe(
					"full durable output",
				);
				expect(() => fx.controller.assertWritable("observations-native")).toThrow(/matching/);
			} finally {
				allowSettlement = true;
				await shutdown?.catch(() => {});
				execution.dispose();
				board.dispose();
			}
		},
	);

	it("retains a failed unlaunched reservation rollback for teardown retry", async () => {
		const fx = fixture();
		await fx.app.sessionStart("observations-native");
		const team = fx.app.teams;
		const guard = fx.app.sessionWriteGuard();
		if (!team || !guard) throw new Error("Missing task authority");
		const board = new TaskBoardService({ teamDir: team.teamDir, self: "lead", assertWritable: guard });
		const execution = new TaskExecutionService({ board, manager: fx.app.manager });
		const rollback = board.rollbackReservation.bind(board);
		let allowRollback = false;
		vi.spyOn(board, "rollbackReservation").mockImplementation((...args) => {
			if (!allowRollback) throw new Error("rollback persistence unavailable");
			return rollback(...args);
		});
		vi.mocked(fx.backend.prepareModel).mockRejectedValueOnce(new Error("model admission refused"));
		try {
			const task = board.create({ title: "Reservation cleanup is still owned" });
			await expect(
				execution.execute(task.id, { actor: { name: "lead", coordinator: true }, type: "general-purpose" }),
			).rejects.toThrow(/rollback persistence/);
			await expect(fx.app.sessionShutdown()).rejects.toThrow(/rollback persistence/);
			fx.controller.assertWritable("observations-native");
			expect(board.get(task.id)?.status).toBe("in_progress");
			expect(fx.launcher.launch).not.toHaveBeenCalled();
			allowRollback = true;
			await fx.app.sessionShutdown();
			expect(board.get(task.id)?.status).toBe("pending");
			expect(board.get(task.id)?.owner).toBeUndefined();
		} finally {
			allowRollback = true;
			execution.dispose();
			board.dispose();
		}
	});

	it("does not reuse a promoted run ID when ordinary run history is disabled", async () => {
		const fx = fixture(undefined, () => "immutable-workflow-id");
		fx.app.updateSettings(sanitizeSettings({ backgroundByDefault: true, rememberAgents: false }));
		await fx.app.sessionStart("observations-native");
		const run = await fx.app.manager.spawn({
			type: "general-purpose",
			name: "identity-worker",
			prompt: "original",
			run_in_background: true,
		});
		await vi.waitFor(() => expect(fx.app.manager.get(run.id)?.status).toBe("running"));
		const handle = fx.app.manager.get(run.id)?.handle;
		if (!handle) throw new Error("Missing original run");
		await fx.complete(handle);
		await fx.app.sessionShutdown();
		expect(fx.store.readHistory()).toEqual([]);
		await fx.app.sessionStart("observations-native");
		await expect(
			fx.app.manager.spawn({ type: "general-purpose", prompt: "must not alias old output", run_in_background: true }),
		).rejects.toThrow(/workflow output already exists/);
		expect(fx.launcher.launch).toHaveBeenCalledTimes(1);
		expect(fx.app.manager.list()).toEqual([]);
	});

	it("keeps the original handoff writer guard captured across a later controller lease", async () => {
		const ports: WorkflowArtifactHandoffPort[] = [];
		const fx = fixture((port) => {
			ports.push(port);
			return port;
		});
		await fx.app.sessionStart("observations-native");
		const run = await fx.app.manager.spawn({
			type: "general-purpose",
			name: "guard-worker",
			prompt: "fixture",
			run_in_background: true,
		});
		await vi.waitFor(() => expect(fx.app.manager.get(run.id)?.status).toBe("running"));
		const handle = fx.app.manager.get(run.id)?.handle;
		if (!handle) throw new Error("Missing guarded run");
		const source = await fx.complete(handle);
		await fx.app.sessionShutdown();
		const port = ports[0];
		const stored = await port?.read(run.id);
		if (!port || !stored) throw new Error("Missing promoted workflow copy");
		await fx.app.sessionStart("observations-native");
		await expect(port.promote({ ...stored.manifest, sourcePath: source.fullResultFile })).rejects.toThrow(/released/);
		expect(await port.read(run.id)).toEqual(stored);
	});

	it("joins an explicit membership shutdown before ending its controller and dropping its records", async () => {
		const fx = fixture();
		await fx.app.sessionStart("observations-native");
		const gate = Promise.withResolvers<void>();
		const entered = Promise.withResolvers<void>();
		const finalized = Promise.withResolvers<void>();
		const unregister = fx.app.manager.registerTaskShutdownReconciler(async (_name, _membership, phase) => {
			if (phase === "reconcile") {
				entered.resolve();
				await gate.promise;
			}
		});
		const unregisterFinalizer = fx.app.manager.registerSessionShutdownFinalizer(async () => {
			finalized.resolve();
		});
		let ending: Promise<void> | undefined;
		try {
			const run = await fx.app.manager.spawn({
				type: "general-purpose",
				name: "joining-worker",
				prompt: "fixture",
				run_in_background: true,
			});
			await vi.waitFor(() => expect(fx.app.manager.get(run.id)?.status).toBe("running"));
			const handle = fx.app.manager.get(run.id)?.handle;
			if (!handle) throw new Error("Missing joining worker");
			await fx.complete(handle);
			const shutdown = fx.app.manager.shutdownTeammate("joining-worker");
			await entered.promise;
			let ended = false;
			ending = fx.app.sessionShutdown().then(() => {
				ended = true;
			});
			await finalized.promise;
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(ended).toBe(false);
			expect(fx.app.manager.get(run.id)).toBeDefined();
			fx.controller.assertWritable("observations-native");
			gate.resolve();
			expect(await shutdown).toBe(true);
			await ending;
			expect(fx.app.manager.get(run.id)).toBeUndefined();
		} finally {
			gate.resolve();
			await ending?.catch(() => {});
			unregister();
			unregisterFinalizer();
		}
	});

	it("retires private references before backend forget and rejects every late same-authority pointer", async () => {
		const fx = fixture(undefined, undefined, true);
		await fx.app.sessionStart("observations-native");
		const team = fx.app.teams;
		const guard = fx.app.sessionWriteGuard();
		if (!team || !guard) throw new Error("Missing task-reference scope");
		const board = new TaskBoardService({ teamDir: team.teamDir, self: "lead", assertWritable: guard });
		const execution = new TaskExecutionService({ board, manager: fx.app.manager });
		try {
			const run = await fx.app.manager.spawn({
				type: "general-purpose",
				name: "retire-worker",
				prompt: "fixture",
				run_in_background: true,
			});
			await vi.waitFor(() => expect(fx.app.manager.get(run.id)?.status).toBe("running"));
			const handle = fx.app.manager.get(run.id)?.handle;
			if (!handle) throw new Error("Missing retirement handle");
			const source = await fx.complete(handle);
			const oldHistory = fx.store.readHistory().find((entry) => entry.id === run.id);
			if (!oldHistory) throw new Error("Missing original history receipt");
			const forget = fx.backend.forgetRuns.bind(fx.backend);
			const forgetting = vi.spyOn(fx.backend, "forgetRuns").mockImplementation((ids) => {
				for (const id of ids) {
					expect(fx.store.isRetiredRun?.(id)).toBe(true);
					expect(fx.app.manager.get(id)?.resultFile).toBeUndefined();
				}
				return forget(ids);
			});
			await fx.app.manager.shutdownTeammate("retire-worker");
			expect(forgetting).toHaveBeenCalledWith([run.id]);
			expect(fx.store.isRetiredRun?.(run.id)).toBe(true);
			expect(fx.store.readReferenceSnapshot?.()).toEqual({ registry: [], history: [] });
			expect(fx.app.manager.getHistoricalRun(run.id)).toBeUndefined();
			expect(fx.app.manager.get(run.id)?.sessionFile).toBeUndefined();
			expect(fx.app.manager.get(run.id)?.resultFile).toBeUndefined();
			expect(fx.app.manager.get(run.id)?.result).toBeUndefined();
			await expect(fx.app.manager.resume(run.id, "must not cold resume")).rejects.toThrow(/explicitly retired/);
			const internals = fx.app.manager as unknown as {
				runs: Map<string, unknown>;
				reconcileBackendStatus(
					internal: unknown,
					status: { state: "completed"; sessionFile: string; resultFile: string; result: string },
				): Promise<void>;
				persistCompletedHistory(internals: readonly unknown[]): void;
				persistReleasedHistory(internals: readonly unknown[]): Promise<void>;
				syncRegistry(): void;
			};
			const internal = internals.runs.get(run.id);
			await internals.reconcileBackendStatus(internal, {
				state: "completed",
				sessionFile: source.nativeSessionFile,
				resultFile: source.fullResultFile,
				result: "LATE PRIVATE PREVIEW",
			});
			internals.persistCompletedHistory([internal]);
			await internals.persistReleasedHistory([internal]);
			internals.syncRegistry();
			expect(() => fx.store.recordCompleted(oldHistory)).toThrow(/retired/);
			expect(fx.store.readReferenceSnapshot?.()).toEqual({ registry: [], history: [] });
			expect(fx.app.manager.get(run.id)?.sessionFile).toBeUndefined();
			expect(fx.app.manager.get(run.id)?.result).toBeUndefined();
			// Retirement is not collection: private files remain until later index/reference/GC gates.
			expect(existsSync(source.fullResultFile)).toBe(true);
			expect((await fx.host.readCatalog()).units[0]?.phase).toBe("disposed_retained");
			rmSync(source.fullResultFile);
			expect(await fx.app.manager.getResult(run.id)).toContain("full durable output");
		} finally {
			execution.dispose();
			board.dispose();
		}
	});

	it.each(["pin", "unknown-task-scope", "worktree", "foreign-owner"])(
		"protects private references when %s blocks retirement",
		async (blocker) => {
			const started = performance.now();
			const stages: Array<[string, number]> = [];
			const mark = (stage: string) => {
				stages.push([stage, Math.round(performance.now() - started)]);
			};
			onTestFailed(() => {
				console.error("[resource-protection timing]", JSON.stringify({ blocker, stages }));
			});
			mark("fixture");
			const fx = fixture(undefined, undefined, true);
			mark("session-start");
			await fx.app.sessionStart("observations-native");
			mark("session-ready");
			const team = fx.app.teams;
			const guard = fx.app.sessionWriteGuard();
			if (!team || !guard) throw new Error("Missing team");
			const board = new TaskBoardService({ teamDir: team.teamDir, self: "lead", assertWritable: guard });
			const execution =
				blocker !== "unknown-task-scope" ? new TaskExecutionService({ board, manager: fx.app.manager }) : undefined;
			try {
				mark("spawn");
				const run = await fx.app.manager.spawn({
					type: "general-purpose",
					name: "protected-worker",
					prompt: "fixture",
					...(blocker === "foreign-owner"
						? { owner: { kind: "conversation" as const, sessionId: "actual-foreign-conversation" } }
						: {}),
					run_in_background: true,
				});
				mark("await-running");
				await vi.waitFor(() => expect(fx.app.manager.get(run.id)?.status).toBe("running"));
				mark("running");
				const handle = fx.app.manager.get(run.id)?.handle;
				if (!handle) throw new Error("Missing protected handle");
				mark("complete");
				const source = await fx.complete(handle);
				mark("settled");
				if (blocker === "worktree") {
					const internals = fx.app.manager as unknown as {
						runs: Map<string, { record: { worktree?: { baseRepo: string; path: string } } }>;
					};
					const internal = internals.runs.get(run.id);
					if (!internal) throw new Error("Missing worktree owner");
					const path = join(fx.cwd, "protected-checkout");
					mkdirSync(path);
					internal.record.worktree = { baseRepo: fx.cwd, path };
				}
				if (blocker === "pin") {
					const unit = (await fx.host.readCatalog()).units[0];
					if (!unit) throw new Error("Missing indexed resource");
					await new ProjectCleanupService({ host: fx.host }).addPin(unit.leaseId, unit.childId, {
						path: `sessions/${unit.sessionDirId}/runs/${createHash("sha256").update(run.id).digest("hex")}/result.md`,
						owner: "test-pin",
						expiresAt: Date.now() + 60_000,
					});
				}
				mark("shutdown");
				await fx.app.manager.shutdownTeammate("protected-worker");
				mark("shutdown-done");
				expect(fx.store.isRetiredRun?.(run.id)).toBe(false);
				expect(fx.app.manager.get(run.id)?.sessionFile).toBe(source.nativeSessionFile);
				expect(fx.store.readHistory().some((entry) => entry.id === run.id)).toBe(true);
				expect(existsSync(source.fullResultFile)).toBe(true);
			} finally {
				mark("local-dispose");
				execution?.dispose();
				board.dispose();
			}
		},
	);

	it("requires disposal proof for retained state and never plans retained data for collection", async () => {
		const fx = fixture();
		const service = new ProjectCleanupService({
			host: fx.host,
			evidence: {
				proveSessionOwner: async () => "dead",
				proveResourceDisposed: async () => "disposed",
				readReferences: async () => ({ runDir: "clear", sessionDir: "clear", outputs: "handed_off" }),
			},
		});
		const lease = await service.registerSession({ sessionId: "retention-only", teamId: "retention-team", identity });
		await service.registerUnit({
			leaseId: lease,
			teamId: "retention-team",
			childId: "retained-child",
			runId: "retained-run",
		});
		await expect(service.retainDisposedUnit(lease, "retained-child")).rejects.toThrow(/positive backend receipt/);
		await service.recordNeverLaunched(lease, "retained-child", {
			kind: "verified-never-launched",
			runId: "retained-run",
			observedAt: 1,
		});
		await service.retainDisposedUnit(lease, "retained-child");
		await service.beginSessionEnding(lease);
		await service.endSession(lease);
		const report = await service.collect({ trigger: "manual", mode: "dry-run", target: { leaseId: lease } });
		expect(report.actions).toEqual([]);
		expect(report.blockers.some((blocker) => blocker.reason === "unit-not-shutdown-ready")).toBe(true);
	});
});
