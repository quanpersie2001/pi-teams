import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
	type CleanupCollectionActionV1,
	type CleanupRuntimeUnitV1,
	emptyProjectCleanupCatalog,
	type ProjectCleanupCatalogV1,
} from "../../extension-src/pi-teams/domain/project-cleanup.js";
import type { BoardTask } from "../../extension-src/pi-teams/domain/task-board.js";
import { runStoreLockPath, withRunStoreLock } from "../../extension-src/pi-teams/pi/run-store-lock.js";
import {
	type CreateTaskReferencePublicationOptions,
	createTaskReferencePublication,
	type TaskReferencePublicationPort,
} from "../../extension-src/pi-teams/pi/task-reference-publication.js";

const roots: string[] = [];
const GENERIC_ERROR = "Task reference publication refused by captured scope.";

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeProject(): { base: string; teamsRoot: string; sessionsRoot: string } {
	const base = mkdtempSync(join(tmpdir(), "pi-teams-task-reference-publication-"));
	roots.push(base);
	const teamsRoot = join(base, ".pi", "teams");
	const sessionsRoot = join(teamsRoot, "sessions");
	mkdirSync(sessionsRoot, { recursive: true });
	return { base, teamsRoot: realpathSync(teamsRoot), sessionsRoot };
}

function taskWithReferences(paths: readonly string[]): BoardTask {
	return {
		id: "task-1",
		title: "Task",
		status: "pending",
		dependencies: [],
		requirementRevision: 1,
		spec: {},
		context: { references: paths.map((target) => ({ kind: "file" as const, target })) },
		attempts: [],
		createdAt: 1,
		updatedAt: 1,
	} as BoardTask;
}

function referencePaths(task: Readonly<BoardTask>): readonly string[] {
	return task.context.references?.map((reference) => reference.target) ?? [];
}

function makePublisher(
	teamsRoot: string,
	readCatalog: () => unknown,
	extractor: (task: Readonly<BoardTask>) => readonly string[] = referencePaths,
	assertWritable: () => void = () => {},
): TaskReferencePublicationPort {
	return createTaskReferencePublication({ teamsRoot, assertWritable, readCatalog, referencePaths: extractor });
}

function assertTask(publisher: TaskReferencePublicationPort, paths: readonly string[], commit = () => {}): void {
	publisher.transact(() => {
		publisher.assertTask(taskWithReferences(paths));
		commit();
	});
}

function catalogWithFence(path: string): ProjectCleanupCatalogV1 {
	const catalog = emptyProjectCleanupCatalog("root-current");
	catalog.pathFences = [path];
	return catalog;
}

function legacyCatalogWithRemovedRun(): Record<string, unknown> {
	const catalog = emptyProjectCleanupCatalog("root-current");
	catalog.sessions.push({
		leaseId: "lease-1",
		sessionId: "session-1",
		teamId: "team-1",
		identity: { pid: process.pid, birthId: "test-birth", nonce: "11111111-2222-3333-4444-555555555555" },
		state: "active",
		createdAt: 1,
	});
	catalog.units.push({
		childId: "removed-child",
		leaseId: "lease-1",
		sessionId: "session-1",
		teamId: "team-1",
		sessionDirId: "session-dir-1",
		runIds: [],
		phase: "private_collected",
		runDirRemoved: true,
		sessionDirRemoved: false,
		pins: [],
		updatedAt: 1,
	});
	const raw: Record<string, unknown> = { ...structuredClone(catalog) };
	raw.version = 1;
	delete raw.pathFences;
	delete raw.pathFenceHistoryComplete;
	return raw;
}

function catalogWithRemovedAction(): ProjectCleanupCatalogV1 {
	const catalog = emptyProjectCleanupCatalog("root-current");
	const unit: CleanupRuntimeUnitV1 = {
		childId: "action-child",
		leaseId: "lease-1",
		sessionId: "session-1",
		teamId: "team-1",
		sessionDirId: "session-dir-1",
		runIds: [],
		phase: "recovery",
		runDirRemoved: false,
		sessionDirRemoved: false,
		pins: [],
		updatedAt: 1,
	};
	const action: CleanupCollectionActionV1 = {
		actionId: "action-1",
		kind: "runDir",
		path: "sessions/action-child",
		unitIds: ["action-child"],
		expectedIdentity: { dev: "1", ino: "2" },
		trashName: "trash-1",
		state: "removed",
	};
	catalog.sessions.push({
		leaseId: "lease-1",
		sessionId: "session-1",
		teamId: "team-1",
		identity: { pid: process.pid, birthId: "test-birth", nonce: "11111111-2222-3333-4444-555555555555" },
		state: "active",
		createdAt: 1,
	});
	catalog.units.push(unit);
	catalog.transactions.push({
		transactionId: "transaction-1",
		planId: "a".repeat(64),
		trigger: "manual",
		createdAt: 1,
		state: "recovery",
		actions: [action],
	});
	return catalog;
}

it("holds the existing run-store gate across the full caller commit and exposes the commit to a later snapshot", () => {
	const { teamsRoot } = makeProject();
	const catalog = emptyProjectCleanupCatalog("root-current");
	const catalogFile = join(teamsRoot, "cleanup-catalog.json");
	const taskFile = join(teamsRoot, "tasks", "task-1.json");
	mkdirSync(dirname(taskFile), { recursive: true });
	writeFileSync(catalogFile, JSON.stringify(catalog));
	const lockStates: boolean[] = [];
	const publisher = makePublisher(
		teamsRoot,
		() => JSON.parse(readFileSync(catalogFile, "utf8")),
		referencePaths,
		() => {
			lockStates.push(existsSync(runStoreLockPath(teamsRoot)));
		},
	);
	const serializedTask = JSON.stringify({ references: [join(teamsRoot, "unmanaged", "future.json")] });
	expect(() => publisher.assertTask(taskWithReferences([]))).toThrow(GENERIC_ERROR);

	publisher.transact(() => {
		expect(existsSync(runStoreLockPath(teamsRoot))).toBe(true);
		publisher.assertTask(taskWithReferences([join(teamsRoot, "unmanaged", "future.json")]));
		writeFileSync(taskFile, serializedTask);
		expect(readFileSync(taskFile, "utf8")).toBe(serializedTask);
	});

	const snapshot = withRunStoreLock(
		teamsRoot,
		() => JSON.parse(readFileSync(taskFile, "utf8")) as { references: string[] },
	);
	expect(snapshot.references).toEqual([join(teamsRoot, "unmanaged", "future.json")]);
	expect(lockStates).toEqual([false, false, false, true, true, true, true]);
	expect(existsSync(runStoreLockPath(teamsRoot))).toBe(false);
});

it("refuses publication before commit when a collector's durable fence wins the shared gate", () => {
	const { teamsRoot } = makeProject();
	const catalogFile = join(teamsRoot, "cleanup-catalog.json");
	const taskFile = join(teamsRoot, "task.json");
	writeFileSync(catalogFile, JSON.stringify(emptyProjectCleanupCatalog("root-current")));
	const publisher = makePublisher(teamsRoot, () => JSON.parse(readFileSync(catalogFile, "utf8")));
	const fencedCatalog = catalogWithFence("sessions/collected-child");

	withRunStoreLock(teamsRoot, () => writeFileSync(catalogFile, JSON.stringify(fencedCatalog)));
	let committed = false;
	expect(() =>
		assertTask(publisher, [join(teamsRoot, "sessions", "collected-child", "late.jsonl")], () => {
			committed = true;
			writeFileSync(taskFile, "must not commit");
		}),
	).toThrow(GENERIC_ERROR);
	expect(committed).toBe(false);
	expect(existsSync(taskFile)).toBe(false);
});

it("fences lexical paths, ASCII-case aliases, symlink aliases, and recreated fenced names", () => {
	const { base, teamsRoot, sessionsRoot } = makeProject();
	const catalog = catalogWithFence("sessions/private-child");
	const fencedDirectory = join(sessionsRoot, "private-child");
	mkdirSync(fencedDirectory);
	const publisher = makePublisher(teamsRoot, () => catalog);

	for (const path of [join(fencedDirectory, "new.jsonl"), join(teamsRoot, "SESSIONS", "PRIVATE-CHILD", "case.jsonl")]) {
		expect(() => assertTask(publisher, [path])).toThrow(GENERIC_ERROR);
	}

	const alias = join(base, "private-alias");
	symlinkSync(fencedDirectory, alias, "dir");
	expect(() => assertTask(publisher, [join(alias, "linked.jsonl")])).toThrow(GENERIC_ERROR);

	rmSync(fencedDirectory, { recursive: true, force: true });
	mkdirSync(fencedDirectory);
	expect(() => assertTask(publisher, [join(fencedDirectory, "after-recreate.jsonl")])).toThrow(GENERIC_ERROR);
});

it("keeps removed transaction actions fenced without overblocking unfenced legacy work", () => {
	const { teamsRoot, sessionsRoot } = makeProject();
	const transactionCatalog = catalogWithRemovedAction();
	const transactionPublisher = makePublisher(teamsRoot, () => transactionCatalog);
	expect(() => assertTask(transactionPublisher, [join(sessionsRoot, "action-child", "late.jsonl")])).toThrow(
		GENERIC_ERROR,
	);

	const legacy = legacyCatalogWithRemovedRun();
	const legacyPublisher = makePublisher(teamsRoot, () => legacy);
	expect(() => assertTask(legacyPublisher, [join(sessionsRoot, "removed-child", "late.jsonl")])).toThrow(GENERIC_ERROR);
	assertTask(legacyPublisher, [join(teamsRoot, "unmanaged-legacy", "future.jsonl")]);
});

it("fails closed on changed root identity, callback scope, root ID, and a stale writer guard", () => {
	const project = makeProject();
	let catalog: unknown = emptyProjectCleanupCatalog("root-current");
	let writable = true;
	const options: CreateTaskReferencePublicationOptions = {
		teamsRoot: project.teamsRoot,
		assertWritable: () => {
			if (!writable) throw new Error("stale scope");
		},
		readCatalog: () => catalog,
		referencePaths,
	};
	const publisher = createTaskReferencePublication(options);
	const originalWritable = options.assertWritable;
	options.assertWritable = () => {};
	expect(() => assertTask(publisher, [join(project.teamsRoot, "safe.json")])).toThrow(GENERIC_ERROR);
	options.assertWritable = originalWritable;

	const replacementExtractor = () => [];
	options.referencePaths = replacementExtractor;
	let committed = false;
	expect(() => assertTask(publisher, [join(project.teamsRoot, "safe.json")], () => (committed = true))).toThrow(
		GENERIC_ERROR,
	);
	expect(committed).toBe(false);
	options.referencePaths = referencePaths;

	catalog = emptyProjectCleanupCatalog("replacement-root-id");
	expect(() => assertTask(publisher, [join(project.teamsRoot, "safe.json")])).toThrow(GENERIC_ERROR);
	catalog = emptyProjectCleanupCatalog("root-current");
	writable = false;
	expect(() => assertTask(publisher, [join(project.teamsRoot, "safe.json")])).toThrow(GENERIC_ERROR);
	writable = true;

	// Replace the captured root directory at its original name with a new inode.
	const backup = join(dirname(project.teamsRoot), "teams-backup");
	rmSync(backup, { recursive: true, force: true });
	renameSync(project.teamsRoot, backup);
	mkdirSync(project.teamsRoot);
	expect(() => assertTask(publisher, [join(project.teamsRoot, "safe.json")])).toThrow(GENERIC_ERROR);
});

it("rejects async callbacks and invalid, dangling, or unresolved reference paths", () => {
	const { base, teamsRoot } = makeProject();
	const catalog = emptyProjectCleanupCatalog("root-current");
	expect(() =>
		createTaskReferencePublication({
			teamsRoot,
			assertWritable: async () => {},
			readCatalog: () => catalog,
			referencePaths,
		}),
	).toThrow(GENERIC_ERROR);
	expect(() => makePublisher(teamsRoot, async () => catalog)).toThrow(GENERIC_ERROR);

	const asyncExtractor = createTaskReferencePublication({
		teamsRoot,
		assertWritable: () => {},
		readCatalog: () => catalog,
		referencePaths: (async () => []) as unknown as (task: Readonly<BoardTask>) => readonly string[],
	});
	expect(() => assertTask(asyncExtractor, [join(teamsRoot, "safe.json")])).toThrow(GENERIC_ERROR);
	for (const invalid of ["relative/path", `${teamsRoot}/${"x".repeat(4096)}`]) {
		const publisher = makePublisher(
			teamsRoot,
			() => catalog,
			() => [invalid],
		);
		expect(() => assertTask(publisher, [])).toThrow(GENERIC_ERROR);
	}
	const deepPath = join(teamsRoot, ...Array.from({ length: 33 }, () => "x"), "target.json");
	const deepPublisher = makePublisher(
		teamsRoot,
		() => catalog,
		() => [deepPath],
	);
	expect(() => assertTask(deepPublisher, [])).toThrow(GENERIC_ERROR);
	const tooManyPaths = makePublisher(
		teamsRoot,
		() => catalog,
		() => Array.from({ length: 8193 }, () => join(teamsRoot, "safe")),
	);
	expect(() => assertTask(tooManyPaths, [])).toThrow(GENERIC_ERROR);

	const dangling = join(base, "dangling-link");
	symlinkSync(join(base, "missing-target"), dangling, "dir");
	const danglingPublisher = makePublisher(
		teamsRoot,
		() => catalog,
		() => [join(dangling, "target.json")],
	);
	expect(() => assertTask(danglingPublisher, [])).toThrow(GENERIC_ERROR);

	const cyclic = join(base, "cyclic-link");
	symlinkSync(cyclic, cyclic, "dir");
	const cyclicPublisher = makePublisher(
		teamsRoot,
		() => catalog,
		() => [join(cyclic, "target.json")],
	);
	expect(() => assertTask(cyclicPublisher, [])).toThrow(GENERIC_ERROR);
});

it("preserves callback receivers and rejects callback replacement after capture", () => {
	const { teamsRoot } = makeProject();
	const receiver = {
		teamsRoot,
		assertWritable() {
			this.calls++;
		},
		readCatalog() {
			return this.catalog;
		},
		referencePaths(task: Readonly<BoardTask>) {
			return referencePaths(task);
		},
		calls: 0,
		catalog: emptyProjectCleanupCatalog("root-current"),
	};
	const publisher = createTaskReferencePublication(receiver);
	assertTask(publisher, [join(teamsRoot, "safe.json")]);
	expect(receiver.calls).toBeGreaterThan(0);

	const mutable = {
		teamsRoot,
		assertWritable: () => {},
		readCatalog: () => emptyProjectCleanupCatalog("root-current"),
		referencePaths,
	};
	const captured = createTaskReferencePublication(mutable);
	mutable.readCatalog = () => emptyProjectCleanupCatalog("replacement-root");
	expect(() => assertTask(captured, [join(teamsRoot, "safe.json")])).toThrow(GENERIC_ERROR);
});
