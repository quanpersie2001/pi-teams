import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { TaskBoardService } from "../app/task-board-service.js";
import { requestTaskRecoveryApproval } from "../app/task-recovery-approval.js";

export function registerTaskRecoveryCommand(
	pi: ExtensionAPI,
	deps: { getBoard: () => TaskBoardService | undefined; openTasks: () => void },
): void {
	pi.registerCommand("tasks", {
		description: "Open the Tasks view or explicitly approve one additional recovery reservation",
		handler: async (args: string, ctx: ExtensionCommandContext) => {
			const words = args.trim().split(/\s+/).filter(Boolean);
			if (words.length === 0) {
				deps.openTasks();
				return;
			}
			if (words[0] !== "recovery-allow" || words.length !== 2) {
				ctx.ui.notify("Usage: /tasks [recovery-allow <task-id-or-code>]", "error");
				return;
			}
			if (!ctx.hasUI) {
				ctx.ui.notify("Recovery approval requires an interactive confirmation; no allowance was granted.", "error");
				return;
			}
			const board = deps.getBoard();
			if (!board) {
				ctx.ui.notify("No task board is available; no recovery allowance was granted.", "error");
				return;
			}
			try {
				const captured = board.workUnitStatus(words[1] as string);
				if (!captured.exhausted) {
					ctx.ui.notify("This original work unit is not exhausted; no allowance was granted.", "info");
					return;
				}
				if (captured.hasUnresolvedAttempt) {
					ctx.ui.notify("This work unit has an unresolved attempt; no allowance was granted.", "error");
					return;
				}
				const approval = await requestTaskRecoveryApproval(board, captured, ctx);
				if (!approval) {
					ctx.ui.notify("Recovery approval was declined; no allowance was granted.", "info");
					return;
				}
				if (deps.getBoard() !== board) {
					ctx.ui.notify("The task board changed during confirmation; no allowance was granted.", "error");
					return;
				}
				const current = board.workUnitStatus(captured.taskId);
				if (
					current.approvalFingerprint !== captured.approvalFingerprint ||
					current.workUnitId !== captured.workUnitId ||
					!current.exhausted ||
					current.hasUnresolvedAttempt
				) {
					ctx.ui.notify(
						"The task scope or recovery budget changed during confirmation; no allowance was granted.",
						"error",
					);
					return;
				}
				board.grantRecovery(captured.taskId, approval);
				ctx.ui.notify(
					`One additional reservation was approved for work unit ${captured.workUnitId}. Existing attempts and budget history were preserved.`,
					"info",
				);
			} catch (error) {
				ctx.ui.notify(
					`${error instanceof Error ? error.message : String(error)}; no recovery allowance was granted.`,
					"error",
				);
			}
		},
	});
}
