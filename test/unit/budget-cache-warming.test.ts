import { describe, expect, it } from "vitest";
import { SessionResourceBudget } from "../../extension-src/pi-teams/app/session-resource-budget.js";
import { DEFAULT_RESOURCE_BUDGET_LIMITS } from "../../extension-src/pi-teams/domain/resource-budget.js";
import { budgetCacheWarmingExtension } from "../../extension-src/pi-teams/pi/headless-child.js";
import { FakePiHost } from "../helpers/fake-pi-host.js";

describe("budget background billing policy", () => {
	it("overrides an SDK warm decision without writing SDK settings", async () => {
		const host = new FakePiHost();
		budgetCacheWarmingExtension(host.extensionApi);
		const handler = host.handlers.get("cache_warming_decision")?.[0];
		if (!handler) throw new Error("No SDK maintenance guard registered");
		expect(
			await handler(
				{ type: "cache_warming_decision", action: "warm", warmCost: 0.1, missCost: 1, continuationProbability: 1 },
				host.context,
			),
		).toEqual({ action: "stop" });
	});
	it.each([false, true])("changes warming policy only when a usage cap is active (%s)", (usageCap) => {
		const scope = new SessionResourceBudget({
			limits: { ...DEFAULT_RESOURCE_BUDGET_LIMITS, maxRuns: 10, maxTokens: usageCap ? 1000 : 0 },
			store: { load: () => undefined, persist: () => {} },
			assertWritable: () => {},
			getLeadUsage: async () => undefined,
			onStop: () => {},
		});
		try {
			expect(scope.workerPromptPolicy.disableCacheWarming).toBe(usageCap);
		} finally {
			scope.freezeAdmissions();
		}
	});
});
