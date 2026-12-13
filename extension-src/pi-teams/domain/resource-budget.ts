// Pure contracts and validation for one session/team aggregate resource budget.
// Usage sources must be canonical native ledgers: never submit the same lead or
// worker usage again under a per-run alias.

export const RESOURCE_BUDGET_SNAPSHOT_VERSION = 1 as const;
export const MAX_RESOURCE_BUDGET_RUNS = 4_096;
export const MAX_RESOURCE_BUDGET_SOURCES = 4_096;
export const MAX_RESOURCE_BUDGET_ID_LENGTH = 256;

/** 0 disables a limit. Cost uses the native, consistently-reported unit. */
export interface ResourceBudgetLimits {
	maxTokens: number;
	maxCost: number;
	maxWallSeconds: number;
	maxRuns: number;
}

export const DEFAULT_RESOURCE_BUDGET_LIMITS: Readonly<ResourceBudgetLimits> = {
	maxTokens: 0,
	maxCost: 0,
	maxWallSeconds: 0,
	maxRuns: 0,
};

/** Cumulative native-source counters. `cost` absent means unknown, never zero. */
export interface ResourceUsageSnapshot {
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	cost?: number;
}

/** Budgeted tokens match current AgentRun semantics: input + output + cache-write. */
export function billableTokenCount(
	usage: Pick<ResourceUsageSnapshot, "inputTokens" | "outputTokens" | "cacheWriteTokens">,
): number {
	return usage.inputTokens + usage.outputTokens + usage.cacheWriteTokens;
}

export type ResourceBudgetBlockReason =
	| "max_tokens"
	| "max_cost"
	| "max_wall_seconds"
	| "max_runs"
	| "token_accounting_unavailable"
	| "cost_accounting_unavailable"
	| "run_history_full"
	| "usage_source_capacity";

export interface ResourceBudgetDecision {
	admissionAllowed: boolean;
	blockedBy: readonly ResourceBudgetBlockReason[];
	/** Active admitted runs for which the caller may request verified stop. */
	stopRunIds: readonly string[];
	tokens: number;
	cost?: number;
	tokensStatus: "complete" | "unknown";
	costStatus: "complete" | "unknown";
	elapsedSeconds: number;
	runCount: number;
}

export interface ResourceBudgetRunSnapshot {
	id: string;
	active: boolean;
}

export interface ResourceBudgetSourceSnapshot {
	id: string;
	last: ResourceUsageSnapshot;
	tokensComplete: boolean;
	costComplete: boolean;
}

/** Serializable local ledger checkpoint. IDs/counters are bounded by the constants above. */
export interface ResourceBudgetSnapshot {
	version: typeof RESOURCE_BUDGET_SNAPSHOT_VERSION;
	limits: ResourceBudgetLimits;
	startedAt: number;
	coverage: { tokens: boolean; cost: boolean };
	faults: { tokens: boolean; cost: boolean; sources: boolean };
	totals: { tokens: number; cost?: number };
	runs: ResourceBudgetRunSnapshot[];
	sources: ResourceBudgetSourceSnapshot[];
}

export function validateResourceBudgetLimits(value: unknown): ResourceBudgetLimits {
	if (!isRecord(value)) throw new TypeError("resource budget limits must be an object");
	const maxTokens = nonNegativeSafeInteger(value.maxTokens, "maxTokens");
	const maxRuns = nonNegativeSafeInteger(value.maxRuns, "maxRuns");
	const maxCost = nonNegativeFinite(value.maxCost, "maxCost");
	const maxWallSeconds = nonNegativeFinite(value.maxWallSeconds, "maxWallSeconds");
	return { maxTokens, maxCost, maxWallSeconds, maxRuns };
}

export function validateResourceUsageSnapshot(value: unknown): ResourceUsageSnapshot {
	if (!isRecord(value)) throw new TypeError("resource usage snapshot must be an object");
	const snapshot: ResourceUsageSnapshot = {
		inputTokens: nonNegativeSafeInteger(value.inputTokens, "inputTokens"),
		outputTokens: nonNegativeSafeInteger(value.outputTokens, "outputTokens"),
		cacheReadTokens: nonNegativeSafeInteger(value.cacheReadTokens, "cacheReadTokens"),
		cacheWriteTokens: nonNegativeSafeInteger(value.cacheWriteTokens, "cacheWriteTokens"),
	};
	if (value.cost !== undefined) snapshot.cost = nonNegativeFinite(value.cost, "cost");
	return snapshot;
}

export function validateResourceBudgetSnapshot(value: unknown): ResourceBudgetSnapshot {
	if (!isRecord(value) || value.version !== RESOURCE_BUDGET_SNAPSHOT_VERSION)
		throw new TypeError("unsupported resource budget snapshot");
	const limits = validateResourceBudgetLimits(value.limits);
	const startedAt = finiteNumber(value.startedAt, "startedAt");
	if (
		!isRecord(value.coverage) ||
		typeof value.coverage.tokens !== "boolean" ||
		typeof value.coverage.cost !== "boolean"
	)
		throw new TypeError("resource budget snapshot coverage is invalid");
	if (!isRecord(value.totals)) throw new TypeError("resource budget snapshot totals are invalid");
	const tokens = nonNegativeSafeInteger(value.totals.tokens, "totals.tokens");
	const cost = value.totals.cost === undefined ? undefined : nonNegativeFinite(value.totals.cost, "totals.cost");
	if (
		!isRecord(value.faults) ||
		typeof value.faults.tokens !== "boolean" ||
		typeof value.faults.cost !== "boolean" ||
		typeof value.faults.sources !== "boolean"
	)
		throw new TypeError("resource budget snapshot faults are invalid");
	if ((value.coverage.cost === false || value.faults.cost === true) && cost !== undefined)
		throw new TypeError("unknown cost must not be serialized as a total");
	if (!Array.isArray(value.runs) || value.runs.length > MAX_RESOURCE_BUDGET_RUNS)
		throw new RangeError("resource budget snapshot run history exceeds its bound");
	if (!Array.isArray(value.sources) || value.sources.length > MAX_RESOURCE_BUDGET_SOURCES)
		throw new RangeError("resource budget snapshot usage sources exceed their bound");

	const runIds = new Set<string>();
	const runs = value.runs.map((entry): ResourceBudgetRunSnapshot => {
		if (!isRecord(entry) || typeof entry.active !== "boolean")
			throw new TypeError("resource budget snapshot run entry is invalid");
		const id = validateId(entry.id, "run id");
		if (runIds.has(id)) throw new TypeError("resource budget snapshot contains duplicate run IDs");
		runIds.add(id);
		return { id, active: entry.active };
	});

	const sourceIds = new Set<string>();
	const sources = value.sources.map((entry): ResourceBudgetSourceSnapshot => {
		if (!isRecord(entry) || typeof entry.tokensComplete !== "boolean" || typeof entry.costComplete !== "boolean")
			throw new TypeError("resource budget snapshot source entry is invalid");
		const id = validateId(entry.id, "usage source id");
		if (sourceIds.has(id)) throw new TypeError("resource budget snapshot contains duplicate usage source IDs");
		sourceIds.add(id);
		const last = validateResourceUsageSnapshot(entry.last);
		if (entry.costComplete && last.cost === undefined)
			throw new TypeError("complete cost source must have an observed cost counter");
		return { id, last, tokensComplete: entry.tokensComplete, costComplete: entry.costComplete };
	});
	const costComplete =
		value.coverage.cost &&
		!value.faults.cost &&
		!value.faults.sources &&
		sources.every((source) => source.costComplete);
	if (cost !== undefined && !costComplete)
		throw new TypeError("resource budget snapshot exposes incomplete cost as a total");
	if (costComplete && cost === undefined)
		throw new TypeError("complete cost accounting must serialize an explicit total, including zero");

	const snapshot: ResourceBudgetSnapshot = {
		version: RESOURCE_BUDGET_SNAPSHOT_VERSION,
		limits,
		startedAt,
		coverage: { tokens: value.coverage.tokens, cost: value.coverage.cost },
		faults: { tokens: value.faults.tokens, cost: value.faults.cost, sources: value.faults.sources },
		totals: { tokens, ...(cost !== undefined ? { cost } : {}) },
		runs,
		sources,
	};
	return snapshot;
}

export function validateResourceBudgetId(value: unknown, label: string): string {
	return validateId(value, label);
}

function validateId(value: unknown, label: string): string {
	if (typeof value !== "string" || value.length === 0 || value.length > MAX_RESOURCE_BUDGET_ID_LENGTH)
		throw new TypeError(`${label} must be a non-empty string of at most ${MAX_RESOURCE_BUDGET_ID_LENGTH} characters`);
	return value;
}

function nonNegativeSafeInteger(value: unknown, label: string): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
		throw new RangeError(`${label} must be a non-negative safe integer`);
	return value;
}

function nonNegativeFinite(value: unknown, label: string): number {
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
		throw new RangeError(`${label} must be a finite non-negative number`);
	return value;
}

function finiteNumber(value: unknown, label: string): number {
	if (typeof value !== "number" || !Number.isFinite(value)) throw new RangeError(`${label} must be finite`);
	return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
