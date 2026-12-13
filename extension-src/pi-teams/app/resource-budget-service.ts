// Injectable, in-memory ledger for one session/team aggregate budget.
// Call reserveRun only after ordinary/model admission succeeds. This service
// never owns timers, provider calls, filesystem writes, or run settlement.

import {
	billableTokenCount,
	DEFAULT_RESOURCE_BUDGET_LIMITS,
	MAX_RESOURCE_BUDGET_RUNS,
	MAX_RESOURCE_BUDGET_SOURCES,
	RESOURCE_BUDGET_SNAPSHOT_VERSION,
	type ResourceBudgetBlockReason,
	type ResourceBudgetDecision,
	type ResourceBudgetLimits,
	type ResourceBudgetSnapshot,
	type ResourceUsageSnapshot,
	validateResourceBudgetId,
	validateResourceBudgetLimits,
	validateResourceBudgetSnapshot,
	validateResourceUsageSnapshot,
} from "../domain/resource-budget.js";

export interface ResourceBudgetServiceOptions {
	limits?: ResourceBudgetLimits;
	now?: () => number;
	/** Restore-only clock anchor; validated and normally supplied by restore(). */
	startedAt?: number;
}

export interface ResourceBudgetCoverage {
	/** Caller confirms every relevant token source has a fresh baseline/snapshot. */
	tokens: boolean;
	/** Caller confirms every relevant cost source is completely observable. */
	cost: boolean;
}

export type RunReservationResult =
	| { admitted: true; duplicate: boolean; decision: ResourceBudgetDecision }
	| { admitted: false; duplicate: false; decision: ResourceBudgetDecision };

export type UsageSnapshotResult = {
	applied: boolean;
	/** Billable-token delta accepted from this source; 0 for duplicate/rejected counters. */
	tokenDelta: number;
	/** Cost delta when completely observable; absent otherwise. */
	costDelta?: number;
	reason?: "counter_decreased";
	decision: ResourceBudgetDecision;
};

type SourceState = {
	last: ResourceUsageSnapshot;
	tokensComplete: boolean;
	costComplete: boolean;
};

export class ResourceBudgetService {
	private readonly limits: ResourceBudgetLimits;
	private readonly now: () => number;
	private readonly startedAt: number;
	private readonly runs = new Map<string, boolean>();
	private readonly sources = new Map<string, SourceState>();
	private coverage: ResourceBudgetCoverage = { tokens: false, cost: false };
	private tokenTotal = 0;
	private costTotal = 0;
	private tokenFault = false;
	private costFault = false;
	private sourceFault = false;

	constructor(options: ResourceBudgetServiceOptions = {}) {
		this.limits = validateResourceBudgetLimits(options.limits ?? DEFAULT_RESOURCE_BUDGET_LIMITS);
		this.now = options.now ?? (() => Date.now());
		this.startedAt = options.startedAt === undefined ? this.readNow() : finiteNumber(options.startedAt, "startedAt");
	}

	/** Restore a validated snapshot; the frozen limits and original wall clock remain authoritative. */
	static restore(value: unknown, options: Pick<ResourceBudgetServiceOptions, "now"> = {}): ResourceBudgetService {
		const snapshot = validateResourceBudgetSnapshot(value);
		const service = new ResourceBudgetService({
			limits: snapshot.limits,
			...(options.now !== undefined ? { now: options.now } : {}),
			startedAt: snapshot.startedAt,
		});
		service.coverage = { ...snapshot.coverage };
		service.tokenFault = snapshot.faults.tokens;
		service.costFault = snapshot.faults.cost;
		service.sourceFault = snapshot.faults.sources;
		service.tokenTotal = snapshot.totals.tokens;
		service.costTotal = snapshot.totals.cost ?? 0;
		for (const run of snapshot.runs) service.runs.set(run.id, run.active);
		for (const source of snapshot.sources)
			service.sources.set(source.id, {
				last: { ...source.last },
				tokensComplete: source.tokensComplete,
				costComplete: source.costComplete,
			});
		return service;
	}

	get currentLimits(): Readonly<ResourceBudgetLimits> {
		return { ...this.limits };
	}

	get sessionStartedAt(): number {
		return this.startedAt;
	}

	/** Declare whether all expected sources have explicit current baselines. */
	setUsageCoverageComplete(coverage: ResourceBudgetCoverage): void {
		if (typeof coverage.tokens !== "boolean" || typeof coverage.cost !== "boolean")
			throw new TypeError("usage coverage flags must be booleans");
		if (this.coverage.tokens && !coverage.tokens) this.tokenFault = true;
		if (this.coverage.cost && !coverage.cost) this.costFault = true;
		this.coverage = { ...coverage };
	}

	/**
	 * Establish or re-establish a native cumulative-counter baseline without
	 * charging it. Use the same canonical source ID when a retained/cold-resumed
	 * context is reopened; this excludes its pre-resume history from new spend.
	 */
	baselineUsageSource(sourceId: string, value: ResourceUsageSnapshot): void {
		const id = validateResourceBudgetId(sourceId, "usage source id");
		const snapshot = validateResourceUsageSnapshot(value);
		const prior = this.sources.get(id);
		if (!prior && this.sources.size >= MAX_RESOURCE_BUDGET_SOURCES) {
			this.sourceFault = true;
			this.coverage = { tokens: false, cost: false };
			throw new RangeError("resource budget usage-source history is full");
		}
		const tokensComplete = prior?.tokensComplete ?? true;
		const costComplete = (prior?.costComplete ?? true) && snapshot.cost !== undefined;
		if (snapshot.cost === undefined) this.costFault = true;
		this.sources.set(id, { last: { ...snapshot }, tokensComplete, costComplete });
	}

	/** Synchronous, idempotent reservation. Settled/queued run IDs remain counted for this session. */
	reserveRun(runId: string): RunReservationResult {
		const id = validateResourceBudgetId(runId, "run id");
		const existing = this.runs.get(id);
		if (existing !== undefined) return { admitted: true, duplicate: true, decision: this.decision() };

		const before = this.decision();
		if (!before.admissionAllowed) return { admitted: false, duplicate: false, decision: before };
		if (this.runs.size >= MAX_RESOURCE_BUDGET_RUNS) {
			return {
				admitted: false,
				duplicate: false,
				decision: this.buildDecision(["run_history_full"]),
			};
		}
		this.runs.set(id, true);
		return { admitted: true, duplicate: false, decision: this.decision() };
	}

	/** Mark settlement without refunding the admitted-run count or usage. */
	markRunSettled(runId: string): boolean {
		const id = validateResourceBudgetId(runId, "run id");
		if (this.runs.get(id) !== true) return false;
		this.runs.set(id, false);
		return true;
	}

	/**
	 * Add only positive deltas from a cumulative native source. Repeated
	 * snapshots add zero; a decreasing counter is ignored and makes accounting
	 * unavailable until this session ends (use baselineUsageSource for a known
	 * context rebase, not to paper over a counter reset).
	 */
	recordUsageSnapshot(sourceId: string, value: ResourceUsageSnapshot): UsageSnapshotResult {
		const id = validateResourceBudgetId(sourceId, "usage source id");
		const snapshot = validateResourceUsageSnapshot(value);
		const source = this.sources.get(id);
		if (!source) throw new Error(`Usage source "${id}" has no explicit baseline`);
		if (!this.coverage.tokens) {
			source.tokensComplete = false;
			this.tokenFault = true;
		}
		if (!this.coverage.cost) {
			source.costComplete = false;
			this.costFault = true;
		}

		const tokenFields = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"] as const;
		const tokenDecreased = tokenFields.some((field) => snapshot[field] < source.last[field]);
		const costDecreased =
			snapshot.cost !== undefined && source.last.cost !== undefined && snapshot.cost < source.last.cost;
		if (tokenDecreased || costDecreased) {
			source.tokensComplete = false;
			source.costComplete = false;
			this.tokenFault = true;
			this.costFault = true;
			this.coverage = { tokens: false, cost: false };
			return {
				applied: false,
				tokenDelta: 0,
				reason: "counter_decreased",
				decision: this.decision(),
			};
		}

		const tokenDelta = billableTokenCount({
			inputTokens: snapshot.inputTokens - source.last.inputTokens,
			outputTokens: snapshot.outputTokens - source.last.outputTokens,
			cacheWriteTokens: snapshot.cacheWriteTokens - source.last.cacheWriteTokens,
		});
		if (snapshot.cost === undefined) {
			source.costComplete = false;
			this.costFault = true;
			this.coverage.cost = false;
		}

		if (source.tokensComplete) this.addTokens(tokenDelta);
		let costDelta: number | undefined;
		if (snapshot.cost !== undefined && source.costComplete && source.last.cost !== undefined) {
			costDelta = snapshot.cost - source.last.cost;
			this.addCost(costDelta);
		}
		source.last = { ...snapshot };
		return {
			applied: true,
			tokenDelta: source.tokensComplete ? tokenDelta : 0,
			...(costDelta !== undefined && !this.costFault ? { costDelta } : {}),
			decision: this.decision(),
		};
	}

	/** Current inclusive thresholds and active runs that wiring may ask the manager to stop. */
	decision(): ResourceBudgetDecision {
		return this.buildDecision([]);
	}

	snapshot(): ResourceBudgetSnapshot {
		const costComplete = this.costComplete();
		return {
			version: RESOURCE_BUDGET_SNAPSHOT_VERSION,
			limits: { ...this.limits },
			startedAt: this.startedAt,
			coverage: { ...this.coverage },
			faults: { tokens: this.tokenFault, cost: this.costFault, sources: this.sourceFault },
			totals: { tokens: this.tokenTotal, ...(costComplete ? { cost: this.costTotal } : {}) },
			runs: [...this.runs].map(([id, active]) => ({ id, active })),
			sources: [...this.sources].map(([id, source]) => ({
				id,
				last: { ...source.last },
				tokensComplete: source.tokensComplete,
				costComplete: source.costComplete,
			})),
		};
	}

	private buildDecision(extra: ResourceBudgetBlockReason[]): ResourceBudgetDecision {
		const now = this.readNow();
		const elapsedSeconds = Math.max(0, (now - this.startedAt) / 1_000);
		const tokensComplete = this.tokensComplete();
		const costComplete = this.costComplete();
		const blockedBy = new Set<ResourceBudgetBlockReason>(extra);
		let requestStops = false;

		if (this.limits.maxTokens > 0) {
			if (!tokensComplete) {
				blockedBy.add("token_accounting_unavailable");
				requestStops = true;
			} else if (this.tokenTotal >= this.limits.maxTokens) {
				blockedBy.add("max_tokens");
				requestStops = true;
			}
		}
		if (this.limits.maxCost > 0) {
			if (!costComplete) {
				blockedBy.add("cost_accounting_unavailable");
				requestStops = true;
			} else if (this.costTotal >= this.limits.maxCost) {
				blockedBy.add("max_cost");
				requestStops = true;
			}
		}
		if (this.limits.maxWallSeconds > 0 && elapsedSeconds >= this.limits.maxWallSeconds) {
			blockedBy.add("max_wall_seconds");
			requestStops = true;
		}
		if (this.limits.maxRuns > 0 && this.runs.size >= this.limits.maxRuns) blockedBy.add("max_runs");
		if (this.sourceFault && (this.limits.maxTokens > 0 || this.limits.maxCost > 0)) {
			blockedBy.add("usage_source_capacity");
			requestStops = true;
		}

		const reasons = [...blockedBy];
		const decision: ResourceBudgetDecision = {
			admissionAllowed: reasons.length === 0,
			blockedBy: reasons,
			stopRunIds: requestStops ? [...this.runs].flatMap(([id, active]) => (active ? [id] : [])) : [],
			tokens: this.tokenTotal,
			tokensStatus: tokensComplete ? "complete" : "unknown",
			costStatus: costComplete ? "complete" : "unknown",
			elapsedSeconds,
			runCount: this.runs.size,
		};
		if (costComplete) decision.cost = this.costTotal;
		return decision;
	}

	private tokensComplete(): boolean {
		return (
			this.coverage.tokens &&
			!this.tokenFault &&
			!this.sourceFault &&
			[...this.sources.values()].every((source) => source.tokensComplete)
		);
	}

	private costComplete(): boolean {
		return (
			this.coverage.cost &&
			!this.costFault &&
			!this.sourceFault &&
			[...this.sources.values()].every((source) => source.costComplete)
		);
	}

	private addTokens(delta: number): void {
		if (!Number.isSafeInteger(delta) || delta < 0 || this.tokenTotal + delta > Number.MAX_SAFE_INTEGER) {
			this.tokenTotal = Number.MAX_SAFE_INTEGER;
			this.tokenFault = true;
			this.coverage.tokens = false;
			return;
		}
		this.tokenTotal += delta;
	}

	private addCost(delta: number): void {
		const total = this.costTotal + delta;
		if (!Number.isFinite(total) || total < 0) {
			this.costFault = true;
			this.coverage.cost = false;
			return;
		}
		this.costTotal = total;
	}

	private readNow(): number {
		const now = this.now();
		if (typeof now !== "number" || !Number.isFinite(now))
			throw new RangeError("resource budget clock must return a finite number");
		return now;
	}
}

function finiteNumber(value: unknown, label: string): number {
	if (typeof value !== "number" || !Number.isFinite(value)) throw new RangeError(`${label} must be finite`);
	return value;
}
