import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	TaskBoardService,
	TaskCorrectiveBudgetExhaustedError,
	type TaskWorkUnitStatus,
} from "../../extension-src/pi-teams/app/task-board-service.js";
import {
	requestTaskRecoveryApproval,
	type TaskRecoveryApproval,
	type TaskRecoveryConfirmationContext,
} from "../../extension-src/pi-teams/app/task-recovery-approval.js";

let tempRoot: string | undefined;
afterEach(() => {
	if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
	tempRoot = undefined;
});

function makeBoard(teamDir?: string): TaskBoardService {
	if (!tempRoot) tempRoot = mkdtempSync(join(tmpdir(), "task-recovery-approval-"));
	return new TaskBoardService({ teamDir: teamDir ?? join(tempRoot, "team"), self: "lead", now: () => 100 });
}

function reserve(board: TaskBoardService, taskId: string, index: number): string {
	const reservationId = `reservation-${index}`;
	board.reserveExecution(taskId, reservationId, "lead", true, undefined, undefined, "member-lead");
	return reservationId;
}

function exhaust(board: TaskBoardService, taskId: string, leaveRunning = false): void {
	while (board.workUnitStatus(taskId).remainingReservations > 0) {
		const status = board.workUnitStatus(taskId);
		const index = status.initialUsed + status.correctiveUsed + 1;
		const reservationId = reserve(board, taskId, index);
		if (!leaveRunning || status.remainingReservations > 1)
			board.settleAttempt(taskId, reservationId, { status: "completed", settledAt: 101 + index });
	}
}

function confirmationContext(confirmed = true, hasUI = true) {
	return {
		context: {
			hasUI,
			ui: { confirm: vi.fn(async () => confirmed) },
		} as TaskRecoveryConfirmationContext,
		confirm: vi.fn(),
	};
}

async function approve(board: TaskBoardService, status: TaskWorkUnitStatus): Promise<TaskRecoveryApproval> {
	const ctx = confirmationContext().context;
	const receipt = await requestTaskRecoveryApproval(board, status, ctx);
	if (!receipt) throw new Error("Expected a confirmed recovery approval");
	return receipt;
}

function legacyize(board: TaskBoardService, taskId: string, schemaVersion: 1 | 2 = 2): void {
	const file = join(board.taskDir, `${taskId}.json`);
	const value = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown> & {
		attempts?: Array<Record<string, unknown>>;
	};
	value.schemaVersion = schemaVersion;
	delete value.workUnitId;
	delete value.recoveryBudget;
	for (const attempt of value.attempts ?? []) {
		delete attempt.workUnitId;
		delete attempt.reservationKind;
	}
	writeFileSync(file, JSON.stringify(value));
}

describe("trusted original-work-unit recovery approval", () => {
	it("does not retarget the receipt when the supplied status object changes during confirmation", async () => {
		const board = makeBoard();
		const original = board.create({ title: "Original" });
		exhaust(board, original.id);
		const other = board.create({ title: "Other" });
		exhaust(board, other.id);
		const status = board.workUnitStatus(original.id);
		const gate = Promise.withResolvers<boolean>();
		const waiting = requestTaskRecoveryApproval(board, status, { hasUI: true, ui: { confirm: () => gate.promise } });
		Object.assign(status, board.workUnitStatus(other.id));
		gate.resolve(true);
		const receipt = await waiting;
		if (!receipt) throw new Error("Missing receipt");
		expect(() => board.grantRecovery(original.id, receipt)).not.toThrow();
		expect(board.workUnitStatus(other.id).remainingReservations).toBe(0);
	});

	it("reports the default three reservations and reads legacy usage without persisting migration", () => {
		const board = makeBoard();
		const task = board.create({ title: "Legacy original" });
		const first = reserve(board, task.id, 1);
		board.settleAttempt(task.id, first, { status: "completed", settledAt: 102 });
		legacyize(board, task.id);
		const file = join(board.taskDir, `${task.id}.json`);
		const before = readFileSync(file);

		const beforeExhaustion = board.workUnitStatus(task.id);
		expect(beforeExhaustion).toMatchObject({
			taskId: task.id,
			workUnitId: task.id,
			initialUsed: 1,
			initialLimit: 1,
			correctiveUsed: 0,
			correctiveLimit: 2,
			remainingReservations: 2,
			exhausted: false,
		});
		expect(readFileSync(file)).toEqual(before);

		const reopened = makeBoard(join(tempRoot as string, "team"));
		exhaust(reopened, task.id);
		const status = reopened.workUnitStatus(task.id);
		expect(status).toMatchObject({
			initialUsed: 1,
			correctiveUsed: 2,
			correctiveLimit: 2,
			remainingReservations: 0,
			exhausted: true,
			hasUnresolvedAttempt: false,
		});
		expect(reopened.workUnitStatus(task.id).approvalFingerprint).toBe(status.approvalFingerprint);
	});

	it("requires actual UI confirmation and rejects JSON/lookalike receipts", async () => {
		const board = makeBoard();
		const task = board.create({ title: "Exhausted original" });
		exhaust(board, task.id);
		const status = board.workUnitStatus(task.id);
		const noUi = confirmationContext(true, false);
		expect(await requestTaskRecoveryApproval(board, status, noUi.context)).toBeUndefined();
		expect(noUi.context.ui.confirm).not.toHaveBeenCalled();
		const declined = confirmationContext(false);
		expect(await requestTaskRecoveryApproval(board, status, declined.context)).toBeUndefined();
		expect(declined.context.ui.confirm).toHaveBeenCalledOnce();

		const lookalike = {
			board,
			taskId: task.id,
			workUnitId: task.id,
			fingerprint: status.approvalFingerprint,
		};
		expect(() => board.grantRecovery(task.id, lookalike as never)).toThrow(/approval is invalid/);
		expect(() => board.grantRecovery(task.id, JSON.parse(JSON.stringify(lookalike)) as never)).toThrow(
			/approval is invalid/,
		);
		expect(board.get(task.id)?.recoveryBudget?.grants).toEqual([]);
	});

	it.each([
		{ version: 1 as const, used: 4 },
		{ version: 2 as const, used: 4 },
		{ version: 1 as const, used: 7 },
		{ version: 2 as const, used: 7 },
		{ version: 2 as const, used: 7, migrated: true },
	])(
		"gives exactly one usable slot for legacy v$version with $used prior attempts per confirmation",
		async (profile) => {
			const { version, used } = profile;
			const board = makeBoard();
			const task = board.create({ title: "Legacy over-budget work" });
			exhaust(board, task.id);
			const file = join(board.taskDir, `${task.id}.json`);
			const raw = JSON.parse(readFileSync(file, "utf8")) as { attempts: Array<Record<string, unknown>> };
			const last = raw.attempts.at(-1);
			if (!last) throw new Error("Missing historical attempt");
			for (let index = 4; index <= used; index++)
				raw.attempts.push({ ...last, runId: `legacy-${index}`, reservationId: `legacy-${index}` });
			writeFileSync(file, JSON.stringify(raw));
			legacyize(board, task.id, version);
			if ("migrated" in profile) {
				const oldV3 = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
				oldV3.schemaVersion = 3;
				oldV3.workUnitId = task.id;
				oldV3.recoveryBudget = { version: 1, initialReserved: true, correctiveReserved: used - 1, grants: [] };
				writeFileSync(file, JSON.stringify(oldV3));
			}
			const history = board.get(task.id)?.attempts.map((attempt) => attempt.runId);
			expect(board.workUnitStatus(task.id).exhausted).toBe(true);
			const receipt = await approve(board, board.workUnitStatus(task.id));
			board.grantRecovery(task.id, receipt);
			expect(board.workUnitStatus(task.id).remainingReservations).toBe(1);
			const reopened = makeBoard(join(tempRoot as string, "team"));
			const next = reserve(reopened, task.id, used + 1);
			reopened.settleAttempt(task.id, next, { status: "completed", settledAt: 200 });
			expect(
				reopened
					.get(task.id)
					?.attempts.slice(0, used)
					.map((attempt) => attempt.runId),
			).toEqual(history);
			expect(() => reserve(reopened, task.id, used + 2)).toThrow(TaskCorrectiveBudgetExhaustedError);
			const another = await approve(reopened, reopened.workUnitStatus(task.id));
			reopened.grantRecovery(task.id, another);
			const final = reserve(reopened, task.id, used + 2);
			reopened.settleAttempt(task.id, final, { status: "completed", settledAt: 201 });
			expect(() => reserve(reopened, task.id, used + 3)).toThrow(TaskCorrectiveBudgetExhaustedError);
			expect(reopened.get(task.id)?.recoveryBudget?.grants).toHaveLength(2);
			expect(reopened.get(task.id)?.recoveryBudget?.reservationBaseline).toBe(used);
		},
	);
	it("accepts one exact receipt, appends one durable grant, and consumes it once", async () => {
		const board = makeBoard();
		const task = board.create({ title: "Approved original" });
		exhaust(board, task.id);
		const status = board.workUnitStatus(task.id);
		const receipt = await approve(board, status);

		const grant = board.grantRecovery(task.id, receipt);
		expect(grant).toMatchObject({
			grantedAt: 100,
			reason: expect.any(String),
			source: "direct-user-command",
		});
		expect(board.get(task.id)?.recoveryBudget?.grants).toEqual([grant]);
		expect(board.workUnitStatus(task.id)).toMatchObject({ correctiveLimit: 3, remainingReservations: 1 });
		expect(() => board.grantRecovery(task.id, receipt)).toThrow(/only after.*exhausted/);

		const fourth = reserve(board, task.id, 4);
		board.settleAttempt(task.id, fourth, { status: "completed", settledAt: 105 });
		const reopened = makeBoard(join(tempRoot as string, "team"));
		expect(() => reserve(reopened, task.id, 5)).toThrow(TaskCorrectiveBudgetExhaustedError);
		expect(() => reopened.grantRecovery(task.id, receipt)).toThrow(/approval is invalid/);
		expect(reopened.get(task.id)?.recoveryBudget?.grants).toEqual([grant]);
	});

	it("rejects receipts replayed across board instances or presented for another work unit", async () => {
		const board = makeBoard();
		const task = board.create({ title: "First exhausted unit" });
		const other = board.create({ title: "Second exhausted unit" });
		exhaust(board, task.id);
		exhaust(board, other.id);
		const receipt = await approve(board, board.workUnitStatus(task.id));
		const sameRootOtherInstance = makeBoard(join(tempRoot as string, "team"));
		expect(() => sameRootOtherInstance.grantRecovery(task.id, receipt)).toThrow(/approval is invalid/);
		const wrongUnitReceipt = await approve(board, board.workUnitStatus(task.id));
		expect(() => board.grantRecovery(other.id, wrongUnitReceipt)).toThrow(/approval is invalid/);
		expect(board.get(task.id)?.recoveryBudget?.grants).toEqual([]);
		expect(board.get(other.id)?.recoveryBudget?.grants).toEqual([]);
	});

	it.each(["ledger", "requirements"] as const)("rejects a receipt after its %s fingerprint changes", async (change) => {
		const board = makeBoard();
		const task = board.create({ title: "Stale approval target" });
		exhaust(board, task.id);
		const receipt = await approve(board, board.workUnitStatus(task.id));
		if (change === "ledger") {
			const file = join(board.taskDir, `${task.id}.json`);
			const value = JSON.parse(readFileSync(file, "utf8")) as {
				recoveryBudget: { correctiveReserved: number };
			};
			value.recoveryBudget.correctiveReserved++;
			writeFileSync(file, JSON.stringify(value));
		} else {
			board.update({ id: task.id, status: "pending", title: "Changed original scope" });
		}
		expect(() => board.grantRecovery(task.id, receipt)).toThrow(/approval is invalid/);
		expect(board.get(task.id)?.recoveryBudget?.grants).toEqual([]);
	});

	it("does not approve an exhausted unit while a linked attempt remains unresolved", async () => {
		const board = makeBoard();
		const task = board.create({ title: "Still-running original" });
		const initial = reserve(board, task.id, 1);
		board.settleAttempt(task.id, initial, { status: "completed", settledAt: 102 });
		const linked = board.create({ title: "Linked recovery", continuationOf: task.id });
		const second = reserve(board, linked.id, 2);
		board.settleAttempt(linked.id, second, { status: "completed", settledAt: 103 });
		reserve(board, linked.id, 3);
		const status = board.workUnitStatus(task.id);
		expect(status).toMatchObject({ exhausted: true, hasUnresolvedAttempt: true });
		expect(await requestTaskRecoveryApproval(board, status, confirmationContext().context)).toBeUndefined();
		expect(board.get(task.id)?.recoveryBudget?.grants).toEqual([]);
	});
});
