import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	TaskBoardService,
	TaskCorrectiveBudgetExhaustedError,
} from "../../extension-src/pi-teams/app/task-board-service.js";
import { registerTaskRecoveryCommand } from "../../extension-src/pi-teams/pi/task-recovery-command.js";

let tempRoot: string | undefined;
afterEach(() => {
	if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
	tempRoot = undefined;
});

function makeBoard(teamDir?: string): TaskBoardService {
	if (!tempRoot) tempRoot = mkdtempSync(join(tmpdir(), "task-recovery-command-"));
	return new TaskBoardService({ teamDir: teamDir ?? join(tempRoot, "team"), self: "lead", now: () => 100 });
}

function spend(board: TaskBoardService, taskId: string, leaveRunning = false): void {
	while (board.workUnitStatus(taskId).remainingReservations > 0) {
		const current = board.workUnitStatus(taskId);
		const index = current.initialUsed + current.correctiveUsed + 1;
		const reservationId = `reservation-${index}`;
		board.reserveExecution(taskId, reservationId, "lead", true, undefined, undefined, "member-lead");
		if (!leaveRunning || current.remainingReservations > 1)
			board.settleAttempt(taskId, reservationId, { status: "completed", settledAt: 101 + index });
	}
}

function register(getBoard: () => TaskBoardService | undefined, openTasks = vi.fn()) {
	let registeredName: string | undefined;
	let handler: ((args: string, ctx: ExtensionCommandContext) => Promise<void>) | undefined;
	const pi = {
		registerCommand: (name: string, options: { handler: typeof handler }) => {
			registeredName = name;
			handler = options.handler;
		},
	} as unknown as ExtensionAPI;
	registerTaskRecoveryCommand(pi, { getBoard, openTasks });
	return {
		registeredName: () => registeredName,
		openTasks,
		handler: (args: string, ctx: ExtensionCommandContext) => {
			if (!handler) throw new Error("tasks command was not registered");
			return handler(args, ctx);
		},
	};
}

function context(options: { hasUI?: boolean; confirm?: (title: string, message: string) => Promise<boolean> } = {}) {
	const notifications: Array<{ message: string; type?: string }> = [];
	const ctx = {
		hasUI: options.hasUI ?? true,
		ui: {
			notify: (message: string, type?: string) =>
				notifications.push({ message, ...(type !== undefined ? { type } : {}) }),
			confirm: options.confirm ?? (async () => true),
		},
	} as unknown as ExtensionCommandContext;
	return { ctx, notifications };
}

describe("/tasks recovery approval command", () => {
	it("registers /tasks and preserves the empty-argument UI action", async () => {
		const board = makeBoard();
		const command = register(() => board);
		const { ctx, notifications } = context({ hasUI: false });
		expect(command.registeredName()).toBe("tasks");
		await command.handler("   ", ctx);
		expect(command.openTasks).toHaveBeenCalledOnce();
		expect(notifications).toEqual([]);
	});

	it("denies no-UI, declined, malformed-lookalike and non-exhausted requests", async () => {
		const board = makeBoard();
		const task = board.create({ title: "Ordinary task" });
		const confirm = vi.fn(async () => true);
		const command = register(() => board);
		const headless = context({ hasUI: false, confirm });
		await command.handler(`recovery-allow ${task.id}`, headless.ctx);
		expect(confirm).not.toHaveBeenCalled();
		expect(board.get(task.id)?.recoveryBudget?.grants).toEqual([]);

		const malformed = context({ confirm });
		await command.handler(`recovery-allow ${task.id} {"source":"direct-user-command"}`, malformed.ctx);
		expect(confirm).not.toHaveBeenCalled();

		const ordinary = context({ confirm });
		await command.handler(`recovery-allow ${task.id}`, ordinary.ctx);
		expect(confirm).not.toHaveBeenCalled();
		expect(board.get(task.id)?.recoveryBudget?.grants).toEqual([]);

		spend(board, task.id);
		const declineConfirm = vi.fn(async () => false);
		const declined = context({ confirm: declineConfirm });
		await command.handler(`recovery-allow ${task.id}`, declined.ctx);
		expect(declineConfirm).toHaveBeenCalledOnce();
		expect(board.get(task.id)?.recoveryBudget?.grants).toEqual([]);
		expect(declined.notifications.at(-1)?.message).toMatch(/declined/);
	});

	it("confirms one extra reservation, then enforces exhaustion after board restart", async () => {
		const board = makeBoard();
		const task = board.create({ title: "Exhausted task" });
		spend(board, task.id);
		const command = register(() => board);
		const confirm = vi.fn(async () => true);
		const { ctx, notifications } = context({ confirm });

		await command.handler(`recovery-allow ${task.id}`, ctx);
		expect(confirm).toHaveBeenCalledOnce();
		expect(board.get(task.id)?.recoveryBudget?.grants).toHaveLength(1);
		expect(notifications.at(-1)?.message).toMatch(/Existing attempts and budget history were preserved/);

		const fourth = board.reserveExecution(task.id, "reservation-4", "lead", true, undefined, undefined, "member-lead");
		expect(fourth.attempt.reservationKind).toBe("corrective");
		board.settleAttempt(task.id, "reservation-4", { status: "completed", settledAt: 105 });
		const reopened = makeBoard(join(tempRoot as string, "team"));
		expect(() =>
			reopened.reserveExecution(task.id, "reservation-5", "lead", true, undefined, undefined, "member-lead"),
		).toThrow(TaskCorrectiveBudgetExhaustedError);
		expect(reopened.workUnitStatus(task.id)).toMatchObject({
			initialUsed: 1,
			correctiveUsed: 3,
			correctiveLimit: 3,
			remainingReservations: 0,
			exhausted: true,
		});
	});

	it("rejects board replacement and changed scope while confirmation is pending", async () => {
		const board = makeBoard();
		const task = board.create({ title: "Original scope" });
		spend(board, task.id);
		let currentBoard = board;
		const command = register(() => currentBoard);
		let enteredConfirm: (() => void) | undefined;
		let resolveConfirm: ((confirmed: boolean) => void) | undefined;
		const entered = new Promise<void>((resolve) => {
			enteredConfirm = resolve;
		});
		const confirmation = new Promise<boolean>((resolve) => {
			resolveConfirm = resolve;
		});
		const firstCtx = context({
			confirm: () => {
				enteredConfirm?.();
				return confirmation;
			},
		});
		const firstPending = command.handler(`recovery-allow ${task.id}`, firstCtx.ctx);
		await entered;
		currentBoard = makeBoard(join(tempRoot as string, "team"));
		resolveConfirm?.(true);
		await firstPending;
		expect(currentBoard.get(task.id)?.recoveryBudget?.grants).toEqual([]);
		expect(firstCtx.notifications.at(-1)?.message).toMatch(/board changed/);

		currentBoard = board;
		let enteredSecondConfirm: (() => void) | undefined;
		let resolveSecondConfirm: ((confirmed: boolean) => void) | undefined;
		const enteredSecond = new Promise<void>((resolve) => {
			enteredSecondConfirm = resolve;
		});
		const secondConfirmation = new Promise<boolean>((resolve) => {
			resolveSecondConfirm = resolve;
		});
		const secondCtx = context({
			confirm: () => {
				enteredSecondConfirm?.();
				return secondConfirmation;
			},
		});
		const secondPending = command.handler(`recovery-allow ${task.id}`, secondCtx.ctx);
		await enteredSecond;
		board.update({ id: task.id, status: "pending", title: "Changed scope during confirmation" });
		resolveSecondConfirm?.(true);
		await secondPending;
		expect(board.get(task.id)?.recoveryBudget?.grants).toEqual([]);
		expect(secondCtx.notifications.at(-1)?.message).toMatch(/scope or recovery budget changed/);
	});

	it("does not offer approval for an unresolved unit", async () => {
		const board = makeBoard();
		const task = board.create({ title: "Unresolved task" });
		spend(board, task.id, true);
		const confirm = vi.fn(async () => true);
		const command = register(() => board);
		const { ctx, notifications } = context({ confirm });
		await command.handler(`recovery-allow ${task.id}`, ctx);
		expect(confirm).not.toHaveBeenCalled();
		expect(board.get(task.id)?.recoveryBudget?.grants).toEqual([]);
		expect(notifications.at(-1)?.message).toMatch(/unresolved/);
	});
});
