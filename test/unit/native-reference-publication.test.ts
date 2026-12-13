import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type {
	AgentRegistryEntry,
	ManagedRegistryRowIdentity,
	SubagentRunStore,
} from "../../extension-src/pi-teams/app/run-registry.js";
import {
	type CleanupCollectionActionV1,
	type CleanupRuntimeUnitV1,
	type CleanupSessionLeaseV1,
	emptyProjectCleanupCatalog,
	type ProjectCleanupCatalogV1,
} from "../../extension-src/pi-teams/domain/project-cleanup.js";
import {
	type CreateNativeReferencePublicationVerifierOptions,
	createNativeReferencePublicationVerifier,
} from "../../extension-src/pi-teams/pi/native-reference-publication.js";
import {
	createSubagentRunStore,
	historyFilePath,
	registryFilePath,
} from "../../extension-src/pi-teams/pi/registry-host.js";
import { runStoreLockPath } from "../../extension-src/pi-teams/pi/run-store-lock.js";

const roots: string[] = [];
const SESSION_ID = "sdk-session-current";
const LEASE_ID = "lease-current";
const GENERIC_ERROR = "Native reference publication refused by captured scope.";

afterEach(() => {
	vi.restoreAllMocks();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeProject(): { base: string; cwd: string; teamsRoot: string; sessionsRoot: string } {
	const base = mkdtempSync(join(tmpdir(), "pi-teams-native-reference-publication-"));
	roots.push(base);
	const pi = join(base, ".pi");
	const teamsRoot = join(pi, "teams");
	const sessionsRoot = join(teamsRoot, "sessions");
	mkdirSync(sessionsRoot, { recursive: true });
	const cwd = join(base, "work");
	mkdirSync(cwd);
	return { base, cwd, teamsRoot: realpathSync(teamsRoot), sessionsRoot };
}

function makeLease(overrides: Partial<CleanupSessionLeaseV1> = {}): CleanupSessionLeaseV1 {
	return {
		leaseId: LEASE_ID,
		sessionId: SESSION_ID,
		teamId: "team-current",
		identity: {
			pid: process.pid,
			birthId: "test-process-birth",
			nonce: "11111111-2222-3333-4444-555555555555",
		},
		state: "active",
		createdAt: 1,
		...overrides,
	};
}

function makeUnit(childId: string, overrides: Partial<CleanupRuntimeUnitV1> = {}): CleanupRuntimeUnitV1 {
	return {
		childId,
		leaseId: LEASE_ID,
		sessionId: SESSION_ID,
		teamId: "team-current",
		sessionDirId: `session-${childId}`,
		runIds: [],
		phase: "active",
		runDirRemoved: false,
		sessionDirRemoved: false,
		pins: [],
		updatedAt: 1,
		...overrides,
	};
}

function runDirAction(
	unit: CleanupRuntimeUnitV1,
	state: CleanupCollectionActionV1["state"] = "pending",
): CleanupCollectionActionV1 {
	return {
		actionId: `action-${unit.childId}`,
		kind: "runDir",
		path: `sessions/${unit.childId}`,
		unitIds: [unit.childId],
		expectedIdentity: { dev: "1", ino: "2" },
		trashName: `trash-${unit.childId}`,
		state,
	};
}

function sessionDirAction(unit: CleanupRuntimeUnitV1): CleanupCollectionActionV1 {
	return {
		actionId: `action-session-${unit.childId}`,
		kind: "sessionDir",
		path: `sessions/${unit.sessionDirId}`,
		unitIds: [unit.childId],
		expectedIdentity: { dev: "1", ino: "3" },
		trashName: `trash-session-${unit.childId}`,
		state: "quarantined",
	};
}

function withTransaction(
	catalog: ProjectCleanupCatalogV1,
	units: CleanupRuntimeUnitV1[],
	actions: CleanupCollectionActionV1[],
): ProjectCleanupCatalogV1 {
	const phaseByUnit = new Map<string, "collecting" | "recovery">();
	for (const action of actions) for (const childId of action.unitIds) phaseByUnit.set(childId, "collecting");
	return {
		...catalog,
		units: units.map((unit) => ({ ...unit, phase: phaseByUnit.get(unit.childId) ?? unit.phase })),
		transactions: [
			{
				transactionId: "transaction-one",
				planId: "a".repeat(64),
				trigger: "manual",
				createdAt: 2,
				state: "collecting",
				actions,
			},
		],
	};
}

function registryRow(id: string, overrides: Partial<AgentRegistryEntry> = {}): AgentRegistryEntry {
	return {
		id,
		type: "explore",
		description: id,
		status: "queued",
		backend: "process",
		cwd: "/tmp/project",
		configCwd: "/tmp/project",
		owner: { kind: "conversation", sessionId: SESSION_ID },
		delivery: "none",
		startedAt: 1,
		nativeWriterId: SESSION_ID,
		...overrides,
	};
}

function capturedOptions(
	project: ReturnType<typeof makeProject>,
	readCatalog: () => unknown,
	lease = makeLease(),
	assertWritable: (writerId?: string) => void = () => {},
): CreateNativeReferencePublicationVerifierOptions {
	return {
		teamsRoot: project.teamsRoot,
		sessionId: SESSION_ID,
		leaseId: lease.leaseId,
		leaseIdentity: lease,
		assertWritable,
		readCatalog,
	};
}

function freshCatalog(lease = makeLease()): ProjectCleanupCatalogV1 {
	return {
		...emptyProjectCleanupCatalog("root-native-reference"),
		sessions: [lease],
	};
}

function publish(
	verifier: (input: { source: "registry" | "history"; writerId?: string; entries: readonly unknown[] }) => void,
	entries: readonly unknown[],
	writerId = SESSION_ID,
	source: "registry" | "history" = "registry",
): void {
	verifier({ source, writerId, entries });
}

function expectRefused(operation: () => void): void {
	expect(operation).toThrow(GENERIC_ERROR);
}

function createFactory(
	project: ReturnType<typeof makeProject>,
	catalog: () => unknown,
	lease = makeLease(),
	assertWritable: (writerId?: string) => void = () => {},
): (input: { source: "registry" | "history"; writerId?: string; entries: readonly unknown[] }) => void {
	return createNativeReferencePublicationVerifier(capturedOptions(project, catalog, lease, assertWritable));
}

it("allows publication before a claim and queued rows without private references", () => {
	const project = makeProject();
	const unit = makeUnit("source-child", { sessionDirId: "old-session-dir", runIds: ["old-run"] });
	mkdirSync(join(project.sessionsRoot, unit.childId));
	mkdirSync(join(project.sessionsRoot, unit.sessionDirId));
	const catalog = { ...freshCatalog(), units: [unit] };
	const verifier = createFactory(project, () => catalog);
	const oldSource = registryRow("new-run", {
		sessionFile: join(project.sessionsRoot, unit.sessionDirId, "old.jsonl"),
	});

	publish(verifier, [oldSource]);
	publish(verifier, [registryRow("queued-before-provisioning")]);
});

it("fences a same-ID path retarget after the collecting commit and permanent removed flags", () => {
	const project = makeProject();
	const first = makeUnit("child-first", { runIds: ["same-run"] });
	const second = makeUnit("child-second", { sessionDirId: "session-second" });
	for (const id of [first.childId, first.sessionDirId, second.childId, second.sessionDirId])
		mkdirSync(join(project.sessionsRoot, id), { recursive: true });
	let catalog = { ...freshCatalog(), units: [first, second] };
	const verifier = createFactory(project, () => catalog);
	publish(verifier, [
		registryRow("same-run", { sessionFile: join(project.sessionsRoot, first.childId, "before.jsonl") }),
	]);

	catalog = withTransaction(catalog, [first, second], [runDirAction(first, "removed")]);
	const bytesBeforeClaim = JSON.stringify(catalog);
	const retargeted = registryRow("same-run", {
		sessionFile: join(project.sessionsRoot, second.sessionDirId, "retargeted.jsonl"),
	});
	expectRefused(() => publish(verifier, [retargeted]));
	expectRefused(() =>
		publish(verifier, [
			registryRow("same-run", { sessionFile: join(project.sessionsRoot, first.childId, "late.jsonl") }),
		]),
	);
	expect(JSON.stringify(catalog)).toBe(bytesBeforeClaim);

	const removed = makeUnit("removed-child", {
		runDirRemoved: true,
		phase: "private_collected",
		runIds: ["removed-run"],
	});
	catalog = { ...freshCatalog(), units: [removed] };
	const removedVerifier = createFactory(project, () => catalog);
	expectRefused(() =>
		publish(removedVerifier, [
			registryRow("removed-run", { sessionFile: join(project.sessionsRoot, removed.childId, "late.jsonl") }),
		]),
	);
	const removedSession = makeUnit("removed-session-child", {
		sessionDirId: "removed-session-dir",
		sessionDirRemoved: true,
		phase: "private_collected",
	});
	const sessionVerifier = createFactory(project, () => ({ ...freshCatalog(), units: [removedSession] }));
	expectRefused(() =>
		publish(sessionVerifier, [
			registryRow("removed-session-ref", {
				sessionFile: join(project.sessionsRoot, removedSession.sessionDirId, "late.jsonl"),
			}),
		]),
	);
});

it("resolves physical aliases, fences all roles, and does not fence a retained shared session directory", () => {
	const project = makeProject();
	const unit = makeUnit("alias-owner", { sessionDirId: "shared-source" });
	const unitRun = join(project.sessionsRoot, unit.childId);
	const shared = join(project.sessionsRoot, unit.sessionDirId);
	mkdirSync(unitRun);
	mkdirSync(shared);
	const alias = join(project.sessionsRoot, "incoming-alias");
	symlinkSync(shared, alias, "dir");
	let catalog = withTransaction(freshCatalog(), [unit], [sessionDirAction(unit)]);
	const verifier = createFactory(project, () => catalog);
	expectRefused(() => publish(verifier, [registryRow("alias-new-run", { sessionFile: join(alias, "cold.jsonl") })]));

	const first = makeUnit("sibling-one", { sessionDirId: "shared", runIds: [] });
	const sibling = makeUnit("sibling-two", { sessionDirId: "shared", runIds: [] });
	for (const id of [first.childId, sibling.childId, "shared"]) mkdirSync(join(project.sessionsRoot, id));
	catalog = withTransaction(freshCatalog(), [first, sibling], [runDirAction(first)]);
	const sharedVerifier = createFactory(project, () => catalog);
	publish(sharedVerifier, [
		registryRow("cold-resume", { sessionFile: join(project.sessionsRoot, "shared", "old.jsonl") }),
	]);
	expectRefused(() =>
		publish(sharedVerifier, [
			registryRow("late-run-dir", { sessionFile: join(project.sessionsRoot, first.childId, "late.jsonl") }),
		]),
	);
});

it("keeps a retained session publishable after its sibling run directory is physically removed", () => {
	const project = makeProject();
	const runDir = join(project.sessionsRoot, "collected-sibling");
	const shared = join(project.sessionsRoot, "retained-session");
	mkdirSync(runDir);
	mkdirSync(shared);
	const runStat = lstatSync(runDir);
	const sharedStat = lstatSync(shared);
	const unit = makeUnit("collected-sibling", {
		sessionDirId: "retained-session",
		phase: "private_collected",
		runDirRemoved: true,
		runDirIdentity: { dev: String(runStat.dev), ino: String(runStat.ino) },
		sessionDirIdentity: { dev: String(sharedStat.dev), ino: String(sharedStat.ino) },
	});
	rmSync(runDir, { recursive: true });
	const verifier = createFactory(project, () => ({ ...freshCatalog(), units: [unit] }));
	expect(() =>
		publish(verifier, [registryRow("new-resume", { sessionFile: join(shared, "source.jsonl") })]),
	).not.toThrow();
	expectRefused(() => publish(verifier, [registryRow("resurrect", { resultFile: join(runDir, "result.md") })]));
});

it("allows a cold-resume row to reference an old unit under another lease until that source path is fenced", () => {
	const project = makeProject();
	const oldLease = makeLease({
		leaseId: "lease-old",
		sessionId: "sdk-session-old",
		teamId: "team-old",
		createdAt: 0,
	});
	const source = makeUnit("old-child", {
		leaseId: oldLease.leaseId,
		sessionId: oldLease.sessionId,
		teamId: oldLease.teamId,
		sessionDirId: "old-session-dir",
		runIds: ["old-run"],
	});
	mkdirSync(join(project.sessionsRoot, source.childId));
	mkdirSync(join(project.sessionsRoot, source.sessionDirId));
	let catalog: ProjectCleanupCatalogV1 = {
		...freshCatalog(),
		sessions: [makeLease(), oldLease],
		units: [source],
	};
	const verifier = createFactory(project, () => catalog);
	const resumed = registryRow("new-cold-resume-run", {
		sessionFile: join(project.sessionsRoot, source.sessionDirId, "source.jsonl"),
	});
	publish(verifier, [resumed]);

	catalog = withTransaction(catalog, [source], [sessionDirAction(source)]);
	expectRefused(() => publish(verifier, [resumed]));
});

it("rejects unknown private paths, opaque rows, and a foreign writer without leaking paths or tokens", () => {
	const project = makeProject();
	const verifier = createFactory(project, () => freshCatalog());
	const secretPath = join(project.sessionsRoot, "unindexed-private", "secret-token-value.jsonl");
	const unknown = (): void =>
		publish(verifier, [registryRow("unknown", { sessionFile: secretPath, error: "secret-token-value" })]);
	expectRefused(unknown);
	try {
		unknown();
	} catch (error) {
		expect(String(error)).not.toContain(secretPath);
		expect(String(error)).not.toContain("secret-token-value");
	}
	expectRefused(() =>
		publish(verifier, [{ kind: "incompatible", raw: { token: "secret-token-value" }, reason: "opaque" }]),
	);
	expectRefused(() => publish(verifier, [registryRow("foreign")], "other-sdk-session"));

	const dangling = join(project.sessionsRoot, "dangling-alias");
	symlinkSync(join(project.sessionsRoot, "missing-target"), dangling, "dir");
	expectRefused(() => publish(verifier, [registryRow("unresolvable", { sessionFile: join(dangling, "file.jsonl") })]));

	const ambiguousA = makeUnit("ambiguous-a", { runIds: ["duplicate-run-id"] });
	const ambiguousB = makeUnit("ambiguous-b", { runIds: ["duplicate-run-id"] });
	const ambiguousVerifier = createFactory(project, () => ({ ...freshCatalog(), units: [ambiguousA, ambiguousB] }));
	expectRefused(() =>
		publish(ambiguousVerifier, [
			registryRow("duplicate-run-id", {
				sessionFile: join(project.sessionsRoot, ambiguousA.childId, "ambiguous.jsonl"),
			}),
		]),
	);
});

it("requires exact root and lease bindings and rechecks the captured writable scope", () => {
	const project = makeProject();
	let catalog = freshCatalog();
	const verifier = createFactory(project, () => catalog);
	catalog = { ...catalog, rootId: "replacement-root" };
	expectRefused(() => publish(verifier, [registryRow("root-changed")]));

	catalog = freshCatalog();
	const leaseVerifier = createFactory(project, () => catalog);
	const leaseReplaced = makeLease({ createdAt: 2 });
	catalog = { ...catalog, sessions: [leaseReplaced] };
	expectRefused(() => publish(leaseVerifier, [registryRow("lease-changed")]));

	let writable = true;
	const scopedVerifier = createFactory(
		project,
		() => freshCatalog(),
		makeLease(),
		() => {
			if (!writable) throw new Error("private scope credential must not escape");
		},
	);
	writable = false;
	const failure = (): void => publish(scopedVerifier, [registryRow("stale-scope")]);
	expectRefused(failure);
	try {
		failure();
	} catch (error) {
		expect(String(error)).not.toContain("private scope credential");
		expect(String(error)).not.toContain(project.teamsRoot);
	}
});

it.each(["reader", "scope"] as const)(
	"refuses rejected async %s ports without an unhandled rejection",
	async (port) => {
		const project = makeProject();
		const options = capturedOptions(project, () => freshCatalog());
		if (port === "reader")
			options.readCatalog = async () => {
				throw new Error("async catalog failed");
			};
		else
			options.assertWritable = async () => {
				throw new Error("async scope failed");
			};
		expect(() => createNativeReferencePublicationVerifier(options)).toThrow(GENERIC_ERROR);
		await new Promise<void>((resolve) => setImmediate(resolve));
	},
);

it("captures callback identities and rejects replacement of the canonical teams root", () => {
	const project = makeProject();
	const catalog = freshCatalog();
	const firstReader = vi.fn(() => catalog);
	const replacementReader = vi.fn(() => ({ invalid: true }));
	const firstWritable = vi.fn();
	const replacementWritable = vi.fn(() => {
		throw new Error("replacement credential");
	});
	const mutableOptions = capturedOptions(project, firstReader, makeLease(), firstWritable);
	const verifier = createNativeReferencePublicationVerifier(mutableOptions);
	expect(() =>
		createNativeReferencePublicationVerifier(capturedOptions(project, () => Promise.resolve(catalog))),
	).toThrow(GENERIC_ERROR);
	mutableOptions.readCatalog = replacementReader;
	mutableOptions.assertWritable = replacementWritable;
	publish(verifier, [registryRow("captured-identities")]);
	expect(firstReader).toHaveBeenCalledTimes(2);
	expect(replacementReader).not.toHaveBeenCalled();
	expect(firstWritable).toHaveBeenCalledTimes(2);
	expect(firstWritable).toHaveBeenCalledWith(SESSION_ID);
	expect(replacementWritable).not.toHaveBeenCalled();

	const replacement = project.teamsRoot;
	// Keep the original inode allocated while creating a different directory at the captured name.
	const renamed = `${replacement}-held`;
	renameSync(replacement, renamed);
	mkdirSync(replacement, { recursive: true });
	expectRefused(() => publish(verifier, [registryRow("root-replaced")]));
});

it("checks every explicit native path field against the fenced physical session tree", () => {
	const project = makeProject();
	const unit = makeUnit("field-source", { sessionDirId: "field-session-dir" });
	const privatePath = join(project.sessionsRoot, unit.sessionDirId, "nested");
	mkdirSync(privatePath, { recursive: true });
	const verifier = createFactory(project, () => withTransaction(freshCatalog(), [unit], [sessionDirAction(unit)]));
	const childId = "field-child";
	const handle = {
		kind: "process" as const,
		childId,
		socketPath: "/tmp/unused.sock",
		token: "not-a-path",
		runDir: "/tmp/unused-run",
		launcher: { kind: "headless" as const, childId },
	};
	const paths: Partial<AgentRegistryEntry>[] = [
		{ sessionFile: privatePath },
		{ resultFile: privatePath },
		{ handle: { ...handle, runDir: privatePath } },
		{ handle: { ...handle, socketPath: privatePath } },
		{ handle: { ...handle, sessionFile: privatePath } },
		{ handle: { ...handle, launcher: { ...handle.launcher, socketPath: privatePath } } },
		{
			handle: {
				...handle,
				viewer: { kind: "tmux", childId: `${childId}-viewer`, socketPath: privatePath },
			},
		},
		{
			handle: {
				...handle,
				preChild: {
					version: 1,
					context: { childId, runId: "field-run", runDir: privatePath, sessionDir: privatePath },
					launchInvoked: false,
					observationRequired: false,
				},
			},
		},
		{ worktree: { baseRepo: privatePath, path: privatePath, checkoutRoot: privatePath } },
		{
			worktreeResult: {
				path: privatePath,
				branch: "fixture",
				hasChanges: false,
				baseSha: "base",
				commitSha: "head",
				commits: [],
			},
		},
	];
	for (const [index, pathsForRow] of paths.entries()) {
		expectRefused(() => publish(verifier, [registryRow(`field-${index}`, pathsForRow)]));
	}
});

it("does not infer death or expiry from unit age, phase, or an opaque native token", () => {
	const project = makeProject();
	const aged = makeUnit("aged-child", {
		phase: "shutdown_ready",
		sessionDirId: "aged-session-dir",
		debugRetentionUntil: 0,
		updatedAt: 0,
	});
	mkdirSync(join(project.sessionsRoot, aged.childId));
	mkdirSync(join(project.sessionsRoot, aged.sessionDirId));
	const verifier = createFactory(project, () => ({ ...freshCatalog(), units: [aged] }));
	const row = registryRow("aged-but-not-fenced", {
		handle: {
			kind: "process",
			childId: "aged-child",
			socketPath: join(project.sessionsRoot, aged.childId, "child.sock"),
			token: "opaque-expired-token",
			runDir: join(project.sessionsRoot, aged.childId),
			launcher: { kind: "headless", childId: "aged-child", pid: 42 },
		},
	});
	publish(verifier, [row]);
});

it("checks history references and rejects a source path fenced by its physical session directory", () => {
	const project = makeProject();
	const unit = makeUnit("history-source", { sessionDirId: "history-session-dir" });
	mkdirSync(join(project.sessionsRoot, unit.childId));
	mkdirSync(join(project.sessionsRoot, unit.sessionDirId));
	let catalog: ProjectCleanupCatalogV1 = { ...freshCatalog(), units: [unit] };
	const verifier = createFactory(project, () => catalog);
	const history = registryRow("history-new-run", {
		status: "completed",
		completedAt: 2,
		sessionFile: join(project.sessionsRoot, unit.sessionDirId, "history.jsonl"),
	});
	publish(verifier, [history], SESSION_ID, "history");
	catalog = withTransaction(catalog, [unit], [sessionDirAction(unit)]);
	expectRefused(() => publish(verifier, [history], SESSION_ID, "history"));
});

it("runs inside createSubagentRunStore's existing gate and leaves rejected registry bytes unchanged", () => {
	const project = makeProject();
	const unit = makeUnit("integrated-child", { runIds: ["integrated-run"] });
	mkdirSync(join(project.sessionsRoot, unit.childId));
	mkdirSync(join(project.sessionsRoot, unit.sessionDirId));
	let catalog = { ...freshCatalog(), units: [unit] };
	const policy = createFactory(project, () => catalog);
	const verifier = vi.fn((input: Parameters<typeof policy>[0]) => {
		expect(existsSync(runStoreLockPath(project.teamsRoot))).toBe(true);
		policy(input);
	});
	const store: SubagentRunStore = createSubagentRunStore(project.cwd, {
		assertWritable(writerId) {
			expect(writerId).toBe(SESSION_ID);
		},
		assertReferencePublication: verifier,
	});
	const row = registryRow("integrated-run", {
		sessionFile: join(project.sessionsRoot, unit.sessionDirId, "history.jsonl"),
	});
	const managed: ManagedRegistryRowIdentity[] = [{ id: row.id, owner: row.owner }];
	if (!store.writeOwnedRegistry) throw new Error("strict native registry writer unavailable");
	store.writeOwnedRegistry(SESSION_ID, [row], managed);
	const registryBefore = readFileSync(registryFilePath(project.cwd), "utf8");
	const historyBefore = existsSync(historyFilePath(project.cwd))
		? readFileSync(historyFilePath(project.cwd), "utf8")
		: undefined;

	catalog = withTransaction(catalog, [unit], [runDirAction(unit)]);
	const lateRow = {
		...row,
		handle: {
			kind: "process" as const,
			childId: unit.childId,
			socketPath: join(project.sessionsRoot, unit.childId, "child.sock"),
			token: "integration-token",
			runDir: join(project.sessionsRoot, unit.childId),
			launcher: { kind: "headless" as const, childId: unit.childId, pid: 42 },
		},
	};
	const lateManaged: ManagedRegistryRowIdentity[] = [{ id: lateRow.id, owner: lateRow.owner }];
	expectRefused(() => store.writeOwnedRegistry?.(SESSION_ID, [lateRow], lateManaged));
	expect(readFileSync(registryFilePath(project.cwd), "utf8")).toBe(registryBefore);
	expect(
		existsSync(historyFilePath(project.cwd)) ? readFileSync(historyFilePath(project.cwd), "utf8") : undefined,
	).toBe(historyBefore);
	expect(verifier).toHaveBeenCalledTimes(2);
	expect(existsSync(runStoreLockPath(project.teamsRoot))).toBe(false);
});

it("refuses references to missing targets without identities while keeping queued rows usable", () => {
	const project = makeProject();
	const unit = makeUnit("not-provisioned");
	const verifier = createFactory(project, () => ({ ...freshCatalog(), units: [unit] }));
	publish(verifier, [registryRow("queued")]);
	expectRefused(() =>
		publish(verifier, [
			registryRow("private-too-soon", { sessionFile: join(project.sessionsRoot, unit.childId, "session.jsonl") }),
		]),
	);
});
it("rejects distinct generated targets that physically alias one another", () => {
	const project = makeProject();
	const first = makeUnit("physical-one");
	const second = makeUnit("physical-two");
	mkdirSync(join(project.sessionsRoot, first.childId));
	symlinkSync(join(project.sessionsRoot, first.childId), join(project.sessionsRoot, second.childId), "dir");
	const verifier = createFactory(project, () => ({ ...freshCatalog(), units: [first, second] }));
	expectRefused(() =>
		publish(verifier, [
			registryRow("ambiguous-physical", { sessionFile: join(project.sessionsRoot, first.childId, "session.jsonl") }),
		]),
	);
});
it("retains observed removed roles and durable path names across verifier recreation and flag reset", () => {
	const project = makeProject();
	const unit = makeUnit("pruned-owner");
	mkdirSync(join(project.sessionsRoot, unit.childId));
	let catalog = { ...freshCatalog(), units: [unit] };
	const first = createFactory(project, () => catalog);
	const second = createFactory(project, () => catalog);
	catalog = {
		...catalog,
		pathFences: [`sessions/${unit.childId}`],
		units: [{ ...unit, runDirRemoved: true, sessionDirRemoved: true }],
	};
	const pointer = registryRow("new-reference", {
		sessionFile: join(project.sessionsRoot, unit.childId, "session.jsonl"),
	});
	expectRefused(() => publish(first, [pointer]));
	expectRefused(() => publish(second, [pointer]));
	catalog = JSON.parse(
		JSON.stringify({ ...catalog, units: [{ ...unit, runDirRemoved: false, sessionDirRemoved: false }] }),
	) as typeof catalog;
	for (const verifier of [first, second, createFactory(project, () => catalog)])
		expectRefused(() => publish(verifier, [pointer]));
	catalog = { ...catalog, units: [] };
	expectRefused(() =>
		publish(
			createFactory(project, () => catalog),
			[pointer],
		),
	);
	catalog = { ...catalog, units: [unit], pathFences: [] };
	expectRefused(() => publish(first, [pointer]));
});
it("does not turn incomplete legacy history into full private publication authority", () => {
	const project = makeProject();
	const unit = makeUnit("legacy-private");
	mkdirSync(join(project.sessionsRoot, unit.childId));
	const verifier = createFactory(project, () => ({
		...freshCatalog(),
		units: [unit],
		pathFenceHistoryComplete: false,
	}));
	publish(verifier, [registryRow("queued-legacy")]);
	expectRefused(() =>
		publish(verifier, [
			registryRow("legacy-private-ref", { sessionFile: join(project.sessionsRoot, unit.childId, "session.jsonl") }),
		]),
	);
});

it("fences case-equivalent recreated names even on a case-sensitive test filesystem", () => {
	const project = makeProject();
	const unit = makeUnit("Worker");
	mkdirSync(join(project.sessionsRoot, unit.childId));
	const catalog = { ...freshCatalog(), units: [unit], pathFences: ["sessions/worker"] };
	const verifier = createFactory(project, () => catalog);
	expectRefused(() =>
		publish(verifier, [
			registryRow("case-recreated", { sessionFile: join(project.sessionsRoot, "Worker", "session.jsonl") }),
		]),
	);
});

for (const name of ["Key", "Key"]) {
	it(`does not associate a physically distinct unregistered ${name} directory with key`, (context) => {
		const project = makeProject();
		const unit = makeUnit("key");
		mkdirSync(join(project.sessionsRoot, unit.childId));
		const other = join(project.sessionsRoot, name);
		if (existsSync(other)) return context.skip();
		mkdirSync(other);
		const verifier = createFactory(project, () => ({ ...freshCatalog(), units: [unit] }));
		expectRefused(() =>
			publish(verifier, [registryRow("unregistered-case-path", { sessionFile: join(other, "session.jsonl") })]),
		);
	});
}
