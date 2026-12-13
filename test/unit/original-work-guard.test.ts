import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	TaskBoardService,
	TaskCorrectiveBudgetExhaustedError,
	TaskRecoveryStateError,
} from "../../extension-src/pi-teams/app/task-board-service.js";
import { TaskExecutionService } from "../../extension-src/pi-teams/app/task-execution-service.js";
import { parseBoardTask } from "../../extension-src/pi-teams/domain/task-board.js";

const renameFault = vi.hoisted(() => ({ target: undefined as string | undefined }));
vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	return {
		...actual,
		renameSync: (...args: Parameters<typeof actual.renameSync>) => {
			if (renameFault.target === String(args[1])) {
				renameFault.target = undefined;
				throw Object.assign(new Error("injected child task write fault"), { code: "EIO" });
			}
			return actual.renameSync(...args);
		},
	};
});

let tempRoot: string | undefined;
afterEach(() => {
	renameFault.target = undefined;
	if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
	tempRoot = undefined;
});
type MutableTaskFile = Record<string, unknown> & { attempts?: Array<Record<string, unknown>> };
function board(self = "lead"): TaskBoardService {
	if (!tempRoot) tempRoot = mkdtempSync(join(tmpdir(), "original-work-guard-"));
	return new TaskBoardService({
		teamDir: join(tempRoot, "team"),
		self,
		...(self !== "lead" ? { selfMembershipId: `member-${self}` } : {}),
		now: () => 100,
	});
}
function settle(
	boardService: TaskBoardService,
	taskId: string,
	reservationId: string,
	status: "completed" | "failed" | "stopped" = "completed",
) {
	boardService.settleAttempt(taskId, reservationId, { status, settledAt: 101 });
}
function reserveExecution(service: TaskBoardService, taskId: string, reservationId: string, owner = "lead") {
	return service.reserveExecution(taskId, reservationId, owner, true, undefined, undefined, `member-${owner}`);
}
function taskFile(service: TaskBoardService, id: string): string {
	return join(service.taskDir, `${id}.json`);
}
function legacyize(service: TaskBoardService, id: string, schemaVersion: 1 | 2 = 2): void {
	const file = taskFile(service, id);
	const value = JSON.parse(readFileSync(file, "utf8")) as MutableTaskFile;
	value.schemaVersion = schemaVersion;
	delete value.workUnitId;
	delete value.recoveryBudget;
	for (const attempt of value.attempts ?? []) {
		delete attempt.workUnitId;
		delete attempt.reservationKind;
	}
	if (schemaVersion === 1) {
		delete value.ownerReservationId;
		delete value.requirementRevision;
		delete value.spec;
		delete value.context;
		delete value.attempts;
	}
	writeFileSync(file, JSON.stringify(value));
}

describe("durable tracked-task original-work-unit guard", () => {
	it.each(["reserveExecution", "reserveAttempt"] as const)(
		"allows initial plus two corrective reservations through %s",
		async (api) => {
			const lead = board();
			const task = lead.create({ title: "Bounded work" });
			if (api === "reserveAttempt") lead.update({ id: task.id, status: "in_progress" });
			for (let index = 1; index <= 3; index++) {
				const reservationId = `reservation-${index}`;
				const attempt =
					api === "reserveExecution"
						? reserveExecution(lead, task.id, reservationId).attempt
						: lead.reserveAttempt(task.id, reservationId);
				expect(attempt).toMatchObject({
					workUnitId: task.id,
					reservationKind: index === 1 ? "initial" : "corrective",
				});
				settle(lead, task.id, reservationId);
			}
			const reopened = board();
			const reserveFourth = () =>
				api === "reserveExecution"
					? reserveExecution(reopened, task.id, "reservation-4")
					: reopened.reserveAttempt(task.id, "reservation-4");
			expect(reserveFourth).toThrow(TaskCorrectiveBudgetExhaustedError);
			expect(reopened.get(task.id)?.recoveryBudget).toMatchObject({
				initialReserved: true,
				correctiveReserved: 2,
			});
			const spawn = vi.fn();
			const execution = new TaskExecutionService({
				board: reopened,
				manager: {
					currentSettings: { limits: { reservationRetries: 3 } },
					subscribe: () => () => {},
					teammateMembershipId: (name: string) => `member-${name}`,
					get: () => undefined,
					getHistoricalRun: () => undefined,
					spawn,
				} as never,
			});
			try {
				await expect(execution.execute(task.id, { actor: { name: "lead" }, type: "worker" })).rejects.toBeInstanceOf(
					TaskCorrectiveBudgetExhaustedError,
				);
				expect(spawn).not.toHaveBeenCalled();
			} finally {
				execution.dispose();
			}
		},
	);

	it("does not refund rollback or settlement and survives edits, reassignment, new run IDs, and board restart", () => {
		const lead = board();
		const task = lead.create({ title: "Original title" });
		const first = reserveExecution(lead, task.id, "reservation-first");
		lead.rollbackReservation(task.id, "reservation-first", "spawn failed", first.previous);
		const edited = lead.update({ id: task.id, title: "Revised title", spec: { expectedOutput: "revision" } });
		expect(edited.requirementRevision).toBe(2);

		const second = reserveExecution(lead, task.id, "different-run-id").attempt;
		expect(second.reservationKind).toBe("corrective");
		lead.settleAttempt(task.id, "different-run-id", {
			status: "stopped",
			settledAt: 102,
			workUnitId: "attacker-selected-unit",
			reservationKind: "initial",
		});
		expect(lead.get(task.id)?.attempts[1]).toMatchObject({
			workUnitId: task.id,
			reservationKind: "corrective",
			status: "stopped",
		});

		lead.update({ id: task.id, status: "pending" });
		const third = reserveExecution(lead, task.id, "third-runtime", "worker").attempt;
		expect(third.reservationKind).toBe("corrective");
		settle(lead, task.id, "third-runtime", "failed");

		const restarted = board();
		expect(() => reserveExecution(restarted, task.id, "fourth-runtime", "worker")).toThrow(
			TaskCorrectiveBudgetExhaustedError,
		);
		expect(restarted.get(task.id)?.recoveryBudget?.correctiveReserved).toBe(2);
	});

	it("shares explicit continuation lineage, fences concurrent linked attempts, and leaves dependency-only work independent", () => {
		const lead = board();
		const root = lead.create({ title: "Root" });
		if (!root.code) throw new Error("Expected generated task code");
		const linked = lead.create({ title: "Continuation", continuationOf: root.code });
		const linkedAgain = lead.create({ title: "Second continuation", continuationOf: linked.id });
		expect(linked.workUnitId).toBe(root.id);
		expect(linkedAgain.workUnitId).toBe(root.id);

		const firstBoard = board();
		const secondBoard = board();
		const rootReservation = reserveExecution(firstBoard, root.id, "root-running").attempt;
		expect(rootReservation.reservationKind).toBe("initial");
		expect(() => reserveExecution(secondBoard, linked.id, "linked-pending")).toThrow(TaskRecoveryStateError);
		settle(firstBoard, root.id, "root-running");
		firstBoard.update({ id: root.id, status: "completed" });
		const independent = lead.create({ title: "Dependency only", dependencies: [root.id] });
		expect(independent.workUnitId).toBe(independent.id);
		const linkedAttempt = reserveExecution(secondBoard, linked.id, "linked-after-root").attempt;
		expect(linkedAttempt.reservationKind).toBe("corrective");
		expect(() => reserveExecution(firstBoard, linkedAgain.id, "linked-concurrent")).toThrow(
			/unresolved running attempt/,
		);
		settle(secondBoard, linked.id, "linked-after-root");

		const independentAttempt = reserveExecution(firstBoard, independent.id, "independent-run").attempt;
		expect(independentAttempt).toMatchObject({ workUnitId: independent.id, reservationKind: "initial" });
		expect(firstBoard.get(root.id)?.recoveryBudget?.correctiveReserved).toBe(1);
	});

	it.each([0, 1, 3, 4])("migrates legacy schema v2 with %i durable attempts without resetting usage", (used) => {
		const lead = board();
		const task = lead.create({ title: `Legacy with ${used} attempts` });
		for (let index = 1; index <= Math.min(used, 3); index++) {
			const reservationId = `legacy-${index}`;
			reserveExecution(lead, task.id, reservationId);
			settle(lead, task.id, reservationId);
		}
		if (used === 4) {
			const file = taskFile(lead, task.id);
			const raw = JSON.parse(readFileSync(file, "utf8")) as MutableTaskFile;
			const attempts = raw.attempts;
			const duplicate = structuredClone(attempts?.[2]);
			if (!attempts || !duplicate) throw new Error("Expected the third legacy attempt");
			duplicate.runId = "legacy-fourth";
			duplicate.reservationId = "legacy-fourth";
			attempts.push(duplicate);
			writeFileSync(file, JSON.stringify(raw));
		}
		legacyize(lead, task.id);
		const reopened = board();
		if (used >= 3) {
			expect(() => reserveExecution(reopened, task.id, "after-legacy")).toThrow(TaskCorrectiveBudgetExhaustedError);
			expect(reopened.get(task.id)?.recoveryBudget).toMatchObject({
				initialReserved: true,
				correctiveReserved: used - 1,
			});
		} else {
			const attempt = reserveExecution(reopened, task.id, "after-legacy").attempt;
			expect(attempt.reservationKind).toBe(used === 0 ? "initial" : "corrective");
		}
	});

	it("preserves parsed audit grants as append-only budget state", () => {
		const lead = board();
		const task = lead.create({ title: "Granted budget" });
		const grant = {
			grantId: "audit-grant-1",
			grantedAt: 99,
			reason: "User-approved continuation",
			source: "direct-user-command",
		};
		const file = taskFile(lead, task.id);
		const raw = JSON.parse(readFileSync(file, "utf8")) as MutableTaskFile;
		const budget = raw.recoveryBudget as Record<string, unknown>;
		budget.grants = [grant];
		writeFileSync(file, JSON.stringify(raw));

		for (let index = 1; index <= 4; index++) {
			const reservationId = `granted-${index}`;
			reserveExecution(lead, task.id, reservationId);
			settle(lead, task.id, reservationId);
		}
		expect(lead.get(task.id)?.recoveryBudget?.grants).toEqual([grant]);
		expect(() => reserveExecution(lead, task.id, "grant-exhausted")).toThrow(TaskCorrectiveBudgetExhaustedError);
	});

	it("persists the root reservation before a linked child write and conservatively consumes on child failure", () => {
		const lead = board();
		const root = lead.create({ title: "Root" });
		const child = lead.create({ title: "Linked child", continuationOf: root.id });
		renameFault.target = taskFile(lead, child.id);
		expect(() => reserveExecution(lead, child.id, "child-write-fails")).toThrow(/injected child task write fault/);
		expect(lead.get(root.id)?.recoveryBudget).toMatchObject({ initialReserved: true, correctiveReserved: 0 });
		expect(lead.get(child.id)?.attempts).toHaveLength(0);

		const second = reserveExecution(lead, child.id, "child-second").attempt;
		expect(second.reservationKind).toBe("corrective");
		settle(lead, child.id, "child-second");
		const other = lead.create({ title: "Another continuation", continuationOf: root.id });
		const third = reserveExecution(lead, other.id, "child-third").attempt;
		expect(third.reservationKind).toBe("corrective");
		settle(lead, other.id, "child-third");
		expect(() => reserveExecution(lead, child.id, "child-fourth")).toThrow(TaskCorrectiveBudgetExhaustedError);
	});

	it("fails closed for missing or contradictory roots and rejects malformed v3 state", () => {
		const lead = board();
		const root = lead.create({ title: "Root" });
		const child = lead.create({ title: "Linked child", continuationOf: root.id });
		const missingRoot = taskFile(lead, root.id);
		rmSync(missingRoot);
		expect(() => reserveExecution(lead, child.id, "missing-root")).toThrow(TaskRecoveryStateError);

		const valid = {
			schemaVersion: 3,
			id: "valid-task",
			workUnitId: "valid-task",
			recoveryBudget: { version: 1, initialReserved: false, correctiveReserved: 0, grants: [] },
			title: "Valid",
			status: "pending",
			dependencies: [],
			requirementRevision: 1,
			spec: {},
			context: {},
			attempts: [],
			createdAt: 1,
			updatedAt: 1,
		};
		expect(parseBoardTask({ ...valid, workUnitId: undefined })).toBeUndefined();
		expect(
			parseBoardTask({ ...valid, recoveryBudget: { ...valid.recoveryBudget, correctiveReserved: -1 } }),
		).toBeUndefined();
		expect(
			parseBoardTask({
				schemaVersion: 1,
				id: "legacy-v1",
				title: "Legacy v1",
				status: "pending",
				dependencies: [],
				createdAt: 1,
				updatedAt: 1,
			})?.workUnitId,
		).toBe("legacy-v1");
		expect(parseBoardTask({ ...valid, workUnitId: "missing-root" })).toBeUndefined();

		const separate = board();
		const original = separate.create({ title: "Root" });
		const linked = separate.create({ title: "Linked", continuationOf: original.id });
		const rootFile = taskFile(separate, original.id);
		const rawRoot = JSON.parse(readFileSync(rootFile, "utf8")) as Record<string, unknown>;
		delete rawRoot.recoveryBudget;
		writeFileSync(rootFile, JSON.stringify(rawRoot));
		expect(() => reserveExecution(separate, linked.id, "malformed-root")).toThrow(/Malformed task file/);
	});
});
