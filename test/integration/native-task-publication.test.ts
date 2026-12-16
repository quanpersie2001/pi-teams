import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { TaskBoardService } from "../../extension-src/pi-teams/app/task-board-service.js";
import { TeamService } from "../../extension-src/pi-teams/app/team-service.js";
import { ProjectCleanupHostAdapter } from "../../extension-src/pi-teams/pi/cleanup-host.js";
import { createNativeTaskPublication } from "../../extension-src/pi-teams/pi/native-task-publication.js";
import { createProjectSessionController } from "../../extension-src/pi-teams/pi/project-session-controller.js";
import { runStoreLockPath } from "../../extension-src/pi-teams/pi/run-store-lock.js";
import { createPiTeamStore } from "../../extension-src/pi-teams/pi/teams-host.js";

const windowsStorage = vi.hoisted(() => ({
	enabled: false,
	captureExisting: vi.fn(),
	withProof: vi.fn((operation: () => unknown) => operation()),
	isReparsePoint: vi.fn(() => false),
}));
vi.mock("../../extension-src/pi-teams/pi/windows-cleanup-metadata.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../extension-src/pi-teams/pi/windows-cleanup-metadata.js")>();
	return {
		...actual,
		createWindowsCleanupMetadataStorage: vi.fn((root: string) =>
			windowsStorage.enabled ? windowsStorage : actual.createWindowsCleanupMetadataStorage(root),
		),
	};
});

const roots: string[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	vi.clearAllMocks();
	windowsStorage.enabled = false;
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const identity = {
	pid: process.pid,
	birthId: "task-publication",
	nonce: "123e4567-e89b-12d3-a456-426614174000",
	hostId: "a".repeat(64),
};
async function fixture(legacy = false) {
	const cwd = mkdtempSync(join(tmpdir(), "native-task-publication-"));
	roots.push(cwd);
	if (legacy) mkdirSync(join(cwd, ".pi", "teams"), { recursive: true });
	const controller = createProjectSessionController({
		configCwd: cwd,
		ownership: {
			getSelfIdentity: async () => identity,
			proveOwner: async () => "live",
		},
	});
	const lease = await controller.acquire("task-native-sdk");
	const host = new ProjectCleanupHostAdapter({ configCwd: cwd, getLockIdentity: () => identity });
	const team = new TeamService({ sessionId: "task-native-sdk", store: createPiTeamStore(cwd, "task-native-sdk") });
	team.sessionStart();
	const locks: boolean[] = [];
	const options = {
		configCwd: cwd,
		teamDir: team.teamDir,
		assertWritable() {
			expect(this).toBe(options);
			lease.assertWritable();
			locks.push(existsSync(runStoreLockPath(host.root)));
		},
	};
	const publication = createNativeTaskPublication(options);
	if (!publication) throw new Error("Native factory did not install actual publication guard");
	const board = new TaskBoardService({ teamDir: team.teamDir, self: "lead", publication });
	return { cwd, controller, lease, host, team, board, locks };
}

it("commits real native task references inside the shared gate using original guard receiver", async () => {
	const fx = await fixture();
	const task = fx.board.create({
		title: "safe native task",
		context: { references: [{ kind: "file", target: "src/main.ts" }] },
	});
	expect(fx.locks).toContain(true);
	expect(readFileSync(join(fx.team.teamDir, "tasks", `${task.id}.json`), "utf8")).toContain("src/main.ts");
	expect(existsSync(runStoreLockPath(fx.host.root))).toBe(false);
});

it.each(["permanent", "removed-action"])(
	"refuses structured task publication after a durable %s fence",
	async (kind) => {
		const fx = await fixture();
		const task = fx.board.create({ title: "original" });
		const file = join(fx.team.teamDir, "tasks", `${task.id}.json`);
		const before = readFileSync(file, "utf8");
		const target = join(fx.cwd, ".pi", "teams", "sessions", "fenced-child");
		if (kind === "permanent") {
			await fx.host.transactFencedClaim((catalog) => {
				catalog.pathFences.push("sessions/fenced-child");
				return { value: undefined, changed: true };
			});
		} else {
			await fx.lease.resourceLifecycle?.prepare({
				childId: "fenced-child",
				runId: "fenced-run",
				runDir: target,
				sessionDir: target,
			});
			mkdirSync(target, { recursive: true });
			await fx.lease.resourceLifecycle?.activate({
				childId: "fenced-child",
				runId: "fenced-run",
				runDir: target,
				sessionDir: target,
			});
			const stats = lstatSync(target);
			await fx.host.transactFencedClaim((catalog) => {
				const unit = catalog.units[0];
				if (!unit) throw new Error("Missing fixture unit");
				unit.phase = "collecting";
				catalog.transactions.push({
					transactionId: "task-fence",
					planId: "a".repeat(64),
					trigger: "manual",
					createdAt: 1,
					state: "collecting",
					actions: [
						{
							actionId: "removed-task-action",
							kind: "runDir",
							path: "sessions/fenced-child",
							unitIds: [unit.childId],
							expectedIdentity: { dev: String(stats.dev), ino: String(stats.ino) },
							trashName: "task-fence-trash",
							state: "removed",
						},
					],
				});
				return { value: undefined, changed: true };
			});
		}
		expect(() =>
			fx.board.update({ id: task.id, context: { references: [{ kind: "file", target: join(target, "result.md") }] } }),
		).toThrow();
		expect(readFileSync(file, "utf8")).toBe(before);
	},
);

it("keeps ordinary incomplete-history work operational while still installing its known-fence guard", async () => {
	const fx = await fixture(true);
	expect(fx.host.readCatalogSnapshotSync().pathFenceHistoryComplete).toBe(false);
	const task = fx.board.create({ title: "legacy work", spec: { scope: { paths: ["src"] } } });
	expect(task.title).toBe("legacy work");
});

it("never rebinds an old board to replacement SDK lease, while a new worker-style factory uses the new scope", async () => {
	const fx = await fixture();
	const task = fx.board.create({ title: "original" });
	await fx.lease.close();
	const next = await fx.controller.acquire("task-native-sdk");
	expect(() => fx.board.update({ id: task.id, title: "stale" })).toThrow();
	const publication = createNativeTaskPublication({ configCwd: fx.cwd, teamDir: fx.team.teamDir });
	if (!publication) throw new Error("Missing replacement guard");
	const workerStyle = new TaskBoardService({ teamDir: fx.team.teamDir, self: "lead", publication });
	expect(workerStyle.create({ title: "new scope" }).title).toBe("new scope");
	await next.close();
});

it("refuses asynchronous original writer guards before any task commit", async () => {
	const fx = await fixture();
	expect(() =>
		createNativeTaskPublication({
			configCwd: fx.cwd,
			teamDir: fx.team.teamDir,
			assertWritable: async () => {
				throw new Error("asynchronous guard");
			},
		}),
	).toThrow();
	await Promise.resolve();
});

it("preserves a managed-layout legacy board with no catalog without minting history", () => {
	const cwd = mkdtempSync(join(tmpdir(), "legacy-native-task-publication-"));
	roots.push(cwd);
	const team = new TeamService({ sessionId: "legacy-sdk", store: createPiTeamStore(cwd, "legacy-sdk") });
	team.sessionStart();
	expect(createNativeTaskPublication({ configCwd: cwd, teamDir: team.teamDir })).toBeUndefined();
	expect(existsSync(join(cwd, ".pi", "teams", ".gc-v1"))).toBe(false);
	const board = new TaskBoardService({ teamDir: team.teamDir, self: "lead" });
	expect(board.create({ title: "legacy without catalog" }).title).toBe("legacy without catalog");
});

it("never silently falls back when an existing native catalog is malformed", async () => {
	const fx = await fixture();
	writeFileSync(join(fx.host.root, ".gc-v1", "catalog.v1.json"), "invalid-json");
	expect(() => createNativeTaskPublication({ configCwd: fx.cwd, teamDir: fx.team.teamDir })).toThrow();
});

it("does not create cleanup metadata for non-native standalone boards", () => {
	const cwd = mkdtempSync(join(tmpdir(), "generic-task-publication-"));
	roots.push(cwd);
	const teamDir = join(cwd, "generic-team");
	expect(createNativeTaskPublication({ configCwd: cwd, teamDir })).toBeUndefined();
	const board = new TaskBoardService({ teamDir, self: "lead" });
	expect(board.create({ title: "ordinary standalone work" }).title).toBe("ordinary standalone work");
	expect(existsSync(join(cwd, ".pi"))).toBe(false);
});

// Composition test only: these callbacks simulate Windows proof, not native ACL verification.
it("wires read-only Windows proof while retaining the exact original writer and lease", async () => {
	const fx = await fixture();
	const guard = vi.fn(function (this: unknown) {
		expect(this).toBe(options);
		fx.lease.assertWritable();
	});
	const options = { configCwd: fx.cwd, teamDir: fx.team.teamDir, assertWritable: guard };
	windowsStorage.enabled = true;
	const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
	const publication = createNativeTaskPublication(options);
	expect(windowsStorage.captureExisting).toHaveBeenCalledTimes(1);
	expect(windowsStorage.withProof).toHaveBeenCalled();
	expect(windowsStorage.isReparsePoint).toHaveBeenCalled();
	if (!publication) throw new Error("Missing Windows publication");
	const workerPublication = createNativeTaskPublication({ configCwd: fx.cwd, teamDir: fx.team.teamDir });
	if (!workerPublication) throw new Error("Missing worker publication");
	const workerBoard = new TaskBoardService({ teamDir: fx.team.teamDir, self: "lead", publication: workerPublication });
	const board = new TaskBoardService({ teamDir: fx.team.teamDir, self: "lead", publication });
	board.create({ title: "Windows composition" });
	expect(guard).toHaveBeenCalled();
	options.assertWritable = () => {};
	platform.mockRestore();
	await fx.lease.close();
	const next = await fx.controller.acquire("task-native-sdk");
	expect(() => workerBoard.create({ title: "replacement lease" })).toThrow();
	expect(() => board.create({ title: "stale Windows composition" })).toThrow();
	platform.mockRestore();
	await next.close();
});

it("does not capture Windows metadata for generic or catalog-free managed teams", async () => {
	const fx = await fixture();
	rmSync(join(fx.host.root, ".gc-v1"), { recursive: true });
	vi.spyOn(process, "platform", "get").mockReturnValue("win32");
	expect(createNativeTaskPublication({ configCwd: fx.cwd, teamDir: join(fx.cwd, "generic") })).toBeUndefined();
	expect(createNativeTaskPublication({ configCwd: fx.cwd, teamDir: fx.team.teamDir })).toBeUndefined();
	expect(windowsStorage.captureExisting).not.toHaveBeenCalled();
});
