import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ResourceBudgetService } from "../../extension-src/pi-teams/app/resource-budget-service.js";
import type { SessionResourceBudgetCheckpoint } from "../../extension-src/pi-teams/app/session-resource-budget.js";
import { DEFAULT_RESOURCE_BUDGET_LIMITS } from "../../extension-src/pi-teams/domain/resource-budget.js";
import { createNativeResourceBudgetHost } from "../../extension-src/pi-teams/pi/resource-budget-host.js";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture() {
	const cwd = mkdtempSync(join(tmpdir(), "budget-host-"));
	roots.push(cwd);
	const root = join(cwd, ".pi", "teams");
	mkdirSync(root, { recursive: true });
	let live = true;
	const options = {
		configCwd: cwd,
		sessionId: "native",
		teamId: "team",
		assertWritable: () => {
			if (!live) throw new Error("Closed lease");
		},
		getHostId: () => "b".repeat(64),
	};
	const make = () => createNativeResourceBudgetHost(options);
	const file = () =>
		join(
			root,
			readdirSync(root).find((name) => name.startsWith("resource-budget-") && name.endsWith(".json")) ?? "missing",
		);
	return {
		make,
		file,
		revoke: () => {
			live = false;
		},
	};
}
function checkpoint(maxRuns = 2): SessionResourceBudgetCheckpoint {
	return {
		version: 1,
		snapshot: new ResourceBudgetService({
			limits: { ...DEFAULT_RESOURCE_BUDGET_LIMITS, maxRuns },
			startedAt: 1000,
		}).snapshot(),
		producers: [],
	};
}

describe.skipIf(process.platform === "win32")("captured native budget host", () => {
	it("persists exact session/team counters and reloads without a reset", () => {
		const fx = fixture();
		const host = fx.make();
		expect(host.load()).toBeUndefined();
		const value = checkpoint();
		host.persist(value);
		expect(fx.make().load()).toEqual(value);
	});
	it.each(["version", "scope", "nested", "corrupt"])("preserves %s metadata rather than overwriting it", (kind) => {
		const fx = fixture();
		const host = fx.make();
		host.load();
		host.persist(checkpoint());
		const raw = JSON.parse(readFileSync(fx.file(), "utf8"));
		if (kind === "version") raw.version = 2;
		if (kind === "scope") raw.sessionId = "foreign";
		if (kind === "nested") raw.checkpoint.snapshot.limits.unknown = true;
		const body = kind === "corrupt" ? "not json" : JSON.stringify(raw);
		writeFileSync(fx.file(), body);
		expect(() => host.persist(checkpoint(9))).toThrow();
		expect(readFileSync(fx.file(), "utf8")).toBe(body);
	});
	it("rejects a stale checkpoint writer and stale original authority", () => {
		const fx = fixture();
		const first = fx.make();
		const stale = fx.make();
		first.load();
		stale.load();
		first.persist(checkpoint());
		const body = readFileSync(fx.file(), "utf8");
		expect(() => stale.persist(checkpoint(9))).toThrow(/changed/);
		fx.revoke();
		expect(() => first.persist(checkpoint(3))).toThrow(/Closed lease/);
		expect(readFileSync(fx.file(), "utf8")).toBe(body);
	});
});
