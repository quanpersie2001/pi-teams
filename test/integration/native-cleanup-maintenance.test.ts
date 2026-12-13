import { lstatSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ProjectCleanupHostAdapter } from "../../extension-src/pi-teams/pi/cleanup-host.js";
import { createProjectSessionController } from "../../extension-src/pi-teams/pi/project-session-controller.js";

const roots: string[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
async function fixture() {
	const cwd = mkdtempSync(join(tmpdir(), "native-maintenance-"));
	roots.push(cwd);
	const controller = createProjectSessionController({
		configCwd: cwd,
		ownership: {
			getSelfIdentity: async () => ({
				pid: process.pid,
				birthId: "maintenance",
				nonce: "123e4567-e89b-12d3-a456-426614174000",
				hostId: "a".repeat(64),
			}),
			proveOwner: async () => "live",
		},
	});
	const lease = await controller.acquire("maintenance-sdk");
	const authority = controller.captureCleanupAuthority("maintenance-sdk");
	return { controller, lease, authority };
}

it("fences writers immediately, drains original callbacks, then audits ending before releasing scope", async () => {
	const fx = await fixture();
	const gate = Promise.withResolvers<void>();
	const stages: string[] = [];
	const original = {
		async seal() {
			expect(this).toBe(original);
			stages.push("seal");
			await gate.promise;
		},
		async finalSessionEnd() {
			expect(this).toBe(original);
			expect(fx.authority.readCatalog().sessions.find((row) => row.leaseId === fx.authority.leaseId)?.state).toBe(
				"ending",
			);
			stages.push("final");
		},
	};
	const unregister = fx.controller.registerCleanupMaintenance(fx.authority, original);
	const newer = vi.fn(async () => {});
	original.seal = newer;
	original.finalSessionEnd = newer;
	const closing = fx.lease.close();
	expect(() => fx.lease.assertWritable()).toThrow(/released/);
	await Promise.resolve();
	expect(stages).toEqual(["seal"]);
	unregister(); // Cannot remove a callback already captured for close.
	gate.resolve();
	await closing;
	expect(stages).toEqual(["seal", "final"]);
	expect(newer).not.toHaveBeenCalled();
	expect(() => fx.authority.assertCurrent()).toThrow();
});

it("does not turn diagnostic failure into failed lifecycle teardown or run a final audit before drain", async () => {
	const fx = await fixture();
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	const final = vi.fn(async () => {});
	fx.controller.registerCleanupMaintenance(fx.authority, {
		seal: async () => {
			throw new Error("private diagnostic error");
		},
		finalSessionEnd: final,
	});
	await fx.lease.close();
	expect(final).not.toHaveBeenCalled();
	expect(warn).toHaveBeenCalledWith("[pi-teams] Cleanup maintenance deferred; data remains protected.");
	expect(() => fx.authority.assertCurrent()).toThrow();
});

it("never suppresses independent unresolved-collection protection after a diagnostic error", async () => {
	const fx = await fixture();
	vi.spyOn(console, "warn").mockImplementation(() => {});
	const identity = fx.controller.captureTraceAuthority("maintenance-sdk").identity;
	const host = new ProjectCleanupHostAdapter({ configCwd: fx.authority.configCwd, getLockIdentity: () => identity });
	const dir = join(fx.authority.configCwd, ".pi", "teams", "sessions", "pending-child");
	const context = { childId: "pending-child", runId: "pending-run", runDir: dir, sessionDir: dir };
	await fx.lease.resourceLifecycle?.prepare(context);
	mkdirSync(dir, { recursive: true });
	await fx.lease.resourceLifecycle?.activate(context);
	const stats = lstatSync(dir);
	await host.transactFencedClaim((catalog) => {
		const unit = catalog.units[0];
		if (!unit) throw new Error("Missing fixture unit");
		unit.phase = "collecting";
		catalog.transactions.push({
			transactionId: "pending-transaction",
			planId: "a".repeat(64),
			trigger: "manual",
			createdAt: 1,
			state: "collecting",
			actions: [
				{
					actionId: "pending-action",
					kind: "runDir",
					path: "sessions/pending-child",
					unitIds: [unit.childId],
					expectedIdentity: { dev: String(stats.dev), ino: String(stats.ino) },
					trashName: "pending-trash",
					state: "pending",
				},
			],
		});
		return { value: undefined, changed: true };
	});
	fx.controller.registerCleanupMaintenance(fx.authority, {
		seal: async () => {
			throw new Error("diagnostic failed");
		},
		finalSessionEnd: async () => {},
	});
	await expect(fx.lease.close()).rejects.toThrow();
	expect(fx.authority.readCatalog().transactions).toHaveLength(1);
	expect(() => fx.lease.assertWritable()).toThrow(/released/);
});

it("unregisters only its original open scope and never removes replacement SDK maintenance", async () => {
	const fx = await fixture();
	const first = vi.fn(async () => {});
	const unregister = fx.controller.registerCleanupMaintenance(fx.authority, {
		seal: first,
		finalSessionEnd: first,
	});
	unregister();
	await fx.lease.close();
	expect(first).not.toHaveBeenCalled();
	const replacement = await fx.controller.acquire("maintenance-sdk");
	const currentAuthority = fx.controller.captureCleanupAuthority("maintenance-sdk");
	expect(() =>
		fx.controller.registerCleanupMaintenance(fx.authority, { seal: first, finalSessionEnd: first }),
	).toThrow();
	const next = vi.fn(async () => {});
	fx.controller.registerCleanupMaintenance(currentAuthority, { seal: next, finalSessionEnd: next });
	unregister();
	await replacement.close();
	expect(next).toHaveBeenCalledTimes(2);
});
