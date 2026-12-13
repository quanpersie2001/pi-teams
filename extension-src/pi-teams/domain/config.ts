// Operational settings contract and pure sanitization.
//
// Operational settings are read from ~/.pi/agent/teams.json (global) and
// <project>/.pi/teams.json (project overrides), then sanitized before use.
// Task automation toggles are nested under `tasks` and default off.

import {
	DEFAULT_CAUSAL_TRACE_MAX_BYTES_PER_SESSION,
	DEFAULT_CAUSAL_TRACE_MAX_RECORDS_PER_SESSION,
} from "./causal-trace.js";
import { PROJECT_CLEANUP_DEFAULT_DEBUG_BYTES, PROJECT_CLEANUP_MAX_DEBUG_RETENTION_MS } from "./project-cleanup.js";
import { DEFAULT_RESOURCE_BUDGET_LIMITS, type ResourceBudgetLimits } from "./resource-budget.js";
import { MAX_BUDGET_SECONDS } from "./time-policy.js";

export type TasksAutomationSettings = {
	autoCascade: boolean;
	reminders: boolean;
	/** Rows the inline Tasks widget renders; 0 hides the widget. */
	inlineRows: InlineTaskRows;
};

/**
 * Inline Tasks widget height choices. A fixed ladder keeps the widget bounded:
 * it renders above the editor, so an arbitrary row count could crowd out the
 * transcript. `0` means off.
 */
export type InlineTaskRows = 0 | 2 | 4 | 6;
export const INLINE_TASK_ROW_CHOICES: readonly InlineTaskRows[] = [0, 2, 4, 6];
export const DEFAULT_INLINE_TASK_ROWS: InlineTaskRows = 2;
export type PeerSettings = { enabled: boolean; scope: "project" | "all"; policy: "hold" | "accept" | "refuse" };

export type ResourceLimitSettings = ResourceBudgetLimits & { reservationRetries: number };
export type CleanupSettings = { debugRetentionSeconds: number; maxDebugBytes: number };
export type TracingSettings = {
	enabled: boolean;
	maxBytes: number;
	maxRecords: number;
	retentionSeconds: number;
	maxProjectBytes: number;
};

export type SubagentsSettings = {
	tasks: TasksAutomationSettings;
	peers: PeerSettings;
	limits: ResourceLimitSettings;
	cleanup: CleanupSettings;
	tracing: TracingSettings;
	maxConcurrent: number;
	defaultMaxTurns: number;
	graceTurns: number;
	/** Default wall-clock budget in whole seconds; 0 = unlimited (opt-in). */
	defaultTimeout: number;
	/** Default idle budget in whole seconds; 0 = unlimited (opt-in). */
	defaultIdleTimeout: number;
	backgroundByDefault: boolean;
	worktreeIsolation: boolean;
	rememberAgents: boolean;
	strictAgentFiles: boolean;
	strictModelAdmission: boolean;
	fallbackSubagent: string;
	agentPanel: boolean;
	agentInlinePanel: boolean;
	/** Multiplexer mode: auto-detect (herdr → tmux → headless) or forced headless. */
	backend: BackendMode;
};

export const MIN_MAX_CONCURRENT = 1;
export const MAX_MAX_CONCURRENT = 1024;

export const DEFAULT_SUBAGENTS_SETTINGS: Readonly<SubagentsSettings> = {
	tasks: { autoCascade: false, reminders: false, inlineRows: DEFAULT_INLINE_TASK_ROWS },
	peers: { enabled: false, scope: "project", policy: "hold" },
	limits: { ...DEFAULT_RESOURCE_BUDGET_LIMITS, reservationRetries: 3 },
	cleanup: { debugRetentionSeconds: 0, maxDebugBytes: PROJECT_CLEANUP_DEFAULT_DEBUG_BYTES },
	tracing: {
		enabled: false,
		maxBytes: DEFAULT_CAUSAL_TRACE_MAX_BYTES_PER_SESSION,
		maxRecords: DEFAULT_CAUSAL_TRACE_MAX_RECORDS_PER_SESSION,
		retentionSeconds: 86_400,
		maxProjectBytes: 16 * 1024 * 1024,
	},
	maxConcurrent: 4,
	defaultMaxTurns: 30,
	graceTurns: 3,
	defaultTimeout: 0,
	defaultIdleTimeout: 0,
	backgroundByDefault: true,
	worktreeIsolation: false,
	rememberAgents: true,
	strictAgentFiles: false,
	strictModelAdmission: true,
	fallbackSubagent: "none",
	agentPanel: true,
	agentInlinePanel: true,
	backend: "auto",
};

/**
 * Optional process-launcher hint supplied by the host environment; not one of
 * the user-facing settings.
 */
export type BackendSelector = "auto" | "herdr" | "tmux" | "headless";

/**
 * User-facing multiplexer mode. `auto` detects herdr → tmux and falls back to
 * an independent headless process; `headless` never attaches a multiplexer.
 * Explicit herdr/tmux forcing stays env-only (`PI_TEAMS_BACKEND`).
 */
export type BackendMode = "auto" | "headless";

const BACKEND_MODES: ReadonlySet<string> = new Set(["auto", "headless"]);

function backendModeOr(value: unknown): BackendMode {
	return typeof value === "string" && BACKEND_MODES.has(value) ? (value as BackendMode) : "auto";
}

function toRecord(raw: unknown): Record<string, unknown> {
	return typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
}

function clampInt(value: unknown, fallback: number, min: number, max?: number): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
	let n = Math.floor(value);
	if (n < min) n = min;
	if (max !== undefined && n > max) n = max;
	return n;
}

function boolOr(value: unknown, fallback: boolean): boolean {
	return typeof value === "boolean" ? value : fallback;
}

function inlineRowsOr(value: unknown, fallback: InlineTaskRows): InlineTaskRows {
	if (typeof value === "string" && value.trim().toLowerCase() === "off") return 0;
	return typeof value === "number" && (INLINE_TASK_ROW_CHOICES as readonly number[]).includes(value)
		? (value as InlineTaskRows)
		: fallback;
}

/**
 * Sanitize one default budget setting. 0 = unlimited:
 * - non-number/non-finite → 0;
 * - negative → clamped to 0;
 * - positive fraction (e.g. 7.5s) is invalid and falls back to 0 rather than
 *   being silently truncated;
 * - whole seconds clamp to the timer range [0, MAX_BUDGET_SECONDS].
 */
function budgetOrZero(value: unknown): number {
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
	if (!Number.isInteger(value)) return 0;
	return Math.min(value, MAX_BUDGET_SECONDS);
}

/**
 * Normalize arbitrary parsed JSON into valid SubagentsSettings:
 * - unknown/missing/mistyped values fall back to defaults;
 * - maxConcurrent clamps to [1, 1024];
 * - defaultMaxTurns and graceTurns clamp to >= 0;
 * - defaultTimeout/defaultIdleTimeout: 0 = unlimited; negatives clamp to 0;
 *   positive fractions fall back to 0; whole seconds cap at MAX_BUDGET_SECONDS;
 * - fallbackSubagent must be a non-empty string, else "none";
 * - backend accepts only "auto" or "headless", else "auto";
 * - unknown keys are dropped (the result contains exactly the settings keys).
 */
export function sanitizeSettings(raw: unknown): SubagentsSettings {
	const source = toRecord(raw);
	const tasks = toRecord(source.tasks);
	const peers = toRecord(source.peers);
	const limits = toRecord(source.limits);
	const cleanup = toRecord(source.cleanup);
	const tracing = toRecord(source.tracing);
	return {
		limits: {
			maxTokens: clampInt(limits.maxTokens, 0, 0, Number.MAX_SAFE_INTEGER),
			maxCost:
				typeof limits.maxCost === "number" && Number.isFinite(limits.maxCost)
					? Math.max(0, Math.min(limits.maxCost, Number.MAX_SAFE_INTEGER))
					: 0,
			maxWallSeconds: budgetOrZero(limits.maxWallSeconds),
			maxRuns: clampInt(limits.maxRuns, 0, 0, Number.MAX_SAFE_INTEGER),
			reservationRetries: clampInt(limits.reservationRetries, 3, 0, 3),
		},
		cleanup: {
			debugRetentionSeconds: clampInt(
				cleanup.debugRetentionSeconds,
				0,
				0,
				PROJECT_CLEANUP_MAX_DEBUG_RETENTION_MS / 1_000,
			),
			maxDebugBytes: clampInt(cleanup.maxDebugBytes, PROJECT_CLEANUP_DEFAULT_DEBUG_BYTES, 0, 256 * 1024 * 1024),
		},
		tracing: {
			enabled: boolOr(tracing.enabled, false),
			maxBytes: clampInt(
				tracing.maxBytes,
				DEFAULT_CAUSAL_TRACE_MAX_BYTES_PER_SESSION,
				1,
				DEFAULT_CAUSAL_TRACE_MAX_BYTES_PER_SESSION,
			),
			maxRecords: clampInt(
				tracing.maxRecords,
				DEFAULT_CAUSAL_TRACE_MAX_RECORDS_PER_SESSION,
				1,
				DEFAULT_CAUSAL_TRACE_MAX_RECORDS_PER_SESSION,
			),
			retentionSeconds: clampInt(tracing.retentionSeconds, 86_400, 0, PROJECT_CLEANUP_MAX_DEBUG_RETENTION_MS / 1_000),
			maxProjectBytes: clampInt(tracing.maxProjectBytes, 16 * 1024 * 1024, 1, 16 * 1024 * 1024),
		},
		peers: {
			enabled: boolOr(peers.enabled, DEFAULT_SUBAGENTS_SETTINGS.peers.enabled),
			scope: peers.scope === "all" ? "all" : "project",
			policy: peers.policy === "accept" || peers.policy === "refuse" ? peers.policy : "hold",
		},
		tasks: {
			autoCascade: boolOr(tasks.autoCascade, DEFAULT_SUBAGENTS_SETTINGS.tasks.autoCascade),
			reminders: boolOr(tasks.reminders, DEFAULT_SUBAGENTS_SETTINGS.tasks.reminders),
			inlineRows: inlineRowsOr(tasks.inlineRows, DEFAULT_SUBAGENTS_SETTINGS.tasks.inlineRows),
		},
		maxConcurrent: clampInt(
			source.maxConcurrent,
			DEFAULT_SUBAGENTS_SETTINGS.maxConcurrent,
			MIN_MAX_CONCURRENT,
			MAX_MAX_CONCURRENT,
		),
		defaultMaxTurns: clampInt(source.defaultMaxTurns, DEFAULT_SUBAGENTS_SETTINGS.defaultMaxTurns, 0),
		graceTurns: clampInt(source.graceTurns, DEFAULT_SUBAGENTS_SETTINGS.graceTurns, 0),
		defaultTimeout: budgetOrZero(source.defaultTimeout),
		defaultIdleTimeout: budgetOrZero(source.defaultIdleTimeout),
		backgroundByDefault: boolOr(source.backgroundByDefault, DEFAULT_SUBAGENTS_SETTINGS.backgroundByDefault),
		worktreeIsolation: boolOr(source.worktreeIsolation, DEFAULT_SUBAGENTS_SETTINGS.worktreeIsolation),
		rememberAgents: boolOr(source.rememberAgents, DEFAULT_SUBAGENTS_SETTINGS.rememberAgents),
		strictAgentFiles: boolOr(source.strictAgentFiles, DEFAULT_SUBAGENTS_SETTINGS.strictAgentFiles),
		strictModelAdmission: boolOr(source.strictModelAdmission, DEFAULT_SUBAGENTS_SETTINGS.strictModelAdmission),
		fallbackSubagent:
			typeof source.fallbackSubagent === "string" && source.fallbackSubagent.trim().length > 0
				? source.fallbackSubagent
				: DEFAULT_SUBAGENTS_SETTINGS.fallbackSubagent,
		agentPanel: boolOr(source.agentPanel, DEFAULT_SUBAGENTS_SETTINGS.agentPanel),
		agentInlinePanel: boolOr(source.agentInlinePanel, DEFAULT_SUBAGENTS_SETTINGS.agentInlinePanel),
		backend: backendModeOr(source.backend),
	};
}
