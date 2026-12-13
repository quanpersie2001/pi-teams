import type { TaskWorkUnitStatus } from "./task-board-service.js";

export interface TaskRecoveryConfirmationContext {
	hasUI: boolean;
	ui: { confirm(title: string, message: string): Promise<boolean> };
}

declare const taskRecoveryApprovalBrand: unique symbol;
export type TaskRecoveryApproval = { readonly [taskRecoveryApprovalBrand]: never };

interface ApprovalRecord {
	board: object;
	taskId: string;
	workUnitId: string;
	fingerprint: string;
}

const approvals = new WeakMap<object, ApprovalRecord>();

/**
 * Mint a one-use board capability only after the host's interactive confirmation resolves true.
 * This is an internal extension-module boundary, not an OS-level security boundary against other
 * code running in the same process.
 */
export async function requestTaskRecoveryApproval(
	board: object,
	status: TaskWorkUnitStatus,
	ctx: TaskRecoveryConfirmationContext,
): Promise<TaskRecoveryApproval | undefined> {
	if (!ctx.hasUI || !status.exhausted || status.hasUnresolvedAttempt) return undefined;
	const { taskId, workUnitId, approvalFingerprint: fingerprint } = status;
	const confirmed = await ctx.ui.confirm(
		"Allow one additional task reservation?",
		`Allow exactly one additional corrective reservation for work unit ${status.workUnitId}? Initial reservation: ${status.initialUsed}/${status.initialLimit}. Corrective reservations: ${status.correctiveUsed}/${status.correctiveLimit}. Prior attempts and budget history will not be reset.`,
	);
	if (!confirmed) return undefined;
	const receipt = Object.freeze({});
	approvals.set(receipt, {
		board,
		taskId,
		workUnitId,
		fingerprint,
	});
	return receipt as TaskRecoveryApproval;
}

/** Consume a minted capability exactly once, including when it is presented for another scope. */
export function consumeTaskRecoveryApproval(
	receipt: unknown,
	board: object,
	taskId: string,
	workUnitId: string,
	fingerprint: string,
): boolean {
	if (typeof receipt !== "object" || receipt === null) return false;
	const record = approvals.get(receipt);
	if (!record) return false;
	approvals.delete(receipt);
	return (
		record.board === board &&
		record.taskId === taskId &&
		record.workUnitId === workUnitId &&
		record.fingerprint === fingerprint
	);
}
