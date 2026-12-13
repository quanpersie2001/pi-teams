import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPiSubagentsApp, type PiSubagentsApp } from "../../extension-src/pi-teams/app/index.js";
import {
	SessionResourceBudget,
	type SessionResourceBudgetCheckpoint,
} from "../../extension-src/pi-teams/app/session-resource-budget.js";
import { sanitizeSettings } from "../../extension-src/pi-teams/domain/config.js";
import {
	DEFAULT_RESOURCE_BUDGET_LIMITS,
	type ResourceBudgetLimits,
} from "../../extension-src/pi-teams/domain/resource-budget.js";
import { FakeBackend } from "../helpers/fake-backend.js";

const apps: PiSubagentsApp[] = [];
const roots: string[] = [];
afterEach(async () => {
	for (const app of apps.splice(0)) await app.sessionShutdown();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
	vi.useRealTimers();
});
function fixture(limits: Partial<ResourceBudgetLimits> = {}) {
	const backend = new FakeBackend();
	let saved: SessionResourceBudgetCheckpoint | undefined;
	const app = createPiSubagentsApp({
		sources: [],
		loader: async () => [],
		settings: sanitizeSettings({ backgroundByDefault: true, maxConcurrent: 1 }),
		backends: [backend],
		cwd: "/budget-test",
		configCwd: "/budget-test",
		getSessionId: () => "native-budget",
		createResourceBudget: (_id, _guard, onStop) =>
			new SessionResourceBudget({
				limits: { ...DEFAULT_RESOURCE_BUDGET_LIMITS, ...limits },
				store: {
					load: () => saved && structuredClone(saved),
					persist: (value) => {
						saved = structuredClone(value);
					},
				},
				getLeadUsage: async () => undefined,
				assertWritable: () => {},
				onStop,
			}),
	});
	apps.push(app);
	return { app, backend };
}

describe("manager/native budget composition", () => {
	it("persists admission across queueing, settlement and same-session reopen", async () => {
		const { app, backend } = fixture({ maxRuns: 2 });
		await app.sessionStart();
		const launched = backend.nextLaunch();
		const first = await app.manager.spawn({ type: "general-purpose", prompt: "first", run_in_background: true });
		await launched;
		const second = await app.manager.spawn({ type: "general-purpose", prompt: "queued", run_in_background: true });
		expect(app.manager.get(second.id)?.status).toBe("queued");
		await expect(
			app.manager.spawn({ type: "general-purpose", prompt: "third", run_in_background: true }),
		).rejects.toThrow(/max_runs/);
		const next = backend.nextLaunch();
		backend.complete(first.id, "first result");
		await next;
		backend.complete(second.id, "second result");
		await app.manager.whenSettled(second.id);
		await app.sessionShutdown();
		await app.sessionStart();
		expect(app.resourceBudget?.status().runCount).toBe(2);
		await expect(
			app.manager.spawn({ type: "general-purpose", prompt: "renamed recovery", run_in_background: true }),
		).rejects.toThrow(/max_runs/);
		expect(backend.launches).toHaveLength(2);
	});
	it("fails startup safely if a configured native cost cap has no lead accounting", async () => {
		const { app, backend } = fixture({ maxCost: 1 });
		await expect(app.sessionStart()).rejects.toThrow(/lead usage source/);
		await expect(app.manager.spawn({ type: "general-purpose", prompt: "must not spend" })).rejects.toThrow();
		expect(backend.launches).toHaveLength(0);
	});
	it("enforces aggregate wall expiry through the bounded owned-child path and retains partial output", async () => {
		vi.useFakeTimers();
		const { app, backend } = fixture({ maxWallSeconds: 1 });
		await app.sessionStart();
		const root = mkdtempSync(join(tmpdir(), "budget-partial-"));
		roots.push(root);
		const resultFile = join(root, "result.md");
		writeFileSync(resultFile, "recoverable partial output");
		backend.enforceTerminateStatus = { state: "stopped", resultFile };
		const launched = backend.nextLaunch();
		const run = await app.manager.spawn({ type: "general-purpose", prompt: "long work", run_in_background: true });
		await launched;
		await vi.advanceTimersByTimeAsync(3100);
		await app.manager.whenSettled(run.id);
		expect(backend.enforced).toHaveLength(1);
		expect(app.manager.get(run.id)?.status).toBe("stopped");
		expect(await app.manager.getResult(run.id)).toContain("recoverable partial output");
	});
});
