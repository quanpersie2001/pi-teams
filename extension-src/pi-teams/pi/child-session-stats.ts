import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { ChildState } from "../domain/child-protocol.js";

type NativeEntry = {
	type: string;
	usage?: unknown;
	message?: { role: string; content?: unknown; usage?: unknown; stopReason?: unknown };
};

type ChildSessionStats = Omit<NonNullable<NonNullable<ChildState["focus"]>["stats"]>, "cost"> & {
	cost?: number;
};

const METADATA_TYPES = new Set([
	"thinking_level_change",
	"model_change",
	"custom",
	"custom_message",
	"context_edit",
	"label",
	"session_info",
]);
const NON_BILLABLE_ROLES = new Set(["system", "custom", "bashExecution", "branchSummary", "compactionSummary"]);

type NativeSessionSummary = {
	stats: ChildSessionStats;
	billingEntries: number;
	tokensComplete: boolean;
};

/** Opaque identity for one native ledger; never includes the session path in its output. */
export function nativeSessionUsageSourceId(sessionId: unknown, sessionFile: unknown): string | undefined {
	if (
		typeof sessionId !== "string" ||
		sessionId.length > 256 ||
		!/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(sessionId) ||
		typeof sessionFile !== "string" ||
		sessionFile.length === 0 ||
		sessionFile.length > 4096 ||
		sessionFile.includes("\0") ||
		!isAbsolute(sessionFile)
	)
		return undefined;

	let file = resolve(sessionFile);
	const missing: string[] = [];
	for (;;) {
		try {
			file = join(realpathSync(file), ...missing);
			break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT" || missing.length >= 128) return undefined;
			const parent = dirname(file);
			if (parent === file) return undefined;
			missing.unshift(basename(file));
			file = parent;
		}
	}
	const identity = JSON.stringify([sessionId, file]);
	return `native:${createHash("sha256").update(identity, "utf8").digest("hex")}`;
}

function summarizeNativeSession(entries: readonly NativeEntry[] | undefined): NativeSessionSummary | undefined {
	if (!entries) return undefined;
	let userMessages = 0;
	let assistantMessages = 0;
	let toolCalls = 0;
	let toolResults = 0;
	let totalMessages = 0;
	const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
	let cost = 0;
	let validCost = true;
	let recordedCost = false;
	let billingEntries = 0;
	let tokensComplete = true;

	const addUsage = (value: unknown) => {
		billingEntries++;
		if (!value || typeof value !== "object" || Array.isArray(value)) {
			tokensComplete = false;
			validCost = false;
			return;
		}
		const usage = value as Record<string, unknown>;
		for (const key of ["input", "output", "cacheRead", "cacheWrite"] as const) {
			const amount = usage[key];
			if (!Number.isSafeInteger(amount) || (amount as number) < 0) {
				tokensComplete = false;
				continue;
			}
			const next = tokens[key] + (amount as number);
			if (!Number.isSafeInteger(next)) {
				tokensComplete = false;
				continue;
			}
			tokens[key] = next;
		}

		const recorded = (usage.cost as { total?: unknown } | undefined)?.total;
		if (typeof recorded === "number" && Number.isFinite(recorded) && recorded >= 0) {
			const next = cost + recorded;
			if (Number.isFinite(next)) {
				cost = next;
				recordedCost = true;
			} else validCost = false;
		} else validCost = false;
	};

	for (const entry of entries) {
		if (
			entry.type !== "message" &&
			entry.type !== "usage" &&
			entry.type !== "compaction" &&
			entry.type !== "branch_summary" &&
			!METADATA_TYPES.has(entry.type)
		) {
			tokensComplete = false;
			validCost = false;
		}
		if (entry.type === "usage" || entry.type === "compaction" || entry.type === "branch_summary") {
			addUsage(entry.usage);
		}
		if (entry.type !== "message") continue;
		if (!entry.message) {
			tokensComplete = false;
			validCost = false;
			continue;
		}
		totalMessages++;
		const message = entry.message;
		if (message.role === "user") userMessages++;
		else if (message.role === "toolResult") {
			toolResults++;
			// Tool results without usage are not necessarily provider-billed records.
			if (message.usage !== undefined) addUsage(message.usage);
		} else if (message.role === "assistant") {
			assistantMessages++;
			if (Array.isArray(message.content))
				toolCalls += message.content.filter((part) => part?.type === "toolCall").length;
			addUsage(message.usage);
			if (message.stopReason === "error" || message.stopReason === "aborted") {
				tokensComplete = false;
				validCost = false;
			}
		} else if (!NON_BILLABLE_ROLES.has(message.role)) {
			tokensComplete = false;
			validCost = false;
		}
	}

	tokens.total = tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;
	if (!Number.isSafeInteger(tokens.total)) tokensComplete = false;
	return {
		stats: {
			userMessages,
			assistantMessages,
			toolCalls,
			toolResults,
			totalMessages,
			tokens,
			...(recordedCost && validCost && Number.isFinite(cost) ? { cost } : {}),
		},
		billingEntries,
		tokensComplete,
	};
}

/** Mirrors native session-wide accounting, including off-branch and summary usage. Never prices tokens. */
export function childSessionStats(entries: readonly NativeEntry[] | undefined): ChildSessionStats | undefined {
	return summarizeNativeSession(entries)?.stats;
}

/** Preserve legacy stats; additive usage carries explicit source identity and accounting availability. */
export function childSessionMetadata(
	entries: readonly NativeEntry[] | undefined,
	sessionId?: unknown,
	sessionFile?: unknown,
): Pick<NonNullable<ChildState["focus"]>, "sessionUsage" | "stats"> | undefined {
	const summary = summarizeNativeSession(entries);
	if (!summary) return undefined;
	const { stats, billingEntries, tokensComplete } = summary;
	const sourceId = nativeSessionUsageSourceId(sessionId, sessionFile);
	return {
		sessionUsage: {
			scope: "session",
			...(sourceId !== undefined ? { sourceId } : {}),
			inputTokens: stats.tokens.input,
			outputTokens: stats.tokens.output,
			cacheReadTokens: stats.tokens.cacheRead,
			cacheWriteTokens: stats.tokens.cacheWrite,
			tokensComplete,
			...(tokensComplete && (billingEntries === 0 || stats.cost !== undefined) ? { cost: stats.cost ?? 0 } : {}),
		},
		...(stats.cost !== undefined ? { stats: { ...stats, cost: stats.cost } } : {}),
	};
}
