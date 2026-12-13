import { lstatSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import type { AgentRegistryEntry } from "../../extension-src/pi-teams/app/run-registry.js";
import { ProjectCleanupHostAdapter } from "../../extension-src/pi-teams/pi/cleanup-host.js";
import { createProjectSessionController } from "../../extension-src/pi-teams/pi/project-session-controller.js";
import { createSubagentRunStore } from "../../extension-src/pi-teams/pi/registry-host.js";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const identity = {
	pid: process.pid,
	birthId: "publication-controller",
	nonce: "123e4567-e89b-12d3-a456-426614174000",
	hostId: "a".repeat(64),
};
function fixture(legacy = false) {
	const cwd = mkdtempSync(join(tmpdir(), "native-publication-controller-"));
	roots.push(cwd);
	if (legacy) mkdirSync(join(cwd, ".pi", "teams"), { recursive: true });
	const controller = createProjectSessionController({
		configCwd: cwd,
		ownership: { getSelfIdentity: async () => identity, proveOwner: async () => "live" },
	});
	const store = createSubagentRunStore(cwd, {
		getHostId: () => controller.hostId,
		assertWritable: (id) => controller.assertWritable(id),
		assertReferencePublication: (input) => controller.assertReferencePublication(input),
	});
	const host = new ProjectCleanupHostAdapter({ configCwd: cwd, getLockIdentity: () => identity });
	return { cwd, controller, store, host };
}
function row(cwd: string, sessionFile?: string): AgentRegistryEntry {
	return {
		id: "run-one",
		type: "general-purpose",
		description: "fixture",
		status: "completed",
		backend: "process",
		cwd,
		configCwd: cwd,
		owner: { kind: "conversation", sessionId: "native-pub" },
		nativeWriterId: "native-pub",
		delivery: "none",
		startedAt: 1,
		...(sessionFile ? { sessionFile } : {}),
	};
}
it("installs the native synchronous policy under the store gate and observes durable collection fences", async () => {
	const fx = fixture();
	const lease = await fx.controller.acquire("native-pub");
	expect(fx.controller.publicationFenceMode("native-pub")).toBe("full");
	const dir = join(fx.cwd, ".pi", "teams", "sessions", "child-one");
	const context = { childId: "child-one", runId: "run-one", runDir: dir, sessionDir: dir };
	await lease.resourceLifecycle?.prepare(context);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	await lease.resourceLifecycle?.activate(context);
	const before = row(fx.cwd, join(dir, "session.jsonl"));
	fx.store.writeOwnedRegistry?.("native-pub", [before], [{ id: before.id, owner: before.owner }]);
	const stats = lstatSync(dir);
	await fx.host.transactFencedClaim((catalog) => {
		const unit = catalog.units[0];
		if (!unit) throw new Error("Missing unit");
		unit.phase = "collecting";
		catalog.transactions.push({
			transactionId: "fixture-tx",
			planId: "a".repeat(64),
			trigger: "manual",
			createdAt: 1,
			state: "collecting",
			actions: [
				{
					actionId: "fixture-action",
					kind: "runDir",
					path: "sessions/child-one",
					unitIds: [unit.childId],
					expectedIdentity: { dev: String(stats.dev), ino: String(stats.ino) },
					trashName: "fixture-trash",
					state: "removed",
				},
			],
		});
		return { value: undefined, changed: true };
	});
	expect(() =>
		fx.store.writeOwnedRegistry?.(
			"native-pub",
			[row(fx.cwd, join(dir, "late.jsonl"))],
			[{ id: before.id, owner: before.owner }],
		),
	).toThrow(/publication refused/);
	expect(fx.store.readRegistry()).toEqual([before]);
	expect(() => fx.store.writeOwnedRegistry?.("native-pub", [], [{ id: before.id, owner: before.owner }])).not.toThrow();
	expect(fx.store.readRegistry()).toEqual([]);
});
it("keeps legacy publications operational without pretending complete fence history", async () => {
	const fx = fixture(true);
	const lease = await fx.controller.acquire("native-pub");
	expect(fx.controller.publicationFenceMode("native-pub")).toBe("legacy-collection-disabled");
	expect((await fx.host.readCatalog()).pathFenceHistoryComplete).toBe(false);
	expect(() =>
		fx.store.writeOwnedRegistry?.(
			"native-pub",
			[row(fx.cwd, join(fx.host.root, "sessions", "legacy", "session.jsonl"))],
			[{ id: "run-one", owner: { kind: "conversation", sessionId: "native-pub" } }],
		),
	).not.toThrow();
	await lease.close();
});
it("does not rebind a captured publication capability to a replacement lease with the same SDK ID", async () => {
	const fx = fixture();
	const first = await fx.controller.acquire("native-pub");
	const captured = fx.controller.captureReferencePublication("native-pub");
	captured({ source: "registry", writerId: "native-pub", entries: [row(fx.cwd)] });
	await first.close();
	const second = await fx.controller.acquire("native-pub");
	expect(() => captured({ source: "registry", writerId: "native-pub", entries: [row(fx.cwd)] })).toThrow(/released/);
	expect(() =>
		fx.controller.assertReferencePublication({ source: "registry", writerId: "native-pub", entries: [row(fx.cwd)] }),
	).not.toThrow();
	await second.close();
});
