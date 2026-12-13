// Durable, session-scoped unified task board. Per-task writes are atomic; the
// board lock serializes DAG validation, code allocation, claims and reservations.
import { createHash, randomUUID } from "node:crypto";
import {
	chmodSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmdirSync,
	rmSync,
	watch,
	writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { isMailboxAddress } from "../domain/mailbox.js";
import {
	type BoardTask,
	DEFAULT_CORRECTIVE_RESERVATIONS,
	isTaskCode,
	isTaskId,
	parseBoardTask,
	TASK_SCHEMA_VERSION,
	type TaskAttempt,
	type TaskContext,
	type TaskExecutionPlan,
	type TaskOutcome,
	type TaskProjection,
	type TaskRecoveryBudget,
	type TaskRecoveryGrant,
	type TaskSpec,
	type TaskStatus,
} from "../domain/task-board.js";
import { consumeTaskRecoveryApproval, type TaskRecoveryApproval } from "./task-recovery-approval.js";
export interface TaskBoardPublicationPort {
	transact<T>(operation: () => T): T;
	assertTask(task: Readonly<BoardTask>): void;
}
export interface TaskBoardServiceOptions {
	teamDir: string;
	self: string;
	selfMembershipId?: string;
	now?: () => number;
	assertWritable?: () => void;
	/** Optional serialization and private-reference validation hook; not collection authority. */
	publication?: TaskBoardPublicationPort;
}
export type TaskBoardChange = { type: "created" | "updated" | "removed"; task?: TaskProjection; id: string };
/** Internal compare-and-set identity for reconciliation writes; not a tool parameter. */
export interface TaskClaimGuard {
	owner: string | undefined;
	ownerMembershipId: string | undefined;
	ownerReservationId: string | undefined;
}
export interface TaskFilters {
	status?: TaskStatus;
	assignee?: string;
	owner?: string;
	blocked?: boolean;
	query?: string;
}
export interface TaskWorkUnitStatus {
	taskId: string;
	workUnitId: string;
	initialUsed: number;
	initialLimit: 1;
	correctiveUsed: number;
	correctiveLimit: number;
	remainingReservations: number;
	exhausted: boolean;
	hasUnresolvedAttempt: boolean;
	approvalFingerprint: string;
}
export class TaskCorrectiveBudgetExhaustedError extends Error {
	readonly workUnitId: string;
	constructor(workUnitId: string) {
		super(`Original work unit ${workUnitId} has exhausted its durable execution reservation budget`);
		this.name = "TaskCorrectiveBudgetExhaustedError";
		this.workUnitId = workUnitId;
	}
}
export class TaskRecoveryStateError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "TaskRecoveryStateError";
	}
}
interface TaskBoardSnapshot {
	files?: string[];
	tasks?: BoardTask[];
	byId: Map<string, BoardTask | undefined>;
	byCode: Map<string, BoardTask>;
	byReference: Map<string, BoardTask>;
}
const clone = <T>(v: T): T => structuredClone(v);
interface CapturedTaskBoardPublication {
	receiver: TaskBoardPublicationPort;
	transact: TaskBoardPublicationPort["transact"];
	assertTask: TaskBoardPublicationPort["assertTask"];
}
function isAsyncFunction(value: unknown): boolean {
	return typeof value === "function" && value.constructor?.name === "AsyncFunction";
}
function isThenable(value: unknown): boolean {
	if ((typeof value !== "object" || value === null) && typeof value !== "function") return false;
	let then: unknown;
	try {
		then = (value as { then?: unknown }).then;
	} catch (error) {
		void Promise.reject(error).catch(() => {});
		return true;
	}
	if (typeof then !== "function") return false;
	void Promise.resolve(value).catch(() => {});
	return true;
}
export class TaskBoardService {
	readonly taskDir: string;
	readonly self: string;
	private readonly selfMembershipId: string | undefined;
	private readonly now: () => number;
	private readonly assertWritable: (() => void) | undefined;
	private readonly publication: CapturedTaskBoardPublication | undefined;
	private listeners = new Set<(event: TaskBoardChange) => void>();
	private fsWatcher: ReturnType<typeof watch> | undefined;
	private watchListeners = new Set<() => void>();
	private watchTimer: ReturnType<typeof setTimeout> | undefined;
	constructor(options: TaskBoardServiceOptions) {
		if (!isMailboxAddress(options.self)) throw new Error("Invalid task board participant name");
		this.taskDir = join(options.teamDir, "tasks");
		this.self = options.self;
		this.selfMembershipId = options.selfMembershipId;
		this.now = options.now ?? (() => Date.now());
		this.assertWritable = options.assertWritable;
		if (options.publication !== undefined) {
			const receiver = options.publication;
			const transact = receiver?.transact;
			const assertTask = receiver?.assertTask;
			if (!receiver || typeof transact !== "function" || typeof assertTask !== "function")
				throw new Error("Task publication port requires callable transact and assertTask methods");
			if (isAsyncFunction(transact) || isAsyncFunction(assertTask))
				throw new Error("Task publication port methods must be synchronous");
			this.publication = { receiver, transact, assertTask };
		} else this.publication = undefined;
		this.assertWritable?.();
		mkdirSync(this.taskDir, { recursive: true, mode: 0o700 });
		chmodSync(this.taskDir, 0o700);
	}
	/** Necessary native wiring check: exact port actually captured by this board, not option presence. */
	assertPublicationInstalled(port: TaskBoardPublicationPort): void {
		if (
			!this.publication ||
			this.publication.receiver !== port ||
			this.publication.transact !== port.transact ||
			this.publication.assertTask !== port.assertTask
		)
			throw new Error("Task board does not have the exact original publication port installed.");
	}

	create(input: {
		title: string;
		description?: string;
		dependencies?: string[];
		spec?: TaskSpec;
		context?: TaskContext;
		executionPlan?: TaskExecutionPlan;
		assignee?: string;
		reviewRequested?: boolean;
		continuationOf?: string;
	}): TaskProjection {
		if (typeof input.title !== "string" || !input.title.trim()) throw new Error("Task title must not be empty");
		return this.withBoardLock(() => {
			const snapshot = this.createSnapshot();
			const board = this.scan(snapshot);
			const deps = this.resolveDependencies(input.dependencies ?? [], snapshot);
			const at = this.now();
			const code = `T${board.reduce((n, t) => Math.max(n, t.code ? Number(t.code.slice(1)) : 0), 0) + 1}`;
			if (input.assignee !== undefined && !isMailboxAddress(input.assignee)) throw new Error("Invalid task assignee");
			const id = randomUUID();
			let workUnitId: string = id;
			if (input.continuationOf !== undefined) {
				if (
					typeof input.continuationOf !== "string" ||
					(!isTaskId(input.continuationOf) && !isTaskCode(input.continuationOf))
				)
					throw new Error("continuationOf must be an exact task ID or code");
				const continuation = this.find(input.continuationOf, snapshot);
				if (!continuation) throw new Error(`Unknown continuation task: ${input.continuationOf}`);
				const root = this.resolveWorkUnitRoot(continuation, snapshot);
				this.ensureRecoveryBudget(root, snapshot, true);
				workUnitId = root.id;
			}
			const task: BoardTask = {
				id,
				workUnitId,
				...(workUnitId === id
					? {
							recoveryBudget: {
								version: 1 as const,
								reservationBaseline: 1 + DEFAULT_CORRECTIVE_RESERVATIONS,
								initialReserved: false,
								correctiveReserved: 0,
								grants: [],
							},
						}
					: {}),
				code,
				title: input.title,
				...(input.description !== undefined ? { description: input.description } : {}),
				status: "pending",
				dependencies: deps,
				...(input.assignee ? { assignee: input.assignee } : {}),
				...(input.reviewRequested !== undefined ? { reviewRequested: input.reviewRequested } : {}),
				...(input.executionPlan !== undefined ? { executionPlan: clone(input.executionPlan) } : {}),
				requirementRevision: 1,
				spec: clone(input.spec ?? {}),
				context: clone(input.context ?? {}),
				attempts: [],
				createdAt: at,
				updatedAt: at,
			};
			const validated = parseBoardTask({ schemaVersion: TASK_SCHEMA_VERSION, ...task });
			if (!validated) throw new Error("Invalid task fields");
			this.write(validated);
			this.emit({ type: "created", id: task.id, task: this.project(validated, snapshot) });
			return this.project(validated, snapshot);
		});
	}
	update(
		input: {
			id: string;
			expectedRequirementRevision?: number;
			status?: TaskStatus;
			title?: string;
			description?: string;
			dependencies?: string[];
			spec?: TaskSpec;
			context?: TaskContext;
			executionPlan?: TaskExecutionPlan | null;
			assignee?: string | null;
			reviewRequested?: boolean;
			outcome?: TaskOutcome;
		},
		expectedClaim?: TaskClaimGuard,
	): TaskProjection {
		return this.withBoardLock(() => {
			const snapshot = this.createSnapshot();
			const task = this.require(input.id, snapshot);
			if (expectedClaim) this.assertClaim(task, expectedClaim);
			if (
				input.expectedRequirementRevision !== undefined &&
				task.requirementRevision !== input.expectedRequirementRevision
			)
				throw new Error(
					`Task revision is stale (expected ${input.expectedRequirementRevision}, current ${task.requirementRevision})`,
				);
			if (
				task.owner === this.self &&
				this.self !== "lead" &&
				(this.selfMembershipId === undefined || task.ownerMembershipId !== this.selfMembershipId)
			)
				throw new Error("Task owner membership does not match the caller");
			if (["completed", "cancelled"].includes(task.status))
				throw new Error(`${this.label(task)} is ${task.status} - terminal`);
			const requirementsChanged =
				input.title !== undefined ||
				input.description !== undefined ||
				input.spec !== undefined ||
				input.context !== undefined ||
				input.dependencies !== undefined ||
				input.assignee !== undefined ||
				input.reviewRequested !== undefined ||
				input.executionPlan !== undefined;
			if (requirementsChanged && task.attempts.some((attempt) => attempt.status === "running"))
				throw new Error("Cannot edit task requirements while an execution is active");
			if (requirementsChanged && task.status !== "pending" && input.status !== "pending")
				throw new Error(`Only pending tasks can be edited: ${this.label(task)} is ${task.status}`);
			if (input.outcome !== undefined) {
				if (task.owner !== this.self && this.self !== "lead")
					throw new Error(`Only task owner @${task.owner} or lead may update the outcome`);
				if (task.attempts.some((attempt) => attempt.status === "running"))
					throw new Error("Cannot update outcome while a task execution is active");
			}
			if (input.dependencies !== undefined)
				task.dependencies = this.resolveDependencies(input.dependencies, snapshot, task.id);
			if (input.status !== undefined) this.transition(task, input.status, input.outcome, snapshot);
			if (input.title !== undefined) {
				if (!input.title.trim()) throw new Error("Task title must not be empty");
				task.title = input.title;
			}
			if (input.description !== undefined) task.description = input.description;
			if (input.spec !== undefined) task.spec = this.mergeSpec(task.spec, input.spec);
			if (input.context !== undefined) task.context = { ...task.context, ...clone(input.context) };
			if (input.assignee !== undefined) {
				if (input.assignee === null) delete task.assignee;
				else {
					if (!isMailboxAddress(input.assignee)) throw new Error("Invalid task assignee");
					task.assignee = input.assignee;
				}
			}
			if (input.reviewRequested !== undefined) task.reviewRequested = input.reviewRequested;
			if (input.executionPlan === null) delete task.executionPlan;
			else if (input.executionPlan !== undefined) task.executionPlan = clone(input.executionPlan);
			if (input.outcome !== undefined) task.outcome = clone(input.outcome);
			if (requirementsChanged) task.requirementRevision++;
			task.updatedAt = this.now();
			if (task.workUnitId === task.id) this.ensureRecoveryBudget(task, snapshot, false);
			const validated = parseBoardTask({ schemaVersion: TASK_SCHEMA_VERSION, ...task });
			if (!validated) throw new Error("Invalid task fields");
			this.write(validated);
			this.emit({ type: "updated", id: task.id, task: this.project(validated, snapshot) });
			return this.project(validated, snapshot);
		});
	}
	private workUnitStatusFromSnapshot(task: BoardTask, snapshot: TaskBoardSnapshot): TaskWorkUnitStatus {
		const root = this.resolveWorkUnitRoot(task, snapshot);
		const budget = this.ensureRecoveryBudget(root, snapshot, false);
		const unitTasks = this.scan(snapshot)
			.filter((candidate) => candidate.workUnitId === root.id)
			.sort((a, b) => a.id.localeCompare(b.id));
		const initialUsed = budget.initialReserved ? 1 : 0;
		const correctiveLimit =
			(budget.reservationBaseline ?? 1 + DEFAULT_CORRECTIVE_RESERVATIONS) - 1 + budget.grants.length;
		const totalLimit = 1 + correctiveLimit;
		const used = initialUsed + budget.correctiveReserved;
		const hasUnresolvedAttempt = unitTasks.some((candidate) =>
			candidate.attempts.some((attempt) => attempt.status === "running"),
		);
		const requirements = unitTasks.map((candidate) => ({
			id: candidate.id,
			requirementRevision: candidate.requirementRevision,
			title: candidate.title,
			description: candidate.description ?? null,
			dependencies: candidate.dependencies,
			executionPlan: candidate.executionPlan ?? null,
			spec: candidate.spec,
			context: candidate.context,
		}));
		const unresolved = unitTasks.flatMap((candidate) =>
			candidate.attempts
				.filter((attempt) => attempt.status === "running")
				.map((attempt) => ({
					taskId: candidate.id,
					runId: attempt.runId,
					reservationId: attempt.reservationId ?? null,
				})),
		);
		const approvalFingerprint = createHash("sha256")
			.update(
				JSON.stringify({
					board: resolve(this.taskDir),
					taskId: task.id,
					rootId: root.id,
					ledger: {
						version: budget.version,
						reservationBaseline: budget.reservationBaseline,
						initialReserved: budget.initialReserved,
						correctiveReserved: budget.correctiveReserved,
						grants: budget.grants,
					},
					requirements,
					unresolved,
				}),
			)
			.digest("hex");
		const remainingReservations = Math.max(0, totalLimit - used);
		return {
			taskId: task.id,
			workUnitId: root.id,
			initialUsed,
			initialLimit: 1,
			correctiveUsed: budget.correctiveReserved,
			correctiveLimit,
			remainingReservations,
			exhausted: remainingReservations === 0,
			hasUnresolvedAttempt,
			approvalFingerprint,
		};
	}
	private hasExplicitOutcome(outcome: TaskOutcome | undefined): boolean {
		return (
			!!outcome &&
			((outcome.summary?.trim().length ?? 0) > 0 ||
				(outcome.verification?.length ?? 0) > 0 ||
				(outcome.artifacts?.length ?? 0) > 0 ||
				(outcome.remainingIssues?.length ?? 0) > 0)
		);
	}
	private mergeSpec(current: TaskSpec, patch: TaskSpec): TaskSpec {
		return {
			...current,
			...clone(patch),
			...(patch.scope !== undefined ? { scope: { ...current.scope, ...patch.scope } } : {}),
		};
	}
	private transition(
		task: BoardTask,
		status: TaskStatus,
		outcome: TaskOutcome | undefined,
		snapshot: TaskBoardSnapshot,
	): void {
		if (status === "in_progress") {
			if (task.status === "pending") {
				const blockers = this.blockedBy(task, snapshot);
				if (blockers.length) throw new Error(`${this.label(task)} is blocked by: ${blockers.join(", ")}`);
				task.status = status;
				task.owner = this.self;
				delete task.ownerReservationId;
				if (this.selfMembershipId !== undefined) task.ownerMembershipId = this.selfMembershipId;
				return;
			}
			if (task.status !== "in_progress") throw new Error(`Cannot claim task while it is ${task.status}`);
			if (task.owner !== this.self)
				throw new Error(`${this.label(task)} is in_progress, owned by @${task.owner} - only the owner can update it`);
			return;
		}
		if (status === "pending") {
			if (task.attempts.some((attempt) => attempt.status === "running"))
				throw new Error("Cannot release a task while an execution is active");
			if (!["in_progress", "in_review"].includes(task.status) || (task.owner !== this.self && this.self !== "lead"))
				throw new Error("Only the current owner or lead coordinator can release a claim");
			task.status = status;
			delete task.owner;
			delete task.ownerMembershipId;
			delete task.ownerReservationId;
			return;
		}
		if (status === "in_review") {
			if (task.attempts.some((attempt) => attempt.status === "running"))
				throw new Error("Cannot request review while a task execution is active");
			if (task.status !== "in_progress" || (task.owner !== this.self && this.self !== "lead"))
				throw new Error("Only the current owner or lead coordinator may request review");
			if (task.reviewRequested !== true) throw new Error("Task review was not requested");
			task.status = status;
			return;
		}
		if (status === "completed") {
			if (task.attempts.some((attempt) => attempt.status === "running"))
				throw new Error("Cannot accept completion while a task execution is active");
			const lastAttempt = task.attempts.at(-1);
			if (lastAttempt && lastAttempt.status !== "completed" && !this.hasExplicitOutcome(outcome))
				throw new Error("Failed/stopped execution requires an explicit outcome for manual acceptance");
			if (task.owner !== this.self && this.self !== "lead")
				throw new Error(`Only owner @${task.owner} or lead may accept completion`);
			if (task.status !== "in_progress" && task.status !== "in_review")
				throw new Error('Task is pending: claim it first with status "in_progress", then complete it');
			if (task.reviewRequested === true && task.status !== "in_review")
				throw new Error("Task requires review before completion");
			task.outcome = clone(outcome ?? task.outcome ?? {});
			task.status = status;
			delete task.owner;
			delete task.ownerMembershipId;
			delete task.ownerReservationId;
			return;
		}
		if (status === "cancelled") throw new Error("Task cancellation requires tasks_cancel");
	}
	cancel(input: { id: string }): TaskProjection {
		return this.withBoardLock(() => {
			const snapshot = this.createSnapshot();
			const task = this.require(input.id, snapshot);
			if (task.attempts.some((attempt) => attempt.status === "running"))
				throw new Error("Cannot cancel a task while an execution is active");
			if (task.status !== "pending")
				throw new Error(`Only pending tasks can be cancelled: ${this.label(task)} is ${task.status}`);
			const deps = this.scan(snapshot)
				.filter((x) => x.id !== task.id && x.dependencies.includes(task.id))
				.sort(
					(a, b) =>
						(Number(a.code?.slice(1)) || Number.MAX_SAFE_INTEGER) -
						(Number(b.code?.slice(1)) || Number.MAX_SAFE_INTEGER),
				)
				.map((x) => x.code ?? x.id);
			if (deps.length) throw new Error(`Cannot cancel ${this.label(task)} - it is a dependency of: ${deps.join(", ")}`);
			task.status = "cancelled";
			task.updatedAt = this.now();
			this.write(task);
			this.emit({ type: "updated", id: task.id, task: this.project(task, snapshot) });
			return this.project(task, snapshot);
		});
	}
	edit(input: { id: string; description: string }): TaskProjection {
		return this.update({ id: input.id, description: input.description });
	}
	get(id: string): TaskProjection | undefined {
		const snapshot = this.createSnapshot();
		const task = this.find(id, snapshot);
		return task ? this.project(task, snapshot) : undefined;
	}
	workUnitStatus(id: string): TaskWorkUnitStatus {
		return this.withBoardLock(() => {
			const snapshot = this.createSnapshot();
			const task = this.require(id, snapshot);
			return this.workUnitStatusFromSnapshot(task, snapshot);
		});
	}
	grantRecovery(id: string, approval: TaskRecoveryApproval): TaskRecoveryGrant {
		return this.withBoardLock(() => {
			const snapshot = this.createSnapshot();
			const task = this.require(id, snapshot);
			const status = this.workUnitStatusFromSnapshot(task, snapshot);
			if (!status.exhausted)
				throw new TaskRecoveryStateError(
					"Recovery allowance can be granted only after the work-unit budget is exhausted",
				);
			if (status.hasUnresolvedAttempt)
				throw new TaskRecoveryStateError("Recovery allowance cannot be granted while a linked attempt is unresolved");
			if (status.initialUsed + status.correctiveUsed > status.initialLimit + status.correctiveLimit)
				throw new TaskRecoveryStateError(
					"Recovery approval is invalid: stored usage exceeds its fixed capacity; reconcile the ledger first",
				);
			if (!consumeTaskRecoveryApproval(approval, this, task.id, status.workUnitId, status.approvalFingerprint))
				throw new TaskRecoveryStateError(
					"Recovery approval is invalid, stale, already used, or bound to another board/task",
				);
			const root = this.readFromSnapshot(snapshot, status.workUnitId);
			if (!root) throw new TaskRecoveryStateError(`Original work-unit root ${status.workUnitId} is missing`);
			const budget = this.ensureRecoveryBudget(root, snapshot, false);
			const grant: TaskRecoveryGrant = {
				grantId: randomUUID(),
				grantedAt: this.now(),
				reason: "User confirmed one additional corrective reservation",
				source: "direct-user-command",
			};
			root.recoveryBudget = { ...budget, grants: [...budget.grants, grant] };
			root.updatedAt = this.now();
			this.write(root);
			this.emit({ type: "updated", id: root.id, task: this.project(root, snapshot) });
			return clone(grant);
		});
	}
	list(filters: TaskFilters = {}): TaskProjection[] {
		const snapshot = this.createSnapshot();
		const query = filters.query?.trim().toLocaleLowerCase();
		return this.scan(snapshot)
			.filter((task) => {
				if (filters.status !== undefined && task.status !== filters.status) return false;
				if (filters.assignee !== undefined && task.assignee !== filters.assignee) return false;
				if (filters.owner !== undefined && task.owner !== filters.owner) return false;
				if (filters.blocked !== undefined && this.blockedBy(task, snapshot).length > 0 !== filters.blocked)
					return false;
				return (
					!query ||
					`${task.code ?? task.id} ${task.title} ${task.description ?? ""}`.toLocaleLowerCase().includes(query)
				);
			})
			.sort(
				(a, b) =>
					(Number(a.code?.slice(1)) || Number.MAX_SAFE_INTEGER) -
						(Number(b.code?.slice(1)) || Number.MAX_SAFE_INTEGER) || a.createdAt - b.createdAt,
			)
			.map((task) => this.project(task, snapshot));
	}
	subscribe(listener: (event: TaskBoardChange) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}
	dispose(): void {
		this.fsWatcher?.close();
		this.fsWatcher = undefined;
		if (this.watchTimer !== undefined) clearTimeout(this.watchTimer);
		this.watchTimer = undefined;
		this.watchListeners.clear();
		this.listeners.clear();
	}
	watch(listener: () => void): () => void {
		this.watchListeners.add(listener);
		if (!this.fsWatcher)
			this.fsWatcher = watch(this.taskDir, (_event, filename) => {
				if (filename !== null && filename !== undefined) {
					const name = filename.toString();
					if (!name.endsWith(".json") || name === "board.json") return;
				}
				if (this.watchTimer !== undefined) return;
				this.watchTimer = setTimeout(() => {
					this.watchTimer = undefined;
					for (const observer of this.watchListeners) {
						try {
							observer();
						} catch (error) {
							console.warn(
								`[pi-teams] Task board watcher failed: ${error instanceof Error ? error.message : String(error)}`,
							);
						}
					}
				}, 10);
			});
		return () => {
			this.watchListeners.delete(listener);
			if (this.watchListeners.size === 0) {
				this.fsWatcher?.close();
				this.fsWatcher = undefined;
				if (this.watchTimer !== undefined) clearTimeout(this.watchTimer);
				this.watchTimer = undefined;
			}
		};
	}
	private assertClaim(task: BoardTask, expected: TaskClaimGuard): void {
		if (
			task.owner !== expected.owner ||
			task.ownerMembershipId !== expected.ownerMembershipId ||
			task.ownerReservationId !== expected.ownerReservationId
		)
			throw new Error("Task claim changed since reconciliation");
	}
	bindOwnerMembership(id: string, membershipId: string | undefined, expectedClaim?: TaskClaimGuard): TaskProjection {
		return this.withBoardLock(() => {
			const snapshot = this.createSnapshot();
			const task = this.require(id, snapshot);
			if (expectedClaim) {
				this.assertClaim(task, expectedClaim);
				if (
					membershipId === undefined ||
					task.ownerReservationId === undefined ||
					!task.attempts.some(
						(attempt) =>
							attempt.reservationId === task.ownerReservationId &&
							attempt.teammateName === task.owner &&
							attempt.membershipId === membershipId,
					)
				)
					throw new Error("Task claim membership proof no longer matches the binding");
			}
			if (task.status !== "in_progress" && task.status !== "in_review")
				throw new Error("Task owner membership requires an active claim");
			if (task.ownerMembershipId !== undefined && task.ownerMembershipId !== membershipId)
				throw new Error("Task owner membership does not match the binding");
			if (membershipId !== undefined) task.ownerMembershipId = membershipId;
			task.updatedAt = this.now();
			this.write(task);
			return this.project(task, snapshot);
		});
	}

	reserveAttempt(id: string, runId: string): TaskAttempt {
		return this.withBoardLock(() => {
			const snapshot = this.createSnapshot();
			const t = this.require(id, snapshot);
			if (t.status !== "in_progress" || t.owner !== this.self)
				throw new Error("Execution requires an in_progress task owned by the caller");
			return this.reserveAttemptCore(t, runId, snapshot);
		});
	}
	reserveExecution(
		id: string,
		reservationId: string,
		owner: string,
		coordinator: boolean,
		expectedRequirementRevision?: number,
		expectedStatus?: TaskStatus,
		ownerMembershipId?: string,
	): {
		attempt: TaskAttempt;
		task: TaskProjection;
		previous: {
			status: "pending" | "in_progress";
			owner?: string;
			ownerMembershipId?: string;
			ownerReservationId?: string;
		};
	} {
		return this.withBoardLock(() => {
			const snapshot = this.createSnapshot();
			const task = this.require(id, snapshot);
			if (expectedStatus !== undefined && task.status !== expectedStatus)
				throw new Error(`Task status is stale (expected ${expectedStatus}, current ${task.status})`);
			if (expectedRequirementRevision !== undefined && task.requirementRevision !== expectedRequirementRevision)
				throw new Error(
					`Task revision is stale (expected ${expectedRequirementRevision}, current ${task.requirementRevision})`,
				);
			if (task.attempts.some((attempt) => attempt.status === "running"))
				throw new Error("Task already has an active attempt");
			if (task.owner === owner && task.status === "in_progress") {
				const associatedAttempt = task.attempts.find((attempt) => attempt.reservationId === task.ownerReservationId);
				const verifiedOwner =
					ownerMembershipId !== undefined &&
					(task.ownerMembershipId === ownerMembershipId ||
						(task.ownerMembershipId === undefined &&
							task.ownerReservationId !== undefined &&
							associatedAttempt?.teammateName === owner &&
							associatedAttempt.membershipId === ownerMembershipId));
				if (!verifiedOwner) throw new Error("Task owner membership does not match the executor");
			}
			const previous = {
				status: task.status === "pending" ? ("pending" as const) : ("in_progress" as const),
				...(task.owner !== undefined ? { owner: task.owner } : {}),
				...(task.ownerMembershipId !== undefined ? { ownerMembershipId: task.ownerMembershipId } : {}),
				...(task.ownerReservationId !== undefined ? { ownerReservationId: task.ownerReservationId } : {}),
			};
			if (task.status === "pending") {
				const blockers = this.blockedBy(task, snapshot);
				if (blockers.length) throw new Error(`${this.label(task)} is blocked by: ${blockers.join(", ")}`);
				task.status = "in_progress";
				task.owner = owner;
			} else if (task.status !== "in_progress")
				throw new Error(`Task must be pending or in_progress to execute (${task.status})`);
			else if (task.owner !== owner) {
				if (!coordinator || task.owner !== this.self)
					throw new Error(`Task is claimed by @${task.owner}; only that owner may execute it`);
				task.owner = owner;
				delete task.ownerMembershipId;
			}
			// Publish a verifiable claim with the reservation, before observers or shutdown can inspect it.
			if (ownerMembershipId !== undefined) task.ownerMembershipId = ownerMembershipId;
			const attempt = this.reserveAttemptCore(task, reservationId, snapshot);
			return { attempt, task: this.project(task, snapshot), previous };
		});
	}
	private reserveAttemptCore(t: BoardTask, runId: string, snapshot: TaskBoardSnapshot): TaskAttempt {
		if (t.attempts.some((a) => a.status === "running")) throw new Error("Task already has an active attempt");
		const reservation = this.reserveWorkUnitSlot(t, snapshot);
		if (reservation.root.id !== t.id) {
			reservation.root.recoveryBudget = reservation.nextBudget;
			reservation.root.updatedAt = this.now();
			this.write(reservation.root);
			this.emit({
				type: "updated",
				id: reservation.root.id,
				task: this.project(reservation.root, snapshot),
			});
		} else {
			t.recoveryBudget = reservation.nextBudget;
		}
		const a: TaskAttempt = {
			runId,
			workUnitId: t.workUnitId as string,
			reservationKind: reservation.kind,
			...(t.owner !== undefined ? { teammateName: t.owner } : {}),
			reservationId: runId,
			startedAt: this.now(),
			status: "running",
			requirementRevision: t.requirementRevision,
			requirementSnapshot: {
				title: t.title,
				...(t.description !== undefined ? { description: t.description } : {}),
				dependencies: [...t.dependencies],
				...(t.executionPlan !== undefined ? { executionPlan: clone(t.executionPlan) } : {}),
				spec: clone(t.spec),
				context: clone(t.context),
			},
		};
		t.attempts.push(a);
		t.ownerReservationId = runId;
		t.updatedAt = this.now();
		this.write(t);
		this.emit({ type: "updated", id: t.id, task: this.project(t, snapshot) });
		return clone(a);
	}
	private reserveWorkUnitSlot(
		task: BoardTask,
		snapshot: TaskBoardSnapshot,
	): { root: BoardTask; kind: "initial" | "corrective"; nextBudget: TaskRecoveryBudget } {
		const root = this.resolveWorkUnitRoot(task, snapshot);
		const budget = this.ensureRecoveryBudget(root, snapshot, true);
		const unitTasks = this.scan(snapshot).filter((candidate) => candidate.workUnitId === root.id);
		if (unitTasks.some((candidate) => candidate.attempts.some((attempt) => attempt.status === "running")))
			throw new TaskRecoveryStateError(`Original work unit ${root.id} already has an unresolved running attempt`);
		const used = Number(budget.initialReserved) + budget.correctiveReserved;
		const limit = (budget.reservationBaseline ?? 1 + DEFAULT_CORRECTIVE_RESERVATIONS) + budget.grants.length;
		if (used >= limit) throw new TaskCorrectiveBudgetExhaustedError(root.id);
		const kind = budget.initialReserved ? "corrective" : "initial";
		return {
			root,
			kind,
			nextBudget: {
				...budget,
				initialReserved: true,
				correctiveReserved: budget.correctiveReserved + (kind === "corrective" ? 1 : 0),
				grants: clone(budget.grants),
			},
		};
	}
	private resolveWorkUnitRoot(task: BoardTask, snapshot: TaskBoardSnapshot): BoardTask {
		const workUnitId = task.workUnitId;
		if (!workUnitId || !isTaskId(workUnitId))
			throw new TaskRecoveryStateError(`Task ${task.id} has no valid original work-unit identity`);
		const root = this.readFromSnapshot(snapshot, workUnitId);
		if (!root || root.id !== workUnitId)
			throw new TaskRecoveryStateError(`Original work-unit root ${workUnitId} is missing; recovery is required`);
		if (root.workUnitId !== root.id)
			throw new TaskRecoveryStateError(`Original work-unit lineage for task ${task.id} is contradictory`);
		return root;
	}
	private ensureRecoveryBudget(
		root: BoardTask,
		snapshot: TaskBoardSnapshot,
		persistMigration: boolean,
	): TaskRecoveryBudget {
		if (root.workUnitId !== root.id)
			throw new TaskRecoveryStateError(`Task ${root.id} is not an original work-unit root`);
		const unitTasks = this.scan(snapshot).filter((candidate) => candidate.workUnitId === root.id);
		const attemptCount = unitTasks.reduce((count, candidate) => count + candidate.attempts.length, 0);
		if (!root.recoveryBudget) {
			root.recoveryBudget = {
				version: 1,
				reservationBaseline: Math.max(1 + DEFAULT_CORRECTIVE_RESERVATIONS, attemptCount),
				initialReserved: attemptCount > 0,
				correctiveReserved: Math.max(0, attemptCount - 1),
				grants: [],
			};
			if (persistMigration) {
				root.updatedAt = this.now();
				this.write(root);
				this.emit({ type: "updated", id: root.id, task: this.project(root, snapshot) });
			}
		} else {
			if (root.recoveryBudget.reservationBaseline === undefined) {
				const legacyAttempts = unitTasks.reduce(
					(count, candidate) =>
						count + candidate.attempts.filter((attempt) => attempt.reservationKind === undefined).length,
					0,
				);
				root.recoveryBudget.reservationBaseline = Math.max(1 + DEFAULT_CORRECTIVE_RESERVATIONS, legacyAttempts);
				if (persistMigration) {
					root.updatedAt = this.now();
					this.write(root);
					this.emit({ type: "updated", id: root.id, task: this.project(root, snapshot) });
				}
			}
			const reserved = Number(root.recoveryBudget.initialReserved) + root.recoveryBudget.correctiveReserved;
			if (reserved < attemptCount)
				throw new TaskRecoveryStateError(`Original work-unit budget for ${root.id} contradicts its durable attempts`);
		}
		return root.recoveryBudget;
	}
	rollbackReservation(
		id: string,
		reservationId: string,
		error: string,
		previous: {
			status: "pending" | "in_progress";
			owner?: string;
			ownerMembershipId?: string;
			ownerReservationId?: string;
		},
	): TaskProjection {
		return this.withBoardLock(() => {
			const snapshot = this.createSnapshot();
			const task = this.require(id, snapshot);
			const attempt = task.attempts.find((item) => item.reservationId === reservationId);
			if (attempt?.status === "running")
				Object.assign(attempt, { status: "failed" as const, error, settledAt: this.now() });
			task.status = previous.status;
			if (previous.owner !== undefined) task.owner = previous.owner;
			else delete task.owner;
			if (previous.ownerMembershipId !== undefined) task.ownerMembershipId = previous.ownerMembershipId;
			else delete task.ownerMembershipId;
			if (previous.ownerReservationId !== undefined) task.ownerReservationId = previous.ownerReservationId;
			else delete task.ownerReservationId;
			task.updatedAt = this.now();
			this.write(task);
			this.emit({ type: "updated", id: task.id, task: this.project(task, snapshot) });
			return this.project(task, snapshot);
		});
	}
	bindAttempt(id: string, reservationId: string, runId: string, membershipId?: string): TaskProjection {
		return this.withBoardLock(() => {
			const snapshot = this.createSnapshot();
			const t = this.require(id, snapshot);
			const a = t.attempts.find((x) => x.reservationId === reservationId);
			if (!a || (a.status !== "running" && a.runId !== runId))
				throw new Error("Task execution reservation is no longer active");
			if (a.membershipId !== undefined && a.membershipId !== membershipId)
				throw new Error("Task attempt membership does not match the binding");
			if (membershipId !== undefined) {
				const sameClaim =
					(t.status === "in_progress" || t.status === "in_review") &&
					t.owner === a.teammateName &&
					t.ownerReservationId === reservationId;
				const compatibleMembership = t.ownerMembershipId === undefined || t.ownerMembershipId === membershipId;
				if (a.status === "running" && (!sameClaim || !compatibleMembership))
					throw new Error("Task owner membership does not match the binding");
				if (sameClaim && compatibleMembership) t.ownerMembershipId = membershipId;
			}
			a.runId = runId;
			if (membershipId !== undefined) a.membershipId = membershipId;
			t.updatedAt = this.now();
			this.write(t);
			this.emit({ type: "updated", id: t.id, task: this.project(t, snapshot) });
			return this.project(t, snapshot);
		});
	}
	settleAttempt(id: string, runId: string, result: Partial<TaskAttempt>): TaskProjection {
		return this.withBoardLock(() => {
			const snapshot = this.createSnapshot();
			const t = this.require(id, snapshot);
			const a = t.attempts.find((x) => x.runId === runId || x.reservationId === runId);
			if (a?.status !== "running") return this.project(t, snapshot);
			const workUnitId = a.workUnitId;
			const reservationKind = a.reservationKind;
			Object.assign(a, clone(result));
			if (workUnitId === undefined) delete a.workUnitId;
			else a.workUnitId = workUnitId;
			if (reservationKind === undefined) delete a.reservationKind;
			else a.reservationKind = reservationKind;
			if (a.status === "running") throw new Error("Attempt settlement must be terminal");
			t.updatedAt = this.now();
			this.write(t);
			this.emit({ type: "updated", id: t.id, task: this.project(t, snapshot) });
			return this.project(t, snapshot);
		});
	}
	private resolveDependencies(refs: string[], snapshot: TaskBoardSnapshot, selfId?: string): string[] {
		if (!Array.isArray(refs) || !refs.every(isTaskId)) throw new Error("Dependencies must reference existing task IDs");
		const board = this.scan(snapshot);
		const ids = refs.map((ref) => {
			const dep = snapshot.byReference.get(ref);
			if (!dep) throw new Error(`Unknown task dependency: ${ref}`);
			return dep.id;
		});
		if (new Set(ids).size !== ids.length) throw new Error("Duplicate task dependency");
		if (selfId && ids.includes(selfId)) throw new Error("Task dependency cycle detected");
		const graph = new Map(board.map((t) => [t.id, t.dependencies]));
		if (selfId) graph.set(selfId, ids);
		for (const id of ids)
			if (this.reaches(id, selfId ?? "", graph, new Set())) throw new Error("Task dependency cycle detected");
		return ids;
	}
	private reaches(from: string, target: string, graph: Map<string, string[]>, seen: Set<string>): boolean {
		if (from === target) return true;
		if (seen.has(from)) return false;
		seen.add(from);
		return (graph.get(from) ?? []).some((n) => this.reaches(n, target, graph, seen));
	}
	private blockedBy(task: BoardTask, snapshot: TaskBoardSnapshot): string[] {
		return task.dependencies.flatMap((id) => {
			const dependency = this.readFromSnapshot(snapshot, id);
			return dependency?.status === "completed" ? [] : [dependency?.code ?? id];
		});
	}
	private project(task: BoardTask, snapshot: TaskBoardSnapshot): TaskProjection {
		const dependencies = task.dependencies.map((id) => ({ id, task: this.readFromSnapshot(snapshot, id) }));
		return {
			...clone(task),
			dependencies: dependencies.map(({ id, task: dependency }) => dependency?.code ?? id),
			blockedBy: dependencies.flatMap(({ id, task: dependency }) =>
				dependency?.status === "completed" ? [] : [dependency?.code ?? id],
			),
		};
	}
	private require(id: string, snapshot: TaskBoardSnapshot): BoardTask {
		const task = this.find(id, snapshot);
		if (!task) throw new Error(`Unknown task: ${id}`);
		return task;
	}
	private find(id: string, snapshot: TaskBoardSnapshot): BoardTask | undefined {
		if (!isTaskCode(id)) return this.readFromSnapshot(snapshot, id);
		if (this.taskFiles(snapshot).includes(`${id}.json`)) {
			const direct = this.readFromSnapshot(snapshot, id);
			if (direct) return direct;
		}
		this.scan(snapshot);
		return snapshot.byCode.get(id);
	}
	private createSnapshot(): TaskBoardSnapshot {
		return { byId: new Map(), byCode: new Map(), byReference: new Map() };
	}
	private readFromSnapshot(snapshot: TaskBoardSnapshot, id: string): BoardTask | undefined {
		if (!snapshot.byId.has(id)) {
			const task = this.read(id);
			snapshot.byId.set(id, task);
			if (task?.code && !snapshot.byCode.has(task.code)) snapshot.byCode.set(task.code, task);
		}
		return snapshot.byId.get(id);
	}
	private taskFiles(snapshot: TaskBoardSnapshot): string[] {
		if (snapshot.files === undefined)
			snapshot.files = readdirSync(this.taskDir).filter((name) => name.endsWith(".json") && name !== "board.json");
		return snapshot.files;
	}
	private scan(snapshot: TaskBoardSnapshot): BoardTask[] {
		if (snapshot.tasks) return snapshot.tasks;
		snapshot.tasks = this.taskFiles(snapshot)
			.map((name) => this.readFromSnapshot(snapshot, name.slice(0, -5)))
			.filter((task): task is BoardTask => !!task);
		snapshot.byCode.clear();
		snapshot.byReference.clear();
		for (const task of snapshot.tasks) {
			if (task.code && !snapshot.byCode.has(task.code)) snapshot.byCode.set(task.code, task);
			if (!snapshot.byReference.has(task.id)) snapshot.byReference.set(task.id, task);
			if (task.code && !snapshot.byReference.has(task.code)) snapshot.byReference.set(task.code, task);
		}
		return snapshot.tasks;
	}
	private read(id: string): BoardTask | undefined {
		try {
			const value = JSON.parse(readFileSync(join(this.taskDir, `${id}.json`), "utf8"));
			const parsed = parseBoardTask(value);
			if (!parsed || parsed.id !== id) throw new Error(`Malformed task file ${id}`);
			return parsed;
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
			throw e;
		}
	}
	private write(t: BoardTask): void {
		if (!t.workUnitId) throw new TaskRecoveryStateError(`Task ${t.id} has no original work-unit identity`);
		if (t.workUnitId === t.id && !t.recoveryBudget) t.recoveryBudget = this.reconstructRecoveryBudget(t.id, t);
		const validated = parseBoardTask({ schemaVersion: TASK_SCHEMA_VERSION, ...t });
		if (!validated) throw new Error(`Invalid task fields for ${t.id}`);
		const publication = this.publication;
		if (publication) {
			const result = publication.assertTask.call(publication.receiver, clone(validated));
			if (isThenable(result)) throw new Error("Task publication assertTask must be synchronous");
		}
		const target = join(this.taskDir, `${t.id}.json`),
			tmp = join(this.taskDir, `.${t.id}.${randomUUID()}.tmp`);
		try {
			writeFileSync(tmp, JSON.stringify({ schemaVersion: TASK_SCHEMA_VERSION, ...validated }), {
				mode: 0o600,
				flag: "wx",
			});
			chmodSync(tmp, 0o600);
			renameSync(tmp, target);
		} finally {
			rmSync(tmp, { force: true });
		}
	}
	private reconstructRecoveryBudget(workUnitId: string, currentRoot?: BoardTask): TaskRecoveryBudget {
		const snapshot = this.createSnapshot();
		const unitTasks = this.scan(snapshot).filter((task) => task.workUnitId === workUnitId);
		if (currentRoot) {
			const index = unitTasks.findIndex((task) => task.id === currentRoot.id);
			if (index === -1) unitTasks.push(currentRoot);
			else unitTasks[index] = currentRoot;
		}
		const attemptCount = unitTasks.reduce((count, task) => count + task.attempts.length, 0);
		return {
			version: 1,
			reservationBaseline: Math.max(1 + DEFAULT_CORRECTIVE_RESERVATIONS, attemptCount),
			initialReserved: attemptCount > 0,
			correctiveReserved: Math.max(0, attemptCount - 1),
			grants: [],
		};
	}
	/**
	 * Serializes every board.lock unlink. This marker is never auto-recovered:
	 * after a crash, remove it only when all task-board writers are stopped.
	 */
	private withRecoveryMarker<T>(fn: () => T): T {
		const gate = join(this.taskDir, "board.lock.mutation");
		try {
			mkdirSync(gate, { mode: 0o700 });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EEXIST")
				throw new Error("Task board conflict: board.lock.mutation exists; inspect it only after all writers stop");
			throw error;
		}
		try {
			return fn();
		} finally {
			try {
				rmdirSync(gate);
			} catch (error) {
				console.warn(
					`[pi-teams] Could not remove task-board mutation gate ${gate}; operations will fail closed until all writers stop and it is removed: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}
	}
	private releaseBoardLock(lock: string, token: string, retry = 0): void {
		try {
			this.withRecoveryMarker(() => {
				try {
					if (readFileSync(lock, "utf8") === token) rmSync(lock);
				} catch {
					// Preserve operation errors; an unreadable lock is left for safe recovery.
				}
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (message.includes("board.lock.mutation exists") && retry < 6) {
				const timer = setTimeout(() => this.releaseBoardLock(lock, token, retry + 1), 10 * 2 ** retry);
				timer.unref?.();
				return;
			}
			console.warn(`[pi-teams] Could not release task-board lock ${token}; leaving it fail-closed: ${message}`);
		}
	}
	private withBoardLock<T>(fn: () => T): T {
		if (!this.publication) return this.withBoardLockBody(fn);
		const publication = this.publication;
		let state: "ready" | "running" | "completed" | "closed" = "ready";
		let result!: T;
		let operationError: unknown;
		let hasOperationError = false;
		let invalidInvocation = false;
		let operationCompleted = false;
		const operation = (): T => {
			if (state !== "ready") {
				invalidInvocation = true;
				throw new Error("Task publication transaction operation is closed or already invoked");
			}
			state = "running";
			try {
				result = this.withBoardLockBody(fn);
				return result;
			} catch (error) {
				operationError = error;
				hasOperationError = true;
				throw error;
			} finally {
				operationCompleted = true;
				if (state === "running") state = "completed";
			}
		};
		let transactionResult: unknown;
		let transactionError: unknown;
		let hasTransactionError = false;
		try {
			transactionResult = publication.transact.call(publication.receiver, operation);
		} catch (error) {
			transactionError = error;
			hasTransactionError = true;
		} finally {
			state = "closed";
		}
		if (isThenable(transactionResult)) throw new Error("Task publication transact must be synchronous");
		if (invalidInvocation)
			throw new Error("Task publication transaction operation must run exactly once synchronously");
		if (hasOperationError) throw operationError;
		if (hasTransactionError) throw transactionError;
		if (!operationCompleted)
			throw new Error("Task publication transaction must invoke its operation synchronously exactly once");
		if (!Object.is(result, transactionResult))
			throw new Error("Task publication transact must return its operation result synchronously");
		return result;
	}
	private withBoardLockBody<T>(fn: () => T): T {
		this.assertWritable?.();
		const lock = join(this.taskDir, "board.lock");
		const token = `${process.pid}:${randomUUID()}`;
		const acquire = (): boolean => {
			try {
				writeFileSync(lock, token, { mode: 0o600, flag: "wx" });
				return true;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
				return false;
			}
		};
		if (!acquire()) {
			let existing: string | undefined;
			try {
				existing = readFileSync(lock, "utf8");
			} catch {
				/* A just-created lock may not be readable yet; fail without stealing it. */
			}
			if (!existing) throw new Error("Task board conflict: another update is in progress");
			const acquired = this.withRecoveryMarker(() => {
				try {
					if (readFileSync(lock, "utf8") !== existing) return false;
				} catch {
					return false;
				}
				const match = /^(\d+):[0-9a-f-]+$/i.exec(existing);
				const pid = match?.[1] ? Number(match[1]) : undefined;
				if (pid === undefined || !Number.isSafeInteger(pid) || pid <= 0) return false;
				try {
					process.kill(pid, 0);
					return false;
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "ESRCH") return false;
				}
				rmSync(lock);
				// Keep the exclusive marker through wx acquisition. A normal writer may
				// win the gap; in that case leave its new lock untouched and fail.
				return acquire();
			});
			if (!acquired) throw new Error("Task board conflict: another update is in progress");
		}
		try {
			return fn();
		} finally {
			this.releaseBoardLock(lock, token);
		}
	}
	private label(t: BoardTask): string {
		return `${t.code ?? t.id} "${t.title}"`;
	}
	private emit(event: TaskBoardChange): void {
		for (const listener of this.listeners) listener(event);
	}
}
