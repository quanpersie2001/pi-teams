import { createHash } from "node:crypto";
import type { AgentRun } from "../domain/agent-run.js";
import type { CausalTraceEventInput } from "../domain/causal-trace.js";
import { validateCausalTraceArtifactPath } from "../domain/causal-trace.js";
import type { AgentLifecycleEventName } from "../domain/integration-protocol.js";
import type { TaskProjection } from "../domain/task-board.js";
import { deriveTeamId, type TeamRoster } from "../domain/team.js";
import { CausalTraceService, type CausalTraceServiceOptions } from "./causal-trace-service.js";
import type { TaskBoardService } from "./task-board-service.js";

const MAX_SOURCES = 4096;
type TaskState = { status: string; reservationId?: string; runId?: string; artifactPath?: string };
/** A captured session publisher. Only scalar causal identities cross into the storage queue. */
export class SessionCausalTrace {
	private readonly service: CausalTraceService;
	private readonly teamId: string;
	private readonly tasks = new Map<string, TaskState>();
	private readonly members = new Map<string, { name: string; state: "idle" | "busy" | "released" }>();
	private readonly unwatch: Array<() => void> = [];
	private closed = false;
	private sourceLimitDrops = 0;
	private disposalTimedOut = false;
	markDisposalTimeout(): void {
		this.disposalTimedOut = true;
	}
	constructor(options: CausalTraceServiceOptions) {
		this.service = new CausalTraceService(options);
		this.teamId = deriveTeamId(options.sessionId);
		this.emit({ event: "session.opened" });
	}
	private emit(input: CausalTraceEventInput): void {
		if (!this.closed) void this.service.append({ ...input, teamId: this.teamId });
	}
	metadata(input: CausalTraceEventInput): void {
		this.emit(input);
	}
	run(record: AgentRun, event: "queued" | AgentLifecycleEventName): void {
		if (event === "restored") return; // Historical reconstruction is not another execution.
		this.emit({
			event: event === "queued" ? "run.queued" : event === "started" ? "run.started" : "run.settled",
			runId: record.id,
			...(record.teammateName && record.membershipId
				? { workerName: record.teammateName, membershipId: record.membershipId }
				: {}),
			...(event === "completed"
				? { reasonCode: "completed" }
				: event === "failed"
					? { reasonCode: "failed" }
					: event === "stopped"
						? { reasonCode: "stopped" }
						: {}),
		});
	}
	roster(roster: TeamRoster): void {
		if (this.closed) return;
		const present = new Set<string>();
		for (const member of roster.members) {
			if (!member.membershipId) continue;
			present.add(member.membershipId);
			const state = member.lifecycle ?? "released";
			const previous = this.members.get(member.membershipId);
			if (!previous && this.members.size >= MAX_SOURCES) {
				this.sourceLimitDrops = Math.min(Number.MAX_SAFE_INTEGER, this.sourceLimitDrops + 1);
				continue;
			}
			if (previous?.state !== state)
				this.emit({
					event: "membership.changed",
					workerName: member.name,
					membershipId: member.membershipId,
					membershipState: state,
				});
			this.members.set(member.membershipId, { name: member.name, state });
		}
		for (const [id, previous] of this.members)
			if (!present.has(id)) {
				this.emit({
					event: "membership.changed",
					workerName: previous.name,
					membershipId: id,
					membershipState: "shutdown",
					reasonCode: "shutdown",
				});
				this.members.delete(id);
			}
	}
	message(direction: "sent" | "received", id: string, actor?: { name: string; membershipId: string }): void {
		this.emit({
			event: direction === "sent" ? "message.sent" : "message.received",
			messageId: id,
			...(actor ? { workerName: actor.name, membershipId: actor.membershipId } : {}),
		});
	}
	attachBoard(board: TaskBoardService): void {
		if (this.closed || this.unwatch.length > 0) return;
		for (const task of board.list()) this.task(task, true);
		this.unwatch.push(
			board.subscribe((event) => {
				if (event.task) this.task(event.task);
				else this.tasks.delete(event.id);
			}),
		);
		this.unwatch.push(
			board.watch(() => {
				for (const task of board.list()) this.task(task);
			}),
		);
	}
	private task(task: TaskProjection, baseline = false): void {
		if (this.closed) return;
		const previous = this.tasks.get(task.id);
		if (!previous && this.tasks.size >= MAX_SOURCES) {
			this.sourceLimitDrops = Math.min(Number.MAX_SAFE_INTEGER, this.sourceLimitDrops + 1);
			return;
		}
		const attempt = task.attempts.at(-1);
		const actualRunId = attempt && attempt.runId !== attempt.reservationId ? attempt.runId : undefined;
		const attemptIdentity = attempt
			? {
					taskId: task.id,
					requirementRevision: attempt.requirementRevision,
					attempt: task.attempts.length,
					...(attempt.reservationId ? { reservationId: attempt.reservationId } : {}),
					...(actualRunId ? { runId: actualRunId } : {}),
					...(attempt.teammateName && attempt.membershipId
						? { workerName: attempt.teammateName, membershipId: attempt.membershipId }
						: {}),
				}
			: { taskId: task.id, requirementRevision: task.requirementRevision };
		let artifactPath: string | undefined;
		if (attempt && actualRunId && attempt.status !== "running" && attempt.resultFile) {
			const expected = `t/${this.teamId}/tasks/${task.id}/artifacts/${createHash("sha256").update(actualRunId).digest("hex")}/result.md`;
			try {
				if (validateCausalTraceArtifactPath(attempt.resultFile) === expected) artifactPath = expected;
			} catch {
				/* Private/legacy/opaque paths are not published. */
			}
		}
		if (!baseline) {
			if (previous?.status !== task.status)
				this.emit({
					event: "task.status_changed",
					taskId: task.id,
					requirementRevision: task.requirementRevision,
					taskStatus: task.status,
					...(attempt?.requirementRevision === task.requirementRevision ? attemptIdentity : {}),
					...(task.status === "completed"
						? { reasonCode: "accepted" }
						: task.status === "in_review"
							? { reasonCode: "review_requested" }
							: task.status === "cancelled"
								? { reasonCode: "cancelled" }
								: {}),
				});
			if (attempt?.reservationId && previous?.reservationId !== attempt.reservationId)
				this.emit({ event: "task.reserved", ...attemptIdentity });
			if (actualRunId && previous?.runId !== actualRunId && attempt?.reservationId)
				this.emit({ event: "task.attempt_bound", ...attemptIdentity });
			if (artifactPath && previous?.artifactPath !== artifactPath)
				this.emit({
					event: "artifact.created",
					...attemptIdentity,
					artifactId: createHash("sha256").update(artifactPath).digest("hex"),
					artifactPath,
				});
		}
		this.tasks.set(task.id, {
			status: task.status,
			...(attempt?.reservationId ? { reservationId: attempt.reservationId } : {}),
			...(actualRunId ? { runId: actualRunId } : {}),
			...(artifactPath ? { artifactPath } : {}),
		});
	}
	snapshot() {
		return {
			...this.service.snapshot(),
			sourceLimitDrops: this.sourceLimitDrops,
			disposalTimedOut: this.disposalTimedOut,
		};
	}
	flush() {
		return this.service.flush();
	}
	async dispose() {
		if (!this.closed) this.emit({ event: "session.closed" });
		this.closed = true;
		for (const close of this.unwatch.splice(0)) close();
		this.tasks.clear();
		this.members.clear();
		return this.service.dispose();
	}
}
