import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPiSubagentsApp, type PiSubagentsApp } from "../../extension-src/pi-teams/app/index.js";
import { ProjectCleanupService } from "../../extension-src/pi-teams/app/project-cleanup-service.js";
import { TaskBoardService } from "../../extension-src/pi-teams/app/task-board-service.js";
import type { TeamStore } from "../../extension-src/pi-teams/app/team-service.js";
import { sanitizeSettings } from "../../extension-src/pi-teams/domain/config.js";
import { deriveTeamId } from "../../extension-src/pi-teams/domain/team.js";
import { ProjectCleanupHostAdapter } from "../../extension-src/pi-teams/pi/cleanup-host.js";
import type {
	CleanupOwnershipAdapter,
	ScopedCleanupIdentity,
} from "../../extension-src/pi-teams/pi/cleanup-ownership.js";
import { createProjectSessionController } from "../../extension-src/pi-teams/pi/project-session-controller.js";
import { createSubagentRunStore } from "../../extension-src/pi-teams/pi/registry-host.js";
import { createPiTeamStore } from "../../extension-src/pi-teams/pi/teams-host.js";
import { FakeBackend } from "../helpers/fake-backend.js";

const roots: string[] = [];
const fixtures: Array<{ app: PiSubagentsApp; backend: FakeBackend }> = [];
afterEach(async () => {
	for (const fixture of fixtures.splice(0)) {
		fixture.backend.disposeError = undefined;
		await fixture.app.sessionShutdown().catch(() => {});
	}
	vi.restoreAllMocks();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const identity: ScopedCleanupIdentity = {
	pid: process.pid,
	birthId: "controller-self",
	nonce: "123e4567-e89b-12d3-a456-426614174000",
	hostId: "a".repeat(64),
};
function root() {
	const value = mkdtempSync(join(tmpdir(), "project-controller-"));
	roots.push(value);
	mkdirSync(join(value, ".pi"));
	return value;
}
function ownership(): CleanupOwnershipAdapter {
	return { getSelfIdentity: vi.fn(async () => identity), proveOwner: vi.fn(async () => "live" as const) };
}
function fixture(cwd = root(), owners = ownership(), loader = vi.fn(async () => [])) {
	const controller = createProjectSessionController({ configCwd: cwd, ownership: owners });
	const store = createSubagentRunStore(cwd, {
		getHostId: () => controller.hostId,
		assertWritable: (writerId) => controller.assertWritable(writerId),
	});
	const backend = new FakeBackend();
	let roster: TeamStore | undefined;
	const app = createPiSubagentsApp({
		sources: [],
		loader,
		settings: sanitizeSettings({ backgroundByDefault: true }),
		backends: [backend],
		cwd,
		configCwd: cwd,
		getSessionId: () => "native-a",
		sessionController: controller,
		runStore: store,
		createTeamStore: (sessionId, assertWritable) => {
			roster = createPiTeamStore(cwd, sessionId, { ...(assertWritable ? { assertWritable } : {}) });
			return roster;
		},
	});
	fixtures.push({ app, backend });
	return { app, backend, controller, store, owners, loader, cwd, roster: () => roster };
}
function catalog(cwd: string) {
	return new ProjectCleanupHostAdapter({ configCwd: cwd, getLockIdentity: () => identity }).readCatalog();
}

// The filesystem mutation adapter intentionally refuses Windows until ACL/reparse proof exists.
describe.skipIf(process.platform === "win32")("native project session controller composition", () => {
	it("maps only the exact original captured tuple to a durable terminal index", async () => {
		const fx = fixture();
		const lease = await fx.controller.acquire("native-a");
		const lifecycle = lease.resourceLifecycle;
		if (!lifecycle?.observe) throw new Error("Missing lifecycle observer");
		const base = join(fx.cwd, ".pi", "teams", "sessions");
		const context = {
			childId: "index-child",
			runId: "index-original",
			runDir: join(base, "index-child"),
			sessionDir: join(base, "retained-source"),
			membershipId: "index-member",
		};
		await lifecycle.prepare(context);
		mkdirSync(context.runDir, { recursive: true });
		mkdirSync(context.sessionDir, { recursive: true });
		await lifecycle.activate(context);
		await lifecycle.observe(context, { kind: "run-index", runId: "index-next", source: "retained-assign" });
		const event = {
			kind: "run-index-closed" as const,
			closure: { state: "complete" as const, runIds: ["index-next", "index-original"], closedAt: 42 },
		};
		for (const changed of [
			{ childId: "another-child" },
			{ runId: "another-run" },
			{ runDir: join(base, "elsewhere") },
			{ sessionDir: join(base, "another-source") },
			{ membershipId: "another-member" },
		])
			await expect(lifecycle.observe({ ...context, ...changed }, event)).rejects.toThrow(/exact captured/);
		expect((await catalog(fx.cwd)).units[0]?.runIndexReceipt?.state).toBe("open");
		await lifecycle.observe(context, event);
		const receipt = (await catalog(fx.cwd)).units[0]?.runIndexReceipt;
		expect(receipt).toMatchObject({
			version: 1,
			state: "complete",
			sessionId: "native-a",
			teamId: deriveTeamId("native-a"),
			childId: "index-child",
			sessionDirId: "retained-source",
			membershipId: "index-member",
			originalRunId: "index-original",
			runIds: event.closure.runIds,
			closedAt: 42,
		});
		await lifecycle.observe(context, event);
		expect((await catalog(fx.cwd)).units[0]?.runIndexReceipt).toEqual(receipt);
		await expect(
			lifecycle.observe(context, { kind: "run-index", runId: "late-run", source: "mailbox" }),
		).rejects.toThrow();
		await lifecycle.observe(context, { kind: "process-exited", proof: "launcher-terminate", verifiedAt: 43 });
		await lease.close();
		const next = await fx.controller.acquire("native-b");
		await expect(lifecycle.observe(context, event)).rejects.toThrow(/released/);
		await next.close();
	});

	it("claims before recovery and fences native writes/admission until startup is ready", async () => {
		const fx = fixture();
		expect(() => fx.store.writeOwnedRegistry?.("native-a", [], [])).toThrow(/exclusive/);
		await expect(fx.app.manager.spawn({ type: "general-purpose", prompt: "not yet" })).rejects.toThrow(/incomplete/);
		expect(fx.loader).not.toHaveBeenCalled();
		expect(fx.backend.admissions).toEqual([]);
		expect(existsSync(join(fx.cwd, ".pi", "teams", "registry.json"))).toBe(false);
		await fx.app.sessionStart("native-a");
		expect(fx.loader).toHaveBeenCalledOnce();
		expect((await catalog(fx.cwd)).sessions).toEqual([expect.objectContaining({ sessionId: "native-a", identity })]);
		fx.store.writeOwnedRegistry?.("native-a", [], []);
		fx.store.writeOwnedRegistry?.("native-a", [], []);
		expect(fx.owners.getSelfIdentity).toHaveBeenCalledOnce();
		expect(() => fx.store.writeOwnedRegistry?.("foreign-native", [], [])).toThrow(/matching/);
		expect(() => fx.store.writeRegistry([])).toThrow(/matching/);
	});

	it("explicitly excludes legacy pruning from controller stores before invoking its verifier", async () => {
		const fx = fixture();
		await fx.app.sessionStart("native-a");
		const verify = vi.fn(() => true);
		expect(() => fx.store.pruneVerifiedTerminalRuns?.("native-a", [], { registry: [], history: [] }, verify)).toThrow(
			/explicit retirement authority/,
		);
		expect(verify).not.toHaveBeenCalled();
	});

	it("refuses a second live controller before its loader, roster or shared registry writes", async () => {
		const first = fixture();
		const second = fixture(first.cwd);
		await first.app.sessionStart("native-a");
		const prior = readFileSync(join(first.cwd, ".pi", "teams", "registry.json"), "utf8");
		await expect(second.app.sessionStart("native-a")).rejects.toThrow(/owner is live/);
		expect(second.loader).not.toHaveBeenCalled();
		expect(second.roster()).toBeUndefined();
		expect(readFileSync(join(first.cwd, ".pi", "teams", "registry.json"), "utf8")).toBe(prior);
		await expect(second.app.manager.spawn({ type: "general-purpose", prompt: "blocked" })).rejects.toThrow(
			/incomplete/,
		);
		first.controller.assertWritable("native-a");
	});

	it("guards the same canonical root reached through a project alias", async () => {
		const first = fixture();
		const alias = join(first.cwd, "alias");
		symlinkSync(first.cwd, alias, "dir");
		const second = fixture(alias);
		await first.app.sessionStart("native-a");
		await expect(second.app.sessionStart("native-a")).rejects.toThrow(/owner is live/);
		expect((await catalog(first.cwd)).sessions).toHaveLength(1);
	});

	it("refuses writes after the claimed root is replaced at the same pathname", async () => {
		const fx = fixture();
		await fx.app.sessionStart("native-a");
		const teams = join(fx.cwd, ".pi", "teams");
		renameSync(teams, `${teams}-preserved`);
		mkdirSync(teams);
		expect(() => fx.store.writeOwnedRegistry?.("native-a", [], [])).toThrow(/root identity changed/);
		expect(existsSync(join(teams, "registry.json"))).toBe(false);
	});

	it("fences an unsupported or unknown self scope without shared recovery", async () => {
		const owners = ownership();
		owners.getSelfIdentity = vi.fn(async () => undefined);
		const fx = fixture(root(), owners);
		await expect(fx.app.sessionStart("native-a")).rejects.toThrow(/identity is unavailable/);
		expect(fx.loader).not.toHaveBeenCalled();
		expect(existsSync(join(fx.cwd, ".pi", "teams"))).toBe(false);
	});

	it("keeps admission closed while loading and rejects old captured roster and writer authority after teardown", async () => {
		const gate = Promise.withResolvers<never[]>();
		const loader = vi.fn(() => gate.promise);
		const fx = fixture(root(), ownership(), loader);
		const startup = fx.app.sessionStart("native-a");
		await vi.waitFor(() => expect(loader).toHaveBeenCalledOnce());
		await expect(fx.app.manager.spawn({ type: "general-purpose", prompt: "too early" })).rejects.toThrow(/incomplete/);
		gate.resolve([]);
		await startup;
		const oldRoster = fx.roster();
		if (!oldRoster) throw new Error("Missing roster");
		const oldMailbox = fx.app.mailbox;
		const guard = fx.app.sessionWriteGuard();
		const oldBoard = new TaskBoardService({
			teamDir: oldRoster.teamDir,
			self: "lead",
			...(guard ? { assertWritable: guard } : {}),
		});
		const saved = oldRoster.readRoster();
		if (!saved) throw new Error("Missing durable roster");
		await fx.app.sessionShutdown();
		expect((await catalog(fx.cwd)).sessions).toEqual([]);
		expect(() => oldRoster.writeRoster(saved)).toThrow(/released/);
		expect(() => oldBoard.create({ title: "stale mutation" })).toThrow(/released/);
		expect(oldMailbox?.send("lead", "stale message")).toMatchObject({ delivered: false });
		expect(() => oldMailbox?.receive()).toThrow(/released/);
		expect(() => fx.store.writeOwnedRegistry?.("native-a", [], [])).toThrow(/matching/);
		await fx.app.sessionStart("native-b");
		expect(() => fx.store.writeOwnedRegistry?.("native-a", [], [])).toThrow(/matching/);
		expect(() => oldRoster.writeRoster(saved)).toThrow(/released/);
	});

	it("holds controller ownership until child disposal is verified and retry succeeds", async () => {
		const fx = fixture();
		await fx.app.sessionStart("native-a");
		const launched = fx.backend.nextLaunch();
		const run = await fx.app.manager.spawn({
			type: "general-purpose",
			name: "worker",
			prompt: "work",
			run_in_background: true,
		});
		await launched;
		fx.backend.complete(run.id, "keep this output");
		await fx.app.manager.whenSettled(run.id);
		fx.backend.disposeError = new Error("disposal not verified");
		await expect(fx.app.sessionShutdown()).rejects.toThrow(/shutdown incomplete/i);
		fx.controller.assertWritable("native-a");
		const other = fixture(fx.cwd);
		await expect(other.app.sessionStart("native-a")).rejects.toThrow(/owner is live/);
		fx.backend.disposeError = undefined;
		await fx.app.sessionShutdown();
		await other.app.sessionStart("native-a");
		expect(fx.store.readHistory().some((entry) => entry.id === run.id && entry.result === "keep this output")).toBe(
			true,
		);
	});

	it("fences captured writer authority synchronously before committing controller end", async () => {
		const fx = fixture();
		const lease = await fx.controller.acquire("native-a");
		const closing = lease.close();
		expect(() => lease.assertWritable()).toThrow(/released/);
		expect(() => fx.store.writeOwnedRegistry?.("native-a", [], [])).toThrow(/released/);
		await closing;
	});

	it("releases a claim canceled during identity acquisition without beginning recovery", async () => {
		const gate = Promise.withResolvers<ScopedCleanupIdentity | undefined>();
		const owners = ownership();
		owners.getSelfIdentity = vi.fn(() => gate.promise);
		const fx = fixture(root(), owners);
		const startup = fx.app.sessionStart("native-a");
		await vi.waitFor(() => expect(owners.getSelfIdentity).toHaveBeenCalledOnce());
		const shutdown = fx.app.sessionShutdown();
		const replacement = fx.app.sessionStart("native-b");
		gate.resolve(identity);
		await startup;
		await shutdown;
		await replacement;
		expect(fx.loader).toHaveBeenCalledOnce();
		expect((await catalog(fx.cwd)).sessions).toEqual([expect.objectContaining({ sessionId: "native-b" })]);
		fx.controller.assertWritable("native-b");
	});

	it("retains a superseded acquisition capability when its first close fails", async () => {
		const gate = Promise.withResolvers<ScopedCleanupIdentity | undefined>();
		const owners = ownership();
		owners.getSelfIdentity = vi.fn(() => gate.promise);
		const fx = fixture(root(), owners);
		const acquire = fx.controller.acquire.bind(fx.controller);
		let closeAttempts = 0;
		vi.spyOn(fx.controller, "acquire").mockImplementation(async (sessionId) => {
			const acquired = await acquire(sessionId);
			return {
				assertWritable: () => acquired.assertWritable(),
				reconcile: () => acquired.reconcile(),
				close: async () => {
					if (++closeAttempts === 1) throw new Error("close persistence unavailable");
					await acquired.close();
				},
			};
		});
		const startup = fx.app.sessionStart("native-a").catch((error: unknown) => error);
		await vi.waitFor(() => expect(owners.getSelfIdentity).toHaveBeenCalledOnce());
		const shutdown = fx.app.sessionShutdown();
		gate.resolve(identity);
		expect(await startup).toBeInstanceOf(Error);
		await shutdown;
		expect(closeAttempts).toBe(2);
		expect((await catalog(fx.cwd)).sessions).toHaveLength(0);
		expect(fx.loader).not.toHaveBeenCalled();
		await fx.app.sessionStart("native-b");
		fx.controller.assertWritable("native-b");
	});

	it("does not turn a positively dead prior owner into reconciled resources or readiness", async () => {
		const cwd = root();
		const oldHost = new ProjectCleanupHostAdapter({ configCwd: cwd, getLockIdentity: () => identity });
		const service = new ProjectCleanupService({ host: oldHost });
		const oldLease = await service.registerSession({
			sessionId: "native-a",
			teamId: deriveTeamId("native-a"),
			identity,
		});
		await service.registerUnit({
			leaseId: oldLease,
			teamId: deriveTeamId("native-a"),
			childId: "orphan-child",
			runId: "orphan-run",
		});
		const owners = ownership();
		owners.proveOwner = vi.fn(async () => "dead" as const);
		const fx = fixture(cwd, owners);
		await expect(fx.app.sessionStart("native-a")).rejects.toThrow(/require reconciliation/);
		await expect(fx.app.manager.spawn({ type: "general-purpose", prompt: "blocked" })).rejects.toThrow(/incomplete/);
		expect(fx.loader).not.toHaveBeenCalled();
		expect((await catalog(cwd)).units[0]).toMatchObject({ phase: "provisioning", runIds: ["orphan-run"] });
		await fx.app.sessionShutdown();
		expect((await catalog(cwd)).sessions).toHaveLength(1);
	});
});
