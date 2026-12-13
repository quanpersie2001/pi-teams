import { describe, expect, it } from "vitest";
import {
	DEFAULT_SUBAGENTS_SETTINGS,
	MAX_MAX_CONCURRENT,
	MIN_MAX_CONCURRENT,
	sanitizeSettings,
} from "../../extension-src/pi-teams/domain/config.js";

describe("sanitizeSettings", () => {
	it("defaults agentInlinePanel on and rejects non-boolean values to that default", () => {
		expect(DEFAULT_SUBAGENTS_SETTINGS.agentInlinePanel).toBe(true);
		expect(sanitizeSettings({}).agentInlinePanel).toBe(true);
		expect(sanitizeSettings({ agentInlinePanel: false }).agentInlinePanel).toBe(false);
		for (const value of ["false", 0, null]) {
			expect(sanitizeSettings({ agentInlinePanel: value }).agentInlinePanel).toBe(true);
		}
	});

	it("keeps valid values as-is", () => {
		expect(
			sanitizeSettings({
				maxConcurrent: 8,
				defaultMaxTurns: 50,
				graceTurns: 0,
				defaultTimeout: 600,
				defaultIdleTimeout: 45,
				backgroundByDefault: false,
				worktreeIsolation: false,
				rememberAgents: false,
				strictAgentFiles: true,
				strictModelAdmission: false,
				fallbackSubagent: "general-purpose",
				agentPanel: false,
				agentInlinePanel: false,
				backend: "headless",
			}),
		).toEqual({
			peers: { enabled: false, policy: "hold", scope: "project" },
			tasks: { autoCascade: false, reminders: false, inlineRows: 2 },
			limits: DEFAULT_SUBAGENTS_SETTINGS.limits,
			cleanup: DEFAULT_SUBAGENTS_SETTINGS.cleanup,
			tracing: DEFAULT_SUBAGENTS_SETTINGS.tracing,
			maxConcurrent: 8,
			defaultMaxTurns: 50,
			graceTurns: 0,
			defaultTimeout: 600,
			defaultIdleTimeout: 45,
			backgroundByDefault: false,
			worktreeIsolation: false,
			rememberAgents: false,
			strictAgentFiles: true,
			strictModelAdmission: false,
			fallbackSubagent: "general-purpose",
			agentPanel: false,
			agentInlinePanel: false,
			backend: "headless",
		});
	});

	it("defaults strictModelAdmission to true and coerces non-booleans to the default", () => {
		expect(sanitizeSettings({}).strictModelAdmission).toBe(true);
		expect(sanitizeSettings({ strictModelAdmission: false }).strictModelAdmission).toBe(false);
		expect(sanitizeSettings({ strictModelAdmission: true }).strictModelAdmission).toBe(true);
		expect(sanitizeSettings({ strictModelAdmission: "false" }).strictModelAdmission).toBe(true);
		expect(sanitizeSettings({ strictModelAdmission: 0 }).strictModelAdmission).toBe(true);
		expect(sanitizeSettings({ strictModelAdmission: null }).strictModelAdmission).toBe(true);
	});

	it("accepts only auto|headless for backend; anything else falls back to auto", () => {
		expect(sanitizeSettings({ backend: "auto" }).backend).toBe("auto");
		expect(sanitizeSettings({ backend: "headless" }).backend).toBe("headless");
		expect(sanitizeSettings({}).backend).toBe("auto");
		// herdr/tmux forcing is env-only (PI_TEAMS_BACKEND); settings reject it.
		expect(sanitizeSettings({ backend: "herdr" }).backend).toBe("auto");
		expect(sanitizeSettings({ backend: "tmux" }).backend).toBe("auto");
		expect(sanitizeSettings({ backend: " TMUX " }).backend).toBe("auto");
		expect(sanitizeSettings({ backend: 1 }).backend).toBe("auto");
	});

	it("accepts only the inline Tasks widget row ladder (off/2/4/6), defaulting to 2", () => {
		expect(DEFAULT_SUBAGENTS_SETTINGS.tasks.inlineRows).toBe(2);
		expect(sanitizeSettings({}).tasks.inlineRows).toBe(2);
		for (const rows of [0, 2, 4, 6])
			expect(sanitizeSettings({ tasks: { inlineRows: rows } }).tasks.inlineRows).toBe(rows);
		// `off` is the readable spelling of 0.
		expect(sanitizeSettings({ tasks: { inlineRows: "off" } }).tasks.inlineRows).toBe(0);
		expect(sanitizeSettings({ tasks: { inlineRows: " OFF " } }).tasks.inlineRows).toBe(0);
		// Anything off the ladder falls back rather than shifting the widget height.
		for (const value of [1, 3, 8, 100, -2, 2.5, "4", null, true]) {
			expect(sanitizeSettings({ tasks: { inlineRows: value } }).tasks.inlineRows).toBe(2);
		}
	});

	it("clamps maxConcurrent into [1, 1024]", () => {
		expect(sanitizeSettings({ maxConcurrent: 0 }).maxConcurrent).toBe(MIN_MAX_CONCURRENT);
		expect(sanitizeSettings({ maxConcurrent: -5 }).maxConcurrent).toBe(MIN_MAX_CONCURRENT);
		expect(sanitizeSettings({ maxConcurrent: 1.9 }).maxConcurrent).toBe(1);
		expect(sanitizeSettings({ maxConcurrent: 5000 }).maxConcurrent).toBe(MAX_MAX_CONCURRENT);
		expect(sanitizeSettings({ maxConcurrent: Number.NaN }).maxConcurrent).toBe(
			DEFAULT_SUBAGENTS_SETTINGS.maxConcurrent,
		);
		expect(sanitizeSettings({ maxConcurrent: "12" }).maxConcurrent).toBe(DEFAULT_SUBAGENTS_SETTINGS.maxConcurrent);
	});

	it("clamps turn limits to >= 0", () => {
		expect(sanitizeSettings({ defaultMaxTurns: -10 }).defaultMaxTurns).toBe(0);
		expect(sanitizeSettings({ defaultMaxTurns: 7.7 }).defaultMaxTurns).toBe(7);
		expect(sanitizeSettings({ graceTurns: -1 }).graceTurns).toBe(0);
		expect(sanitizeSettings({ graceTurns: 99 }).graceTurns).toBe(99);
	});

	it("sanitizes default time budgets: 0 = unlimited, fractions invalid, cap enforced", () => {
		// Absent/mistyped → 0 (unlimited; budgets are opt-in).
		expect(sanitizeSettings({}).defaultTimeout).toBe(0);
		expect(sanitizeSettings({ defaultIdleTimeout: "90" }).defaultIdleTimeout).toBe(0);
		expect(sanitizeSettings({ defaultTimeout: Number.NaN }).defaultTimeout).toBe(0);
		// Negatives clamp to 0.
		expect(sanitizeSettings({ defaultTimeout: -30 }).defaultTimeout).toBe(0);
		expect(sanitizeSettings({ defaultIdleTimeout: -1 }).defaultIdleTimeout).toBe(0);
		// Positive fractions are invalid → fallback 0, not silently truncated.
		expect(sanitizeSettings({ defaultTimeout: 7.5 }).defaultTimeout).toBe(0);
		expect(sanitizeSettings({ defaultIdleTimeout: 0.5 }).defaultIdleTimeout).toBe(0);
		// Whole seconds are kept and capped at the timer range.
		const kept = sanitizeSettings({ defaultTimeout: 600, defaultIdleTimeout: 45 });
		expect(kept.defaultTimeout).toBe(600);
		expect(kept.defaultIdleTimeout).toBe(45);
		expect(sanitizeSettings({ defaultTimeout: 10_000_000 }).defaultTimeout).toBe(Math.floor(2147483647 / 1000));
	});

	it("defaults aggregate budgets off, private retention ephemeral and tracing opt-in", () => {
		const settings = sanitizeSettings({});
		expect(settings.limits).toEqual({ maxTokens: 0, maxCost: 0, maxWallSeconds: 0, maxRuns: 0, reservationRetries: 3 });
		expect(settings.cleanup).toEqual({ debugRetentionSeconds: 0, maxDebugBytes: 32 * 1024 * 1024 });
		expect(settings.tracing).toEqual({
			enabled: false,
			maxBytes: 1024 * 1024,
			maxRecords: 4096,
			retentionSeconds: 86_400,
			maxProjectBytes: 16 * 1024 * 1024,
		});
	});

	it("bounds nested resource, retention and tracing settings without estimating costs", () => {
		const settings = sanitizeSettings({
			limits: { maxTokens: 123, maxCost: 0.25, maxWallSeconds: 7.5, maxRuns: -1, reservationRetries: 99 },
			cleanup: { debugRetentionSeconds: 1e9, maxDebugBytes: -5 },
			tracing: { enabled: true, maxBytes: 1e9, maxRecords: 1e9, retentionSeconds: -1, maxProjectBytes: 1e9 },
		});
		expect(settings.limits).toEqual({
			maxTokens: 123,
			maxCost: 0.25,
			maxWallSeconds: 0,
			maxRuns: 0,
			reservationRetries: 3,
		});
		expect(settings.cleanup).toEqual({ debugRetentionSeconds: 604_800, maxDebugBytes: 0 });
		expect(settings.tracing).toEqual({
			enabled: true,
			maxBytes: 1024 * 1024,
			maxRecords: 4096,
			retentionSeconds: 0,
			maxProjectBytes: 16 * 1024 * 1024,
		});
		expect(sanitizeSettings({ limits: { maxCost: NaN, reservationRetries: 0 } }).limits).toMatchObject({
			maxCost: 0,
			reservationRetries: 0,
		});
	});

	it("drops unknown keys without pinning an incidental key count", () => {
		const result = sanitizeSettings({
			maxConcurrent: 2,
			nestedAgents: true,
			taskPriority: "high",
			memoryScope: "project",
		});
		expect(result).not.toHaveProperty("nestedAgents");
		expect(result).not.toHaveProperty("taskPriority");
		expect(result).not.toHaveProperty("memoryScope");
		// The known keys survive unknown-key stripping.
		expect(result.maxConcurrent).toBe(2);
		expect(result.defaultTimeout).toBe(0);
		expect(result.defaultIdleTimeout).toBe(0);
	});
});
