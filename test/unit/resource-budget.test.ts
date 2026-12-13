import { describe, expect, it } from "vitest";
import { ResourceBudgetService } from "../../extension-src/pi-teams/app/resource-budget-service.js";
import {
	DEFAULT_RESOURCE_BUDGET_LIMITS,
	type ResourceBudgetLimits,
	type ResourceBudgetSnapshot,
	type ResourceUsageSnapshot,
} from "../../extension-src/pi-teams/domain/resource-budget.js";

function makeUsage(values: Partial<ResourceUsageSnapshot> = {}): ResourceUsageSnapshot {
	const usage: ResourceUsageSnapshot = {
		inputTokens: values.inputTokens ?? 0,
		outputTokens: values.outputTokens ?? 0,
		cacheReadTokens: values.cacheReadTokens ?? 0,
		cacheWriteTokens: values.cacheWriteTokens ?? 0,
	};
	if (values.cost !== undefined) usage.cost = values.cost;
	return usage;
}

function makeBudget(
	limits: Partial<ResourceBudgetLimits> = {},
	now: () => number = () => 1_000,
): ResourceBudgetService {
	return new ResourceBudgetService({ limits: { ...DEFAULT_RESOURCE_BUDGET_LIMITS, ...limits }, now });
}

function establishCoverage(budget: ResourceBudgetService, sourceId = "lead-session"): void {
	budget.baselineUsageSource(sourceId, makeUsage({ cost: 0 }));
	budget.setUsageCoverageComplete({ tokens: true, cost: true });
}

describe("ResourceBudgetService", () => {
	it("enforces inclusive token thresholds using input + output + cache-write only", () => {
		const budget = makeBudget({ maxTokens: 10, maxRuns: 5 });
		establishCoverage(budget);
		const admitted = budget.reserveRun("run-1");
		expect(admitted.admitted).toBe(true);

		const usage = budget.recordUsageSnapshot(
			"lead-session",
			makeUsage({ inputTokens: 5, outputTokens: 4, cacheReadTokens: 500, cacheWriteTokens: 1, cost: 0 }),
		);
		expect(usage.tokenDelta).toBe(10);
		expect(usage.decision).toMatchObject({
			admissionAllowed: false,
			blockedBy: ["max_tokens"],
			tokens: 10,
			stopRunIds: ["run-1"],
		});
		expect(budget.markRunSettled("run-1")).toBe(true);
		expect(budget.decision().stopRunIds).toEqual([]);
		expect(budget.decision().runCount).toBe(1);
	});

	it("treats zero limits as disabled", () => {
		let now = 0;
		const budget = makeBudget({}, () => now);
		now = 10_000_000;
		expect(budget.decision()).toMatchObject({ admissionAllowed: true, blockedBy: [], stopRunIds: [] });
		expect(budget.reserveRun("unlimited-run").admitted).toBe(true);
	});

	it("distinguishes an explicitly observed zero cost from unknown cost", () => {
		const budget = makeBudget({ maxCost: 1 });
		expect(budget.reserveRun("before-cost-baseline")).toMatchObject({
			admitted: false,
			decision: { blockedBy: ["cost_accounting_unavailable"], costStatus: "unknown" },
		});

		establishCoverage(budget);
		expect(budget.decision()).toMatchObject({ admissionAllowed: true, cost: 0, costStatus: "complete" });
		expect(budget.reserveRun("priced-run").admitted).toBe(true);
		const unknown = budget.recordUsageSnapshot("lead-session", makeUsage({ inputTokens: 1 }));
		expect(unknown.decision).toMatchObject({
			admissionAllowed: false,
			blockedBy: ["cost_accounting_unavailable"],
			costStatus: "unknown",
			stopRunIds: ["priced-run"],
		});
		expect(unknown.decision).not.toHaveProperty("cost");
		expect(budget.snapshot().totals).not.toHaveProperty("cost");
	});

	it("stops admitted runs when cumulative cost reaches its inclusive limit", () => {
		const budget = makeBudget({ maxCost: 1 });
		establishCoverage(budget);
		budget.reserveRun("cost-limited-run");
		const result = budget.recordUsageSnapshot("lead-session", makeUsage({ outputTokens: 1, cost: 1 }));
		expect(result.decision).toMatchObject({
			admissionAllowed: false,
			blockedBy: ["max_cost"],
			cost: 1,
			stopRunIds: ["cost-limited-run"],
		});
	});

	it("adds each cumulative source delta once and never double-counts repeated lead/worker snapshots", () => {
		const budget = makeBudget({ maxTokens: 100, maxCost: 100 });
		budget.baselineUsageSource("lead-session", makeUsage({ cost: 2 }));
		budget.baselineUsageSource("worker-context", makeUsage({ cost: 7 }));
		budget.setUsageCoverageComplete({ tokens: true, cost: true });

		const lead = makeUsage({ inputTokens: 4, outputTokens: 2, cacheReadTokens: 100, cacheWriteTokens: 1, cost: 2.5 });
		const worker = makeUsage({
			inputTokens: 3,
			outputTokens: 1,
			cacheReadTokens: 200,
			cacheWriteTokens: 2,
			cost: 7.25,
		});
		expect(budget.recordUsageSnapshot("lead-session", lead).tokenDelta).toBe(7);
		expect(budget.recordUsageSnapshot("lead-session", lead).tokenDelta).toBe(0);
		expect(budget.recordUsageSnapshot("worker-context", worker).tokenDelta).toBe(6);
		expect(budget.decision()).toMatchObject({
			tokens: 13,
			cost: 0.75,
			tokensStatus: "complete",
			costStatus: "complete",
		});
	});

	it("keeps cost unknown if coverage is lost after usage was observed", () => {
		const budget = makeBudget({ maxCost: 10 });
		establishCoverage(budget);
		budget.recordUsageSnapshot("lead-session", makeUsage({ cost: 1 }));
		budget.setUsageCoverageComplete({ tokens: true, cost: false });
		const restored = ResourceBudgetService.restore(budget.snapshot());
		restored.setUsageCoverageComplete({ tokens: true, cost: true });
		expect(restored.decision()).toMatchObject({
			admissionAllowed: false,
			blockedBy: ["cost_accounting_unavailable"],
			costStatus: "unknown",
		});
		expect(restored.decision()).not.toHaveProperty("cost");
	});

	it("ignores and marks decreasing cumulative counters unavailable", () => {
		const budget = makeBudget({ maxTokens: 100, maxCost: 100 });
		establishCoverage(budget);
		budget.recordUsageSnapshot("lead-session", makeUsage({ inputTokens: 10, outputTokens: 2, cost: 3 }));
		const reset = budget.recordUsageSnapshot("lead-session", makeUsage({ inputTokens: 9, outputTokens: 2, cost: 4 }));
		expect(reset).toMatchObject({ applied: false, reason: "counter_decreased", tokenDelta: 0 });
		expect(reset.decision).toMatchObject({
			admissionAllowed: false,
			blockedBy: ["token_accounting_unavailable", "cost_accounting_unavailable"],
			tokens: 12,
			costStatus: "unknown",
		});
	});

	it("counts admitted queued-then-stopped runs, dedupes stable IDs, and counts resume IDs separately", () => {
		const budget = makeBudget({ maxRuns: 2 });
		establishCoverage(budget);
		expect(budget.reserveRun("run-1")).toMatchObject({ admitted: true, duplicate: false });
		expect(budget.reserveRun("run-1")).toMatchObject({ admitted: true, duplicate: true });
		expect(budget.markRunSettled("run-1")).toBe(true);
		expect(budget.reserveRun("run-1-resume")).toMatchObject({ admitted: true, duplicate: false });
		expect(budget.markRunSettled("run-1-resume")).toBe(true);
		expect(budget.reserveRun("run-2")).toMatchObject({
			admitted: false,
			decision: { blockedBy: ["max_runs"], runCount: 2 },
		});
	});

	it("serializes synchronous concurrent reservations without exceeding maxRuns", () => {
		const budget = makeBudget({ maxRuns: 1 });
		establishCoverage(budget);
		const outcomes = [budget.reserveRun("first"), budget.reserveRun("second")];
		expect(outcomes.map((outcome) => outcome.admitted)).toEqual([true, false]);
		expect(budget.decision().runCount).toBe(1);
	});

	it("excludes retained/cold-resumed native history through explicit rebasing", () => {
		const budget = makeBudget({ maxTokens: 100, maxCost: 2 });
		budget.baselineUsageSource(
			"worker-context",
			makeUsage({ inputTokens: 1_000, outputTokens: 500, cacheReadTokens: 2_000, cacheWriteTokens: 100, cost: 40 }),
		);
		budget.setUsageCoverageComplete({ tokens: true, cost: true });
		budget.reserveRun("assignment-1");
		budget.recordUsageSnapshot(
			"worker-context",
			makeUsage({ inputTokens: 1_010, outputTokens: 505, cacheReadTokens: 2_100, cacheWriteTokens: 102, cost: 40.5 }),
		);
		expect(budget.decision()).toMatchObject({ tokens: 17, cost: 0.5, admissionAllowed: true });

		// A resumed process reports the same context's cumulative total; rebasing
		// at restore excludes it, then only post-resume increments are charged.
		budget.baselineUsageSource(
			"worker-context",
			makeUsage({ inputTokens: 1_010, outputTokens: 505, cacheReadTokens: 2_100, cacheWriteTokens: 102, cost: 40.5 }),
		);
		budget.reserveRun("assignment-1-resume");
		budget.recordUsageSnapshot(
			"worker-context",
			makeUsage({ inputTokens: 1_020, outputTokens: 510, cacheReadTokens: 2_200, cacheWriteTokens: 104, cost: 41 }),
		);
		expect(budget.decision()).toMatchObject({ tokens: 34, cost: 1, admissionAllowed: true });
	});

	it("restores frozen limits, active run IDs, cumulative counters, and the original wall clock", () => {
		let now = 1_000;
		const budget = makeBudget({ maxWallSeconds: 10, maxCost: 5 }, () => now);
		establishCoverage(budget);
		budget.reserveRun("active-run");
		budget.recordUsageSnapshot("lead-session", makeUsage({ inputTokens: 8, cost: 1.25 }));
		const checkpoint = budget.snapshot();
		now = 11_000;
		const restored = ResourceBudgetService.restore(checkpoint, { now: () => now });
		expect(restored.sessionStartedAt).toBe(1_000);
		expect(restored.currentLimits).toEqual(budget.currentLimits);
		expect(restored.decision()).toMatchObject({
			admissionAllowed: false,
			blockedBy: ["max_wall_seconds"],
			stopRunIds: ["active-run"],
			tokens: 8,
			cost: 1.25,
		});
		expect(restored.reserveRun("active-run")).toMatchObject({ admitted: true, duplicate: true });
	});

	it("validates invalid limits, usage counters, IDs, and restore snapshots", () => {
		expect(() => makeBudget({ maxTokens: -1 })).toThrow(/maxTokens/);
		expect(() => makeBudget({ maxCost: Number.NaN })).toThrow(/maxCost/);
		expect(() => makeBudget({ maxRuns: 1.5 })).toThrow(/maxRuns/);
		const budget = makeBudget();
		expect(() => budget.reserveRun("")).toThrow(/run id/);
		expect(() => budget.baselineUsageSource("source", makeUsage({ inputTokens: -1 }))).toThrow(/inputTokens/);
		expect(() => budget.baselineUsageSource("source", makeUsage({ cost: Number.NaN }))).toThrow(/cost/);
		const invalid = { ...budget.snapshot(), startedAt: Number.NaN } as ResourceBudgetSnapshot;
		expect(() => ResourceBudgetService.restore(invalid)).toThrow(/startedAt/);
	});
});
