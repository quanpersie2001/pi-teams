import { afterEach, describe, expect, it, vi } from "vitest";
import {
	SessionResourceBudget,
	type SessionResourceBudgetCheckpoint,
} from "../../extension-src/pi-teams/app/session-resource-budget.js";
import type { ChildSessionUsage } from "../../extension-src/pi-teams/domain/child-protocol.js";
import {
	DEFAULT_RESOURCE_BUDGET_LIMITS,
	type ResourceBudgetLimits,
} from "../../extension-src/pi-teams/domain/resource-budget.js";

const scopes: SessionResourceBudget[] = [];
afterEach(() => {
	for (const scope of scopes.splice(0)) scope.freezeAdmissions();
	vi.useRealTimers();
});
const usage = (key: string, input = 0, cost: number | undefined = 0): ChildSessionUsage => ({
	scope: "session",
	cacheWarmingDisabled: true,
	sourceId: `native:${key.repeat(64)}`,
	tokensComplete: true,
	inputTokens: input,
	outputTokens: 0,
	cacheReadTokens: 0,
	cacheWriteTokens: 0,
	...(cost !== undefined ? { cost } : {}),
});
function fixture(limits: Partial<ResourceBudgetLimits> = {}) {
	let saved: SessionResourceBudgetCheckpoint | undefined;
	let live = true;
	let lead = usage("a");
	let leadReader: (() => Promise<ChildSessionUsage>) | undefined;
	const persist = vi.fn((value: SessionResourceBudgetCheckpoint) => {
		saved = structuredClone(value);
	});
	const stops = vi.fn();
	const options = {
		limits: { ...DEFAULT_RESOURCE_BUDGET_LIMITS, ...limits },
		store: { load: () => saved && structuredClone(saved), persist },
		getLeadUsage: async () => (leadReader ? leadReader() : lead),
		assertWritable: () => {
			if (!live) throw new Error("Old lease");
		},
		onStop: stops,
	};
	const make = (replacement = options.limits) => {
		const scope = new SessionResourceBudget({ ...options, limits: replacement });
		scopes.push(scope);
		return scope;
	};
	return {
		make,
		persist,
		stops,
		options,
		setLead: (value: ChildSessionUsage) => {
			lead = value;
		},
		setReader: (reader: () => Promise<ChildSessionUsage>) => {
			leadReader = reader;
		},
		revoke: () => {
			live = false;
		},
		checkpoint: () => saved,
	};
}

describe("native session resource envelope", () => {
	it("admits the last reserved run, counts queued/concurrent reservations, and never refunds", async () => {
		const fx = fixture({ maxRuns: 2 });
		const scope = fx.make();
		const results = await Promise.allSettled([
			scope.reserveRun("one"),
			scope.reserveRun("two"),
			scope.reserveRun("three"),
		]);
		expect(results.map((result) => result.status)).toEqual(["fulfilled", "fulfilled", "rejected"]);
		await scope.workerPromptPolicy.admit({ childId: "child", runId: "two" });
		scope.markRunSettled("one");
		await expect(scope.reserveRun("four")).rejects.toThrow(/max_runs/);
		expect(scope.status().runCount).toBe(2);
	});
	it("reserves mailbox allocations synchronously under the same envelope", async () => {
		const scope = fixture({ maxRuns: 1 }).make();
		scope.reserveRunNow("mailbox");
		expect(() => scope.reserveRunNow("other")).toThrow(/max_runs/);
		await scope.workerPromptPolicy.admit({ childId: "child", runId: "mailbox" });
	});
	it("restores counts, original limits and wall anchor even if new settings disable caps", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(1000);
		const fx = fixture({ maxRuns: 1 });
		const first = fx.make();
		await first.reserveRun("first");
		first.markRunSettled("first");
		await first.flushAndClose();
		vi.setSystemTime(5000);
		const restored = fx.make({ ...DEFAULT_RESOURCE_BUDGET_LIMITS });
		expect(restored.enabled).toBe(true);
		expect(restored.status()).toMatchObject({ runCount: 1, elapsedSeconds: 4, limits: { maxRuns: 1 } });
		await expect(restored.reserveRun("new-helper-label")).rejects.toThrow(/max_runs/);
	});
	it("deduplicates native snapshots and excludes cold/retained prefixes", async () => {
		const fx = fixture({ maxTokens: 100, maxCost: 10, maxRuns: 5 });
		const scope = fx.make();
		await scope.observeLead();
		await scope.reserveRun("first");
		await scope.workerPromptPolicy.admit({ childId: "child-1", runId: "first", usage: usage("b", 1000, 500) });
		const next = { ...usage("b", 1010, 501), outputTokens: 2, cacheWriteTokens: 1, cacheReadTokens: 999 };
		await scope.workerPromptPolicy.observe?.({ childId: "child-1", runId: "first", usage: next });
		await scope.workerPromptPolicy.observe?.({ childId: "child-1", runId: "first", usage: next });
		expect(scope.status()).toMatchObject({ tokens: 13, cost: 1 });
		scope.markRunSettled("first");
		await scope.reserveRun("retained");
		await scope.workerPromptPolicy.admit({ childId: "child-1", runId: "retained", usage: next });
		await scope.workerPromptPolicy.producerClosed?.({
			childId: "child-1",
			runId: "retained",
			usage: next,
			finalUsageVerified: true,
		});
		await scope.reserveRun("cold");
		await scope.workerPromptPolicy.admit({ childId: "child-2", runId: "cold", usage: next });
		expect(scope.status()).toMatchObject({ tokens: 13, cost: 1 });
		// A late old producer cannot reopen or retarget the source.
		await scope.workerPromptPolicy.observe?.({ childId: "child-1", runId: "first", usage: usage("b", 9999, 9999) });
		expect(scope.status()).toMatchObject({ tokens: 13, cost: 1 });
	});
	it("refuses a legacy worker that cannot confirm background billing is disabled", async () => {
		const scope = fixture({ maxTokens: 100 }).make();
		await scope.observeLead();
		await scope.reserveRun("run");
		const legacy = usage("b");
		delete legacy.cacheWarmingDisabled;
		await expect(scope.workerPromptPolicy.admit({ childId: "legacy", runId: "run", usage: legacy })).rejects.toThrow(
			/background billing/,
		);
	});
	it("fences an admission already awaiting lead data when another producer becomes unavailable", async () => {
		const fx = fixture({ maxTokens: 100, maxCost: 10 });
		const scope = fx.make();
		await scope.observeLead();
		await scope.reserveRun("first");
		await scope.workerPromptPolicy.admit({ childId: "old", runId: "first", usage: usage("b") });
		scope.reserveRunNow("waiting");
		const entered = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<ChildSessionUsage>();
		fx.setReader(() => {
			entered.resolve();
			return gate.promise;
		});
		const admission = scope.workerPromptPolicy.admit({ childId: "new", runId: "waiting", usage: usage("c") });
		await entered.promise;
		const lost = scope.workerPromptPolicy.observe?.({ childId: "old", runId: "first" });
		gate.resolve(usage("a"));
		await expect(admission).rejects.toThrow(/accounting_unavailable/);
		await expect(lost).rejects.toThrow();
		expect(scope.status().costStatus).toBe("unknown");
	});
	it("does not baseline away spend when a live worker's native ledger identity changes", async () => {
		const scope = fixture({ maxTokens: 100, maxCost: 10 }).make();
		await scope.observeLead();
		await scope.reserveRun("first");
		await scope.workerPromptPolicy.admit({ childId: "same-child", runId: "first", usage: usage("b") });
		await expect(
			scope.workerPromptPolicy.observe?.({ childId: "same-child", runId: "first", usage: usage("c", 20, 2) }),
		).rejects.toThrow(/identity changed/);
		expect(scope.status().tokensStatus).toBe("unknown");
	});
	it("fails closed on unknown native worker cost, never substitutes zero", async () => {
		const fx = fixture({ maxCost: 5 });
		const scope = fx.make();
		await scope.observeLead();
		await scope.reserveRun("run");
		const unknown = usage("b");
		delete unknown.cost;
		await expect(scope.workerPromptPolicy.admit({ childId: "worker", runId: "run", usage: unknown })).rejects.toThrow(
			/cost accounting/,
		);
		expect(scope.status().cost).toBeUndefined();
		expect(fx.stops).toHaveBeenCalledWith(["run"]);
		await expect(scope.reserveRun("next")).rejects.toThrow(/fail-closed/);
	});
	it("requests owned stops at an inclusive usage limit and on uncertain producer loss", async () => {
		const fx = fixture({ maxTokens: 10 });
		const scope = fx.make();
		await scope.observeLead();
		await scope.reserveRun("run");
		await scope.workerPromptPolicy.admit({ childId: "worker", runId: "run", usage: usage("b") });
		await scope.workerPromptPolicy.observe?.({ childId: "worker", runId: "run", usage: usage("b", 10) });
		expect(fx.stops).toHaveBeenCalledWith(["run"]);
		expect(scope.status().blockedBy).toContain("max_tokens");
		await scope.workerPromptPolicy.producerClosed?.({
			childId: "worker",
			runId: "run",
			usage: usage("b", 10),
			finalUsageVerified: false,
		});
		expect(scope.status().tokensStatus).toBe("unknown");
	});
	it("uses the persisted wall deadline and freezes the timer before teardown", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(1000);
		const fx = fixture({ maxWallSeconds: 1 });
		const scope = fx.make();
		await scope.reserveRun("run");
		await vi.advanceTimersByTimeAsync(1001);
		expect(fx.stops).toHaveBeenCalledWith(["run"]);
		expect(scope.status().blockedBy).toContain("max_wall_seconds");
		scope.freezeAdmissions();
		const calls = fx.stops.mock.calls.length;
		await vi.advanceTimersByTimeAsync(5000);
		expect(fx.stops).toHaveBeenCalledTimes(calls);
	});
	it("never writes or stops a replacement scope after authority is revoked", async () => {
		const fx = fixture({ maxRuns: 2 });
		const scope = fx.make();
		const writes = fx.persist.mock.calls.length;
		fx.revoke();
		await expect(scope.reserveRun("stale")).rejects.toThrow(/Old lease/);
		expect(fx.persist).toHaveBeenCalledTimes(writes);
		expect(fx.stops).not.toHaveBeenCalled();
	});
	it("keeps data on persistence failure and permits an explicit teardown retry", async () => {
		const fx = fixture({ maxRuns: 2 });
		const scope = fx.make();
		fx.persist.mockImplementationOnce(() => {
			throw new Error("disk unavailable");
		});
		await expect(scope.reserveRun("blocked")).rejects.toThrow(/disk unavailable/);
		await expect(scope.reserveRun("retry-as-helper")).rejects.toThrow(/fail-closed/);
		await scope.flushAndClose();
		expect(fx.checkpoint()?.snapshot.runs).toEqual([{ id: "blocked", active: false }]);
	});
});
