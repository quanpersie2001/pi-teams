import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { createPiSubagentsApp, type PiSubagentsApp } from "../../extension-src/pi-teams/app/index.js";
import { TaskBoardService } from "../../extension-src/pi-teams/app/task-board-service.js";
import { TaskExecutionService } from "../../extension-src/pi-teams/app/task-execution-service.js";
import type { AgentBackendHandle, AgentLaunchInput } from "../../extension-src/pi-teams/domain/backend.js";
import { sanitizeSettings } from "../../extension-src/pi-teams/domain/config.js";
import type { TaskAttempt, TaskStatus } from "../../extension-src/pi-teams/domain/task-board.js";
import { teamsArtifactDir } from "../../extension-src/pi-teams/pi/registry-host.js";
import { createTaskArtifactHost } from "../../extension-src/pi-teams/pi/task-artifact-host.js";
import { createPiTeamStore } from "../../extension-src/pi-teams/pi/teams-host.js";
import { FakeBackend } from "./fake-backend.js";

const DATASET_VERSION = "accepted-outcomes-v1";
const DATASET = Object.freeze([
	Object.freeze({ key: "alpha", value: 11 }),
	Object.freeze({ key: "bravo", value: 23 }),
	Object.freeze({ key: "charlie", value: 37 }),
	Object.freeze({ key: "delta", value: 41 }),
]);
type DatasetKey = (typeof DATASET)[number]["key"];
type TaskKey = DatasetKey | "integration";
const DATASET_HASH = createHash("sha256")
	.update(JSON.stringify({ version: DATASET_VERSION, items: DATASET }))
	.digest("hex");
// Fixed v1 ground truth; result generation must never define acceptance.
const EXPECTED_RESULT_DIGESTS: Readonly<Record<TaskKey, string>> = Object.freeze({
	alpha: "843c6dcec5976011821694cf984bf704ad73e2948e3192f6cca2b45ce658ae73",
	bravo: "c4ca72ce9446396374d6b6601f9cd7730d9f139e3c23871a06f066beccd766fe",
	charlie: "d4fe0c1d56bfd01f62f88135ec8e9c2e4a7350e1b4cb38da3656aefb6392abb5",
	delta: "662bc7e4d853ef35037d44d7b54936fc334bd894232acb752bbf9dbe9136a3fa",
	integration: "0bbdffbda4ffddf341cbdc2243146d56ea53cd6ec5079d1fe89d9e495dbf9980",
});
const SYNTHETIC_DELAY_MS = 5;

export interface AcceptedOutcomeIdentity {
	taskKey: TaskKey;
	taskId: string;
	taskCode: string;
	requirementRevision: number;
	runId: string;
	artifactPath: string;
	artifactDigest: string;
	workerName: string;
	membershipId: string;
}
export interface RejectedOutcomeIdentity {
	taskKey: TaskKey;
	taskId: string;
	taskCode: string;
	requirementRevision: number;
	runId: string;
	artifactDigest?: string;
	reason: "run_not_completed" | "promoted_result_missing" | "promoted_manifest_invalid" | "dataset_oracle_mismatch";
}
export interface AcceptedOutcomeBenchmarkReport {
	benchmarkKind: "synthetic_lifecycle";
	datasetVersion: string;
	datasetHash: string;
	configuredWorkers: 1 | 2 | 4;
	observedPeakActiveWorkers: number;
	acceptedCount: number;
	acceptedOutcomes: AcceptedOutcomeIdentity[];
	rejectedOutcomes: RejectedOutcomeIdentity[];
	elapsedMs: number;
	msPerAcceptedTask: number | null;
	providerCost: null;
	costPerAcceptedTask: null;
	providerCostAvailability: "unavailable_fake_backend_has_no_billing";
	syntheticTiming: string;
	providerPerformanceClaim: false;
	interpretation: string;
}
export interface AcceptedOutcomeTaskObservation {
	taskKey: TaskKey;
	taskId: string;
	taskCode: string;
	statusBeforeTeardown: TaskStatus;
	blockedBy: string[];
	attemptStatus?: TaskAttempt["status"];
	runStatus?: string;
	artifactWasReadAndValidated: boolean;
	accepted: boolean;
}
export interface AcceptedOutcomeBenchmarkResult {
	report: AcceptedOutcomeBenchmarkReport;
	taskObservations: AcceptedOutcomeTaskObservation[];
	workerNames: string[];
	dependencyGateEnforced: boolean;
	teardownVerified: boolean;
}
export interface AcceptedOutcomeBenchmarkOptions {
	configuredWorkers: 1 | 2 | 4;
	/** Deliberately corrupt one independent result while keeping its artifact digest valid. */
	corruptTaskKey?: DatasetKey;
}

interface WorkItem {
	key: TaskKey;
	taskId: string;
	taskCode: string;
}
interface Wave {
	expected: number;
	started: number;
	promise: Promise<void>;
	release: () => void;
}

function expectedPayload(key: TaskKey): unknown {
	if (key === "integration")
		return {
			datasetVersion: DATASET_VERSION,
			values: DATASET.map(({ key: itemKey, value }) => ({ key: itemKey, value })),
			total: DATASET.reduce((total, item) => total + item.value, 0),
		};
	const item = DATASET.find((candidate) => candidate.key === key);
	if (!item) throw new Error(`Unknown benchmark task key: ${key}`);
	return { datasetVersion: DATASET_VERSION, key: item.key, value: item.value };
}

function taskKeyFromPrompt(prompt: string, byCode: ReadonlyMap<string, WorkItem>): WorkItem {
	const code = prompt.match(/ACCEPTED_OUTCOME_BENCHMARK_TASK=(T[1-9][0-9]*)/)?.[1];
	const item = code ? byCode.get(code) : undefined;
	if (!item) throw new Error("Synthetic worker prompt did not identify a benchmark task");
	return item;
}

class SyntheticOutcomeBackend extends FakeBackend {
	private wave: Wave | undefined;
	private readonly jobs = new Set<Promise<void>>();
	private readonly errors: string[] = [];
	private active = 0;
	peakActive = 0;
	launchCount = 0;
	assignmentCount = 0;

	constructor(
		private readonly teamsRoot: string,
		private readonly itemsByCode: ReadonlyMap<string, WorkItem>,
		private readonly corruptTaskKey: DatasetKey | undefined,
	) {
		super();
	}

	get activeWorkers(): number {
		return this.active;
	}

	get pendingSyntheticJobs(): number {
		return this.jobs.size;
	}

	beginWave(expected: number): void {
		if (this.wave || !Number.isSafeInteger(expected) || expected < 1) throw new Error("Invalid synthetic work wave");
		let release!: () => void;
		const promise = new Promise<void>((resolve) => {
			release = resolve;
		});
		this.wave = { expected, started: 0, promise, release };
	}

	abortWave(): void {
		this.wave?.release();
	}

	async finishWave(): Promise<void> {
		const wave = this.wave;
		if (!wave) return;
		if (wave.started !== wave.expected) wave.release();
		await Promise.all([...this.jobs]);
		this.wave = undefined;
		if (this.errors.length) throw new Error(this.errors.join("; "));
	}

	async drainSyntheticWork(): Promise<void> {
		this.abortWave();
		while (this.jobs.size > 0) await Promise.all([...this.jobs]);
	}

	override async launch(input: AgentLaunchInput): Promise<AgentBackendHandle> {
		const handle = await super.launch(input);
		this.launchCount++;
		this.startSyntheticWork(input.runId, input.prompt);
		return handle;
	}

	override async assign(
		handle: AgentBackendHandle,
		input: { runId: string; prompt: string; maxTurns?: number; graceTurns?: number },
	): Promise<AgentBackendHandle> {
		const assigned = await super.assign(handle, input);
		this.assignmentCount++;
		this.startSyntheticWork(input.runId, input.prompt);
		return assigned;
	}

	private startSyntheticWork(runId: string, prompt: string): void {
		const wave = this.wave;
		if (!wave) {
			this.fail(runId, "Synthetic run started outside a scheduled work wave");
			this.errors.push("Synthetic run started outside a scheduled work wave");
			return;
		}
		const item = taskKeyFromPrompt(prompt, this.itemsByCode);
		wave.started++;
		this.active++;
		this.peakActive = Math.max(this.peakActive, this.active);
		if (wave.started >= wave.expected) wave.release();
		const job = (async () => {
			try {
				await wave.promise;
				await new Promise((resolve) => setTimeout(resolve, SYNTHETIC_DELAY_MS));
				const payload = expectedPayload(item.key) as Record<string, unknown>;
				if (item.key === this.corruptTaskKey && typeof payload.value === "number") payload.value++;
				const result = JSON.stringify(payload);
				const runKey = createHash("sha256").update(runId).digest("hex");
				const sourcePath = join(this.teamsRoot, "sessions", "native-context", "runs", runKey, "result.md");
				mkdirSync(join(sourcePath, ".."), { recursive: true, mode: 0o700 });
				writeFileSync(sourcePath, result, { mode: 0o600 });
				this.complete(runId, result, undefined, { resultFile: sourcePath });
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				this.errors.push(message);
				this.fail(runId, message);
			} finally {
				this.active = Math.max(0, this.active - 1);
			}
		})();
		this.jobs.add(job);
		void job.finally(() => this.jobs.delete(job));
	}
}

function createBenchmarkFixture(configuredWorkers: 1 | 2 | 4, corruptTaskKey: DatasetKey | undefined) {
	const createdRoot = mkdtempSync(join(tmpdir(), "accepted-outcome-benchmark-"));
	try {
		const root = realpathSync(createdRoot);
		const teamsPath = teamsArtifactDir(root);
		mkdirSync(teamsPath, { recursive: true, mode: 0o700 });
		const teamsRoot = realpathSync(teamsPath);
		const workerNames = Array.from({ length: configuredWorkers }, (_unused, index) => `benchmark-worker-${index + 1}`);
		const settings = sanitizeSettings({ backgroundByDefault: true, maxConcurrent: configuredWorkers });
		const itemByCode = new Map<string, WorkItem>();
		const backend = new SyntheticOutcomeBackend(teamsRoot, itemByCode, corruptTaskKey);
		return { root, teamsRoot, workerNames, settings, itemByCode, backend };
	} catch (error) {
		rmSync(createdRoot, { recursive: true, force: true });
		throw error;
	}
}

export async function runAcceptedOutcomeBenchmark(
	options: AcceptedOutcomeBenchmarkOptions,
): Promise<AcceptedOutcomeBenchmarkResult> {
	const { configuredWorkers, corruptTaskKey } = options;
	if (![1, 2, 4].includes(configuredWorkers)) throw new TypeError("configuredWorkers must be 1, 2, or 4");
	if (corruptTaskKey !== undefined && !DATASET.some((item) => item.key === corruptTaskKey))
		throw new TypeError(`Unknown corrupt task key: ${corruptTaskKey}`);

	const { root, teamsRoot, workerNames, settings, itemByCode, backend } = createBenchmarkFixture(
		configuredWorkers,
		corruptTaskKey,
	);
	let app: PiSubagentsApp | undefined;
	let board: TaskBoardService | undefined;
	let execution: TaskExecutionService | undefined;
	let teardownVerified = false;
	let teardownFailure: Error | undefined;
	let benchmarkResult: AcceptedOutcomeBenchmarkResult | undefined;
	const runIds = new Set<string>();

	try {
		app = createPiSubagentsApp({
			sources: [],
			loader: async () => [],
			settings,
			backends: [backend],
			cwd: root,
			configCwd: root,
			createTeamStore: (sessionId) => createPiTeamStore(root, sessionId),
		});
		await app.sessionStart("accepted-outcome-benchmark");
		const roster = app.teams?.current;
		if (!roster || !app.teams) throw new Error("Benchmark fixture did not create its team roster");
		board = new TaskBoardService({ teamDir: app.teams.teamDir, self: "lead" });
		const artifactHost = createTaskArtifactHost({ root: teamsRoot, teamId: roster.teamId, now: () => 1 });
		execution = new TaskExecutionService({ board, manager: app.manager, artifactHandoff: artifactHost });
		const taskBoard = board,
			taskService = execution,
			manager = app.manager;
		const firstWorker = workerNames[0];
		if (!firstWorker) throw new Error("Missing configured worker identity");

		const workItems = DATASET.map((item) => {
			const task = board?.create({
				title: `Dataset value ${item.key}`,
				description: `Return the deterministic value for dataset key ${item.key}.`,
				spec: { expectedOutput: `JSON value for ${item.key}` },
			});
			if (!task?.code) throw new Error("Benchmark task did not receive a board code");
			const workItem = { key: item.key, taskId: task.id, taskCode: task.code };
			itemByCode.set(task.code, workItem);
			return workItem;
		});
		const integrationTask = board.create({
			title: "Integrate dataset values",
			description: "Return the complete ordered dataset and its total after all independent values are accepted.",
			dependencies: workItems.map((item) => item.taskId),
			spec: { expectedOutput: "The full dataset and its deterministic total" },
		});
		if (!integrationTask.code) throw new Error("Integration task did not receive a board code");
		const integration: WorkItem = { key: "integration", taskId: integrationTask.id, taskCode: integrationTask.code };
		itemByCode.set(integration.taskCode, integration);

		const initialIntegration = board.get(integration.taskId);
		if (initialIntegration?.blockedBy.length !== workItems.length)
			throw new Error("Task board did not enforce all integration dependency gates");
		let dependencyGateEnforced = false;
		const launchesBeforeBlockedAttempt = backend.launchCount + backend.assignmentCount;
		try {
			await execution.execute(integration.taskId, {
				actor: { name: "lead" },
				type: "general-purpose",
				name: firstWorker,
				additionalContext: `ACCEPTED_OUTCOME_BENCHMARK_TASK=${integration.taskCode}`,
			});
		} catch (error) {
			dependencyGateEnforced = /blocked by/.test(error instanceof Error ? error.message : String(error));
		}
		if (!dependencyGateEnforced || backend.launchCount + backend.assignmentCount !== launchesBeforeBlockedAttempt)
			throw new Error("Blocked integration execution was not rejected before worker admission");

		const acceptedOutcomes: AcceptedOutcomeIdentity[] = [];
		const rejectedOutcomes: RejectedOutcomeIdentity[] = [];
		const observations = new Map<string, AcceptedOutcomeTaskObservation>();
		const startedAt = performance.now();

		const runBatch = async (batch: WorkItem[]): Promise<void> => {
			if (batch.length === 0 || batch.length > configuredWorkers)
				throw new Error("Scheduler batch exceeds the configured worker capacity");
			backend.beginWave(batch.length);
			let launched: Array<{ item: WorkItem; runId: string; workerName: string }>;
			try {
				launched = await Promise.all(
					batch.map(async (item, index) => {
						const workerName = workerNames[index];
						if (!workerName) throw new Error("Missing configured worker identity");
						const task = board?.get(item.taskId);
						if (task?.blockedBy.length !== 0) throw new Error(`Scheduler attempted blocked task ${item.taskCode}`);
						const result = await execution?.execute(item.taskId, {
							actor: { name: "lead" },
							type: "general-purpose",
							name: workerName,
							expectedRequirementRevision: task.requirementRevision,
							expectedStatus: "pending",
							additionalContext: `ACCEPTED_OUTCOME_BENCHMARK_TASK=${item.taskCode}`,
						});
						if (!result) throw new Error("Task execution service was unavailable");
						runIds.add(result.runId);
						const run = app?.manager.get(result.runId);
						if (!run || run.teammateName !== workerName || !run.membershipId)
							throw new Error("Manager did not bind the named worker membership to its task run");
						return { item, runId: result.runId, workerName };
					}),
				);
				await Promise.all(
					launched.map(async ({ runId }) => {
						const settled = app?.manager.whenSettled(runId);
						if (!settled) throw new Error(`No manager settlement join exists for run ${runId}`);
						const run = await settled;
						if (run.status !== "completed")
							throw new Error(`Synthetic run ${runId} settled as ${run.status}: ${run.error ?? "no run error"}`);
					}),
				);
				await backend.finishWave();
			} catch (error) {
				backend.abortWave();
				throw error;
			}

			for (const { item, runId, workerName } of launched) {
				const task = taskBoard.get(item.taskId);
				const managerRun = manager.get(runId);
				let taskExecution: Awaited<ReturnType<TaskExecutionService["output"]>> | undefined;
				let artifactReadFailed = false;
				const settledTask = taskBoard.get(item.taskId);
				const attempt = settledTask?.attempts.find((candidate) => candidate.runId === runId);
				let promoted: Awaited<ReturnType<typeof artifactHost.read>>;
				try {
					taskExecution = await taskService.output(item.taskId, { actor: { name: "lead", coordinator: true } });
					promoted = await artifactHost.read(item.taskId, runId);
				} catch {
					artifactReadFailed = true;
					promoted = undefined;
				}
				const manifest = promoted?.manifest;
				const artifact = manifest?.artifacts[0];
				const resultBytes = promoted ? Buffer.from(promoted.result, "utf8") : undefined;
				const digest = resultBytes ? createHash("sha256").update(resultBytes).digest("hex") : undefined;
				const artifactValidated = Boolean(
					promoted &&
						resultBytes &&
						manifest?.version === 1 &&
						manifest.teamId === roster.teamId &&
						manifest.taskId === item.taskId &&
						manifest.runId === runId &&
						manifest.requirementRevision === task?.requirementRevision &&
						manifest.artifacts.length === 1 &&
						artifact?.kind === "result" &&
						artifact.path === attempt?.resultFile &&
						artifact.sha256 === digest &&
						artifact.bytes === resultBytes.byteLength &&
						taskExecution?.result === promoted.result &&
						attempt?.status === "completed" &&
						attempt.requirementRevision === task?.requirementRevision &&
						managerRun?.status === "completed",
				);
				const oraclePassed = artifactValidated && digest === EXPECTED_RESULT_DIGESTS[item.key];
				let rejectedReason: RejectedOutcomeIdentity["reason"] | undefined;
				if (managerRun?.status !== "completed" || attempt?.status !== "completed") rejectedReason = "run_not_completed";
				else if (artifactReadFailed) rejectedReason = "promoted_manifest_invalid";
				else if (!promoted) rejectedReason = "promoted_result_missing";
				else if (!artifactValidated) rejectedReason = "promoted_manifest_invalid";
				else if (!oraclePassed) rejectedReason = "dataset_oracle_mismatch";

				if (rejectedReason) {
					rejectedOutcomes.push({
						taskKey: item.key,
						taskId: item.taskId,
						taskCode: item.taskCode,
						requirementRevision: attempt?.requirementRevision ?? task?.requirementRevision ?? 1,
						runId,
						...(digest ? { artifactDigest: digest } : {}),
						reason: rejectedReason,
					});
					observations.set(item.taskId, {
						taskKey: item.key,
						taskId: item.taskId,
						taskCode: item.taskCode,
						statusBeforeTeardown: settledTask?.status ?? "pending",
						blockedBy: settledTask?.blockedBy ?? [],
						...(attempt ? { attemptStatus: attempt.status } : {}),
						...(managerRun ? { runStatus: managerRun.status } : {}),
						artifactWasReadAndValidated: artifactValidated,
						accepted: false,
					});
					continue;
				}

				const membershipId = managerRun?.membershipId;
				if (!membershipId || !artifact || !attempt || !task || !managerRun)
					throw new Error("Validated task is missing a worker, run, attempt, or result artifact identity");
				if (settledTask?.status !== "in_progress")
					throw new Error(`Task ${item.taskCode} is not lead-acceptance eligible`);
				taskBoard.update({
					id: item.taskId,
					expectedRequirementRevision: task?.requirementRevision,
					status: "completed",
					outcome: {
						summary: `Accepted deterministic dataset outcome for ${item.key}`,
						artifacts: [artifact.path],
						verification: [{ check: "promoted result matches immutable dataset oracle", outcome: "passed" }],
					},
				});
				const completed = taskBoard.get(item.taskId);
				if (completed?.status !== "completed" || completed.requirementRevision !== task?.requirementRevision)
					throw new Error(`Lead board completion was not persisted for ${item.taskCode}`);
				acceptedOutcomes.push({
					taskKey: item.key,
					taskId: item.taskId,
					taskCode: item.taskCode,
					requirementRevision: attempt.requirementRevision,
					runId,
					artifactPath: artifact.path,
					artifactDigest: artifact.sha256,
					workerName,
					membershipId,
				});
				observations.set(item.taskId, {
					taskKey: item.key,
					taskId: item.taskId,
					taskCode: item.taskCode,
					statusBeforeTeardown: completed.status,
					blockedBy: completed.blockedBy,
					attemptStatus: attempt.status,
					runStatus: managerRun.status,
					artifactWasReadAndValidated: true,
					accepted: true,
				});
			}
		};

		for (let offset = 0; offset < workItems.length; offset += configuredWorkers)
			await runBatch(workItems.slice(offset, offset + configuredWorkers));

		const allPrerequisitesAccepted = workItems.every((item) =>
			acceptedOutcomes.some((outcome) => outcome.taskId === item.taskId),
		);
		if (allPrerequisitesAccepted) {
			const ready = board.get(integration.taskId);
			if (ready?.blockedBy.length !== 0) throw new Error("Integration dependencies did not open after acceptance");
			await runBatch([integration]);
		} else if (board.get(integration.taskId)?.blockedBy.length === 0) {
			throw new Error("Integration gate opened despite an unaccepted prerequisite");
		}

		const elapsedMs = Number((performance.now() - startedAt).toFixed(3));
		if (backend.peakActive > configuredWorkers)
			throw new Error("Observed synthetic active workers exceeded configured capacity");
		const taskObservations = [...workItems, integration].map((item) => {
			const observation = observations.get(item.taskId);
			if (observation) return observation;
			const task = taskBoard.get(item.taskId);
			const lastAttempt = task?.attempts.at(-1);
			return {
				taskKey: item.key,
				taskId: item.taskId,
				taskCode: item.taskCode,
				statusBeforeTeardown: task?.status ?? "pending",
				blockedBy: task?.blockedBy ?? [],
				...(lastAttempt ? { attemptStatus: lastAttempt.status } : {}),
				artifactWasReadAndValidated: false,
				accepted: false,
			} satisfies AcceptedOutcomeTaskObservation;
		});
		benchmarkResult = {
			report: {
				benchmarkKind: "synthetic_lifecycle",
				datasetVersion: DATASET_VERSION,
				datasetHash: DATASET_HASH,
				configuredWorkers,
				observedPeakActiveWorkers: backend.peakActive,
				acceptedCount: acceptedOutcomes.length,
				acceptedOutcomes,
				rejectedOutcomes,
				elapsedMs,
				msPerAcceptedTask: acceptedOutcomes.length ? Number((elapsedMs / acceptedOutcomes.length).toFixed(3)) : null,
				providerCost: null,
				costPerAcceptedTask: null,
				providerCostAvailability: "unavailable_fake_backend_has_no_billing",
				syntheticTiming: `FakeBackend fixed ${SYNTHETIC_DELAY_MS}ms post-wave delay; synthetic only`,
				providerPerformanceClaim: false,
				interpretation:
					"Local synthetic work-and-acceptance window, excluding fixture setup/teardown; this does not satisfy real-provider/A-B skill performance measurement and makes no provider-performance claim.",
			},
			taskObservations,
			workerNames,
			dependencyGateEnforced,
			teardownVerified: false,
		};
	} finally {
		backend.abortWave();
		let teardownError: unknown;
		try {
			await execution?.drainSettlements();
			await backend.drainSyntheticWork();
		} catch (error) {
			teardownError = error;
		}
		try {
			if (app) await app.sessionShutdown();
		} catch (error) {
			teardownError ??= error;
		}
		try {
			if (app) await app.manager.dispose();
		} catch (error) {
			teardownError ??= error;
		} finally {
			execution?.dispose();
			board?.dispose();
		}
		teardownVerified =
			teardownError === undefined &&
			backend.activeWorkers === 0 &&
			backend.pendingSyntheticJobs === 0 &&
			!app?.manager.hasRunning() &&
			[...runIds].every((runId) => {
				const run = app?.manager.get(runId);
				return run === undefined || !["queued", "starting", "running"].includes(run.status);
			});
		if (teardownVerified) rmSync(root, { recursive: true, force: true });
		else
			teardownFailure = new Error("Benchmark service teardown did not verify all worker settlements", {
				cause: teardownError,
			});
	}
	if (teardownFailure) throw teardownFailure;
	if (!benchmarkResult) throw new Error("Benchmark did not produce a structured report");
	benchmarkResult.teardownVerified = teardownVerified;
	return benchmarkResult;
}
