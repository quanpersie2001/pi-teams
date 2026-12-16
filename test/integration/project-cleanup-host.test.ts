import { randomUUID } from "node:crypto";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	type CleanupReferenceEvidence,
	ProjectCleanupService,
} from "../../extension-src/pi-teams/app/project-cleanup-service.js";
import {
	type CleanupDisposalReceiptV1,
	type CleanupHostIdentity,
	type CleanupOwnerProof,
	type CleanupRuntimeUnitV1,
	emptyProjectCleanupCatalog,
	type ProjectCleanupCatalogV1,
} from "../../extension-src/pi-teams/domain/project-cleanup.js";
import {
	ProjectCleanupHostAdapter,
	type ProjectCleanupHostOptions,
} from "../../extension-src/pi-teams/pi/cleanup-host.js";
import { runStoreLockPath, withRunStoreLock } from "../../extension-src/pi-teams/pi/run-store-lock.js";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(options: Partial<ProjectCleanupHostOptions> = {}) {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "project-cleanup-host-")));
	roots.push(cwd);
	mkdirSync(join(cwd, ".pi"), { mode: 0o700 });
	const identity: CleanupHostIdentity = { pid: process.pid, birthId: "fixture-birth", nonce: randomUUID() };
	const host = new ProjectCleanupHostAdapter({
		configCwd: cwd,
		getLockIdentity: () => identity,
		isReparsePoint: (_path, stats) => stats.isSymbolicLink(),
		...options,
	});
	return { cwd, host, identity };
}

it("round trips optional host scope through the strict catalog identity", async () => {
	const { host, identity } = fixture();
	const scoped = { ...identity, hostId: "a".repeat(64) };
	await host.transact((catalog) => {
		catalog.sessions.push({
			leaseId: "scoped-lease",
			sessionId: "session",
			teamId: "team",
			identity: scoped,
			state: "active",
			createdAt: 1,
		});
		return { value: undefined, changed: true };
	});
	expect((await host.readCatalog()).sessions[0]?.identity).toEqual(scoped);
});

it("preserves lock host scope for the stale-owner proof callback", async () => {
	const stale = { pid: 999_999, birthId: "old-birth", nonce: randomUUID(), hostId: "a".repeat(64) };
	const { cwd, host } = fixture({ getLockIdentity: () => stale });
	await host.acquireLock();
	const observed: CleanupHostIdentity[] = [];
	const contender = new ProjectCleanupHostAdapter({
		configCwd: cwd,
		getLockIdentity: () => ({ ...stale, pid: process.pid, nonce: randomUUID() }),
		proveLockOwner: async (identity) => {
			observed.push(identity);
			return identity.hostId === stale.hostId ? "dead" : "unknown";
		},
	});
	const acquired = await contender.acquireLock();
	expect(observed).toEqual([stale, stale]);
	expect(await contender.releaseLock(acquired)).toBe(true);
});

async function ownedAction(host: ProjectCleanupHostAdapter) {
	await host.transact(() => ({ value: undefined }));
	const childId = "fixture-child";
	const source = join(host.root, "sessions", childId);
	mkdirSync(source, { recursive: true, mode: 0o700 });
	writeFileSync(join(source, "private.log"), "private runtime data");
	const inspected = await host.inspectDirectory({ kind: "runDir", childId });
	if (!inspected) throw new Error("Missing fixture directory");
	const transactionId = "transaction-1";
	const actionId = "action-1";
	const trashName = `quarantine-${randomUUID()}`;
	await host.transact((catalog) => {
		catalog.sessions.push({
			leaseId: "lease-1",
			sessionId: "session-1",
			teamId: "team-1",
			identity: { pid: process.pid, birthId: "fixture-birth", nonce: randomUUID() },
			state: "ended",
			createdAt: 1,
		});
		catalog.units.push({
			childId,
			leaseId: "lease-1",
			sessionId: "session-1",
			teamId: "team-1",
			sessionDirId: childId,
			runIds: ["run-1"],
			phase: "collecting",
			runDirRemoved: false,
			sessionDirRemoved: false,
			runDirIdentity: inspected.identity,
			sessionDirIdentity: inspected.identity,
			pins: [],
			updatedAt: 1,
		});
		catalog.transactions.push({
			transactionId,
			planId: "a".repeat(64),
			trigger: "manual",
			createdAt: 1,
			state: "collecting",
			actions: [
				{
					actionId,
					kind: "runDir",
					path: `sessions/${childId}`,
					unitIds: [childId],
					expectedIdentity: inspected.identity,
					trashName,
					state: "pending",
				},
			],
		});
		return { value: undefined, changed: true };
	});
	return { source, transactionId, actionId, trash: join(host.gcDirectory, "trash", trashName) };
}

function linkDirectory(target: string, path: string): void {
	symlinkSync(target, path, process.platform === "win32" ? "junction" : "dir");
}

async function prepareEligibleService(historyComplete = true, seedV1 = false) {
	const state = fixture();
	if (historyComplete) {
		await state.host.transact(() => ({ value: undefined }));
	} else if (seedV1) {
		mkdirSync(state.host.root, { recursive: true, mode: 0o700 });
		mkdirSync(state.host.gcDirectory, { recursive: true, mode: 0o700 });
		const legacy = emptyProjectCleanupCatalog("legacy-root") as unknown as Record<string, unknown>;
		legacy.version = 1;
		delete legacy.pathFences;
		delete legacy.pathFenceHistoryComplete;
		writeFileSync(join(state.host.gcDirectory, "catalog.v1.json"), `${JSON.stringify(legacy)}\n`, { mode: 0o600 });
	}
	mkdirSync(join(state.host.root, "sessions", "worker"), { recursive: true, mode: 0o700 });
	mkdirSync(join(state.host.root, "sessions", "resume"), { recursive: true, mode: 0o700 });
	writeFileSync(join(state.host.root, "sessions", "worker", "runtime.log"), "private");
	writeFileSync(join(state.host.root, "sessions", "resume", "session.jsonl"), "cold resume");
	let references: CleanupReferenceEvidence = {
		runDir: "clear",
		sessionDir: "clear",
		outputs: "handed_off",
	};
	const observations = { finalProofUnderStoreLock: false };
	const service = new ProjectCleanupService({
		host: state.host,
		now: () => 1,
		evidence: {
			proveSessionOwner: async () => "live",
			proveResourceDisposed: async () => "disposed",
			readReferences: async () => structuredClone(references),
			readReferencesSync: () => {
				observations.finalProofUnderStoreLock ||= existsSync(runStoreLockPath(state.host.root));
				return structuredClone(references);
			},
		},
	});
	const leaseId = await service.registerSession({
		sessionId: "session",
		teamId: "team",
		identity: state.identity,
	});
	await service.registerUnit({
		leaseId,
		teamId: "team",
		childId: "worker",
		membershipId: "member-worker",
		sessionDirId: "resume",
		runId: "run-worker",
	});
	await service.markUnitActive(leaseId, "worker");
	await service.recordRunIndexClosure(
		leaseId,
		"worker",
		{
			sessionId: "session",
			teamId: "team",
			sessionDirId: "resume",
			membershipId: "member-worker",
			originalRunId: "run-worker",
		},
		{ state: "complete", runIds: ["run-worker"], closedAt: 1 },
	);
	await service.markShutdownReady(leaseId, "worker");
	return {
		...state,
		service,
		leaseId,
		observations,
		setReferences(value: CleanupReferenceEvidence) {
			references = value;
		},
	};
}

describe("project cleanup filesystem adapter", () => {
	it("keeps a dry catalog read and legacy listing read-only", async () => {
		const { host } = fixture();
		expect(existsSync(host.root)).toBe(false);
		const first = await host.readCatalog();
		expect(await host.readCatalog()).toEqual(first);
		expect(await host.scanLegacy(new Set(), 64)).toEqual({ candidates: [], truncated: false });
		expect(existsSync(host.root)).toBe(false);
	});

	it("proves complete history only when this host creates and initializes the teams root", async () => {
		const { host } = fixture();
		expect(existsSync(host.root)).toBe(false);
		await host.transact(() => ({ value: undefined }));
		const catalog = await host.readCatalog();
		expect(existsSync(host.root)).toBe(true);
		expect(catalog.version).toBe(2);
		expect(catalog.pathFenceHistoryComplete).toBe(true);
		expect(catalog.pathFences).toEqual([]);
	});

	it("cannot reuse fresh bootstrap authority after its catalog disappears", async () => {
		const { host } = fixture();
		await host.transact(() => ({ value: undefined }));
		expect((await host.readCatalog()).pathFenceHistoryComplete).toBe(true);
		rmSync(join(host.gcDirectory, "catalog.v1.json"));
		await host.transact(() => ({ value: undefined, changed: true }));
		expect((await host.readCatalog()).pathFenceHistoryComplete).toBe(false);
	});

	it("keeps V1 and missing-catalog legacy roots operational but blocks collection", async () => {
		for (const seedV1 of [false, true]) {
			const state = await prepareEligibleService(false, seedV1);
			const before = await state.host.readCatalog();
			expect(before.pathFenceHistoryComplete).toBe(false);
			expect(before.sessions).toHaveLength(1);
			expect(before.units).toHaveLength(1);
			const report = await state.service.collect({
				trigger: "teammate_shutdown",
				mode: "apply",
				target: { leaseId: state.leaseId, membershipId: "member-worker" },
			});
			expect(report.actions).toEqual([]);
			expect(report.blockers).toContainEqual({ reason: "path-fence-history-incomplete" });
			expect(existsSync(join(state.host.root, "sessions", "worker", "runtime.log"))).toBe(true);
			expect(existsSync(join(state.host.root, "sessions", "resume", "session.jsonl"))).toBe(true);
			expect((await state.host.readCatalog()).transactions).toEqual([]);
		}
	});

	it("serializes concurrent host transactions and writes owner-only metadata", async () => {
		const { cwd, host, identity } = fixture();
		const other = new ProjectCleanupHostAdapter({
			configCwd: cwd,
			getLockIdentity: () => identity,
			isReparsePoint: (_path, stats) => stats.isSymbolicLink(),
		});
		await Promise.all(
			[host, other].map((adapter, index) =>
				adapter.transact((catalog) => {
					catalog.sessions.push({
						leaseId: `lease-${index}`,
						sessionId: `session-${index}`,
						teamId: `team-${index}`,
						identity,
						state: "active",
						createdAt: 1,
					});
					return { value: undefined, changed: true };
				}),
			),
		);
		const catalog = await host.readCatalog();
		expect(catalog.sessions).toHaveLength(2);
		expect(catalog.generation).toBe(2);
		if (process.platform !== "win32") {
			expect(statSync(host.gcDirectory).mode & 0o777).toBe(0o700);
			expect(statSync(join(host.gcDirectory, "catalog.v1.json")).mode & 0o777).toBe(0o600);
		}
	});

	it("observes a publication that wins the shared gate after planning and leaves no collecting claim", async () => {
		const { host, service, leaseId, observations, setReferences } = await prepareEligibleService();
		const scanLegacy = host.scanLegacy.bind(host);
		const scanReached = Promise.withResolvers<void>();
		const continueScan = Promise.withResolvers<void>();
		let pauseOnce = true;
		host.scanLegacy = async (knownPaths, limit) => {
			const result = await scanLegacy(knownPaths, limit);
			if (pauseOnce) {
				pauseOnce = false;
				scanReached.resolve();
				await continueScan.promise;
			}
			return result;
		};
		let executeCount = 0;
		const executeAction = host.executeAction.bind(host);
		host.executeAction = async (transactionId, actionId) => {
			executeCount++;
			await executeAction(transactionId, actionId);
		};

		const applying = service.collect({
			trigger: "teammate_shutdown",
			mode: "apply",
			target: { leaseId, membershipId: "member-worker" },
		});
		await scanReached.promise;
		withRunStoreLock(host.root, () => {
			setReferences({ runDir: "referenced", sessionDir: "clear", outputs: "handed_off" });
		});
		continueScan.resolve();
		await expect(applying).rejects.toThrow(/Final runDir reference evidence blocks/);

		const catalog = await host.readCatalog();
		expect(observations.finalProofUnderStoreLock).toBe(true);
		expect(catalog.transactions).toEqual([]);
		expect(catalog.units[0]?.phase).toBe("shutdown_ready");
		expect(catalog.units[0]?.runIndexReceipt?.state).toBe("complete");
		expect(executeCount).toBe(0);
	});

	it("holds the shared run-store gate through final proof and durable collecting commit", async () => {
		const { host, service, leaseId, observations } = await prepareEligibleService();
		const internal = host as unknown as { writeCatalog: (catalog: ProjectCleanupCatalogV1) => void };
		const writeCatalog = internal.writeCatalog.bind(host);
		let durableFenceCommittedUnderGate = false;
		internal.writeCatalog = (catalog) => {
			writeCatalog(catalog);
			if (
				catalog.units.some((unit) => unit.phase === "collecting") &&
				catalog.transactions.some((transaction) => transaction.state === "collecting")
			) {
				const persisted = JSON.parse(readFileSync(join(host.gcDirectory, "catalog.v1.json"), "utf8")) as
					| ProjectCleanupCatalogV1
					| undefined;
				durableFenceCommittedUnderGate ||=
					persisted !== undefined &&
					existsSync(runStoreLockPath(host.root)) &&
					persisted.units.some((unit) => unit.phase === "collecting") &&
					persisted.transactions.some((transaction) => transaction.state === "collecting");
			}
		};
		let executeCount = 0;
		let executeUnderStoreLock = false;
		const executeAction = host.executeAction.bind(host);
		host.executeAction = async (transactionId, actionId) => {
			executeCount++;
			executeUnderStoreLock ||= existsSync(runStoreLockPath(host.root));
			await executeAction(transactionId, actionId);
		};

		const report = await service.collect({
			trigger: "teammate_shutdown",
			mode: "apply",
			target: { leaseId, membershipId: "member-worker" },
		});
		expect(observations.finalProofUnderStoreLock).toBe(true);
		expect(durableFenceCommittedUnderGate).toBe(true);
		expect(executeUnderStoreLock).toBe(false);
		expect(executeCount).toBe(report.actions.length);
		expect(report.actions.length).toBe(2);
	});

	it("persists prune fences across host restart and refuses path reuse or fence removal", async () => {
		const state = await prepareEligibleService();
		await state.service.collect({
			trigger: "teammate_shutdown",
			mode: "apply",
			target: { leaseId: state.leaseId, membershipId: "member-worker" },
		});
		const committed = await state.host.readCatalog();
		expect(committed.units).toEqual([]);
		expect(committed.transactions).toEqual([]);
		expect(committed.pathFences).toEqual(["sessions/resume", "sessions/worker"]);

		mkdirSync(join(state.host.root, "sessions", "worker"), { recursive: true, mode: 0o700 });
		mkdirSync(join(state.host.root, "sessions", "resume"), { recursive: true, mode: 0o700 });
		const restarted = new ProjectCleanupHostAdapter({
			configCwd: state.cwd,
			getLockIdentity: () => state.identity,
			isReparsePoint: (_path, stats) => stats.isSymbolicLink(),
		});
		const snapshot = restarted.readCatalogSnapshotSync() as { pathFences: string[] };
		snapshot.pathFences.push("sessions/uncommitted");
		const afterRestart = await restarted.readCatalog();
		expect(afterRestart.pathFences).toEqual(committed.pathFences);
		const service = new ProjectCleanupService({ host: restarted });
		await expect(service.registerUnit({ leaseId: state.leaseId, teamId: "team", childId: "worker" })).rejects.toThrow(
			/permanently fenced/,
		);
		await expect(
			service.registerUnit({ leaseId: state.leaseId, teamId: "team", childId: "replacement", sessionDirId: "resume" }),
		).rejects.toThrow(/permanently fenced/);
		await expect(
			restarted.transact((catalog) => {
				catalog.pathFences = [];
				return { value: undefined, changed: true };
			}),
		).rejects.toThrow(/cannot remove fences/);
		expect((await restarted.readCatalog()).pathFences).toEqual(committed.pathFences);
	});

	it("persists a strictly validated run- and membership-bound disposal receipt", async () => {
		const { host, identity } = fixture();
		const receipt: CleanupDisposalReceiptV1 = {
			kind: "verified-process-disposal",
			runId: "run-1",
			membershipId: "member-1",
			verifiedAt: 1,
		};
		await host.transact((catalog) => {
			catalog.sessions.push({
				leaseId: "lease-1",
				sessionId: "session-1",
				teamId: "team-1",
				identity,
				state: "active",
				createdAt: 1,
			});
			catalog.units.push({
				childId: "child-1",
				leaseId: "lease-1",
				sessionId: "session-1",
				teamId: "team-1",
				membershipId: "member-1",
				sessionDirId: "child-1",
				runIds: ["run-1"],
				phase: "active",
				runDirRemoved: false,
				sessionDirRemoved: false,
				pins: [],
				updatedAt: 1,
				disposalReceipt: receipt,
			});
			return { value: undefined, changed: true };
		});
		expect((await host.readCatalog()).units[0]?.disposalReceipt).toEqual(receipt);
	});

	it("does not rewrite corrupt/newer catalogs", async () => {
		const { host } = fixture();
		await host.transact(() => ({ value: undefined, changed: true }));
		const file = join(host.gcDirectory, "catalog.v1.json");
		const content = '{"version":99}';
		writeFileSync(file, content, { mode: 0o600 });
		await expect(host.readCatalog()).rejects.toThrow(/Invalid or unsupported/);
		await expect(host.transact(() => ({ value: undefined, changed: true }))).rejects.toThrow();
		expect(readFileSync(file, "utf8")).toBe(content);
	});

	it("compares lock ownership and keeps unknown owners protected", async () => {
		const { host } = fixture({ lockWaitMs: 0 });
		const lock = await host.acquireLock();
		expect(await host.releaseLock({ ...lock, token: randomUUID() })).toBe(false);
		await expect(host.acquireLock()).rejects.toThrow(/busy or its owner is unknown/);
		expect(await host.releaseLock(lock)).toBe(true);
	});

	it.each([
		["PID", { pid: 0 }],
		["birth identity", { birthId: "b".repeat(513) }],
		["nonce", { nonce: "not-a-valid-lock-nonce" }],
	] as const)("rejects malformed lock %s before creating storage", async (_field, changes) => {
		const validIdentity: CleanupHostIdentity = {
			pid: process.pid,
			birthId: "fixture-birth",
			nonce: randomUUID(),
		};
		const malformedIdentity = { ...validIdentity, ...changes };
		const { host } = fixture({ getLockIdentity: () => malformedIdentity });
		await expect(host.acquireLock()).rejects.toThrow(/verified host process identity/);
		expect(existsSync(host.gcDirectory)).toBe(false);
		let called = false;
		await expect(
			host.transact(() => {
				called = true;
				return { value: undefined };
			}),
		).rejects.toThrow(/verified host process identity/);
		expect(called).toBe(false);
		expect(existsSync(host.root)).toBe(false);
		expect(existsSync(host.gcDirectory)).toBe(false);
	});

	it("bounds a stalled identity probe without treating it as dead", async () => {
		const { host } = fixture({
			lockWaitMs: 20,
			proveLockOwner: () => new Promise<CleanupOwnerProof>(() => {}),
		});
		const lock = await host.acquireLock();
		const started = performance.now();
		await expect(host.acquireLock()).rejects.toThrow(/busy or its owner is unknown/);
		expect(performance.now() - started).toBeLessThan(1_000);
		expect(await host.releaseLock(lock)).toBe(true);
	});

	it("reclaims only a positively dead lock and leaves the replacement owner intact", async () => {
		const { cwd, host, identity } = fixture();
		const oldLock = await host.acquireLock();
		const replacement = new ProjectCleanupHostAdapter({
			configCwd: cwd,
			getLockIdentity: () => ({ ...identity, nonce: randomUUID() }),
			proveLockOwner: async () => "dead",
			isReparsePoint: (_path, stats) => stats.isSymbolicLink(),
		});
		const newLock = await replacement.acquireLock();
		expect(await host.releaseLock(oldLock)).toBe(false);
		expect(await replacement.releaseLock(newLock)).toBe(true);
	});

	it("reports bounded legacy directories without adopting or deleting them", async () => {
		const { host } = fixture();
		const sessions = join(host.root, "sessions");
		mkdirSync(join(sessions, "legacy-a"), { recursive: true });
		mkdirSync(join(sessions, "legacy-b"));
		const report = await host.scanLegacy(new Set(), 1);
		expect(report.candidates).toHaveLength(1);
		expect(report.truncated).toBe(true);
		expect(readdirSync(sessions)).toHaveLength(2);
		expect(existsSync(host.gcDirectory)).toBe(false);
	});

	it("deletes only an exact persisted action, preserving task artifacts", async () => {
		const { host } = fixture();
		const action = await ownedAction(host);
		const tasks = join(host.root, "t", "team-1", "tasks");
		mkdirSync(tasks, { recursive: true });
		writeFileSync(join(tasks, "output.md"), "workflow-owned output");
		await expect(host.executeAction("unknown", "unknown")).rejects.toThrow(/Unknown/);
		await host.executeAction(action.transactionId, action.actionId);
		await host.executeAction(action.transactionId, action.actionId);
		expect(existsSync(action.source)).toBe(false);
		expect(existsSync(action.trash)).toBe(false);
		expect(readFileSync(join(tasks, "output.md"), "utf8")).toBe("workflow-owned output");
		expect((await host.readCatalog()).transactions[0]?.actions[0]?.state).toBe("removed");
	});

	it("rejects directory replacement without deleting either incarnation", async () => {
		const { host } = fixture();
		const action = await ownedAction(host);
		renameSync(action.source, `${action.source}-old`);
		mkdirSync(action.source);
		writeFileSync(join(action.source, "replacement.md"), "new incarnation");
		await expect(host.executeAction(action.transactionId, action.actionId)).rejects.toThrow(/identity changed/);
		expect(readFileSync(join(action.source, "replacement.md"), "utf8")).toBe("new incarnation");
		expect(readFileSync(join(`${action.source}-old`, "private.log"), "utf8")).toBe("private runtime data");
	});

	it("refuses nested links and preserves files outside the managed tree", async () => {
		const { cwd, host } = fixture();
		const action = await ownedAction(host);
		const outside = join(cwd, "outside");
		mkdirSync(outside);
		writeFileSync(join(outside, "important.md"), "untouched");
		linkDirectory(outside, join(action.source, "escape"));
		await expect(host.inspectDirectory({ kind: "runDir", childId: "fixture-child" })).rejects.toThrow(
			/Symlink|reparse/,
		);
		await expect(host.executeAction(action.transactionId, action.actionId)).rejects.toThrow(/Symlink|reparse/);
		expect(readFileSync(join(outside, "important.md"), "utf8")).toBe("untouched");
		expect(existsSync(action.source)).toBe(true);
	});

	it("recovers a crash after quarantine rename but before metadata acknowledgement", async () => {
		const { host } = fixture();
		const action = await ownedAction(host);
		mkdirSync(join(host.gcDirectory, "trash"), { mode: 0o700 });
		renameSync(action.source, action.trash);
		await host.executeAction(action.transactionId, action.actionId);
		expect(existsSync(action.trash)).toBe(false);
		expect((await host.readCatalog()).transactions[0]?.actions[0]?.state).toBe("removed");
	});

	it("preserves recovery state after a deletion failure and allows an exact retry", async () => {
		const { host } = fixture();
		const action = await ownedAction(host);
		const internal = host as unknown as { removeTreeNoFollow: (...args: unknown[]) => void };
		const remove = internal.removeTreeNoFollow;
		internal.removeTreeNoFollow = () => {
			throw new Error("injected deletion failure");
		};
		await expect(host.executeAction(action.transactionId, action.actionId)).rejects.toThrow(
			/injected deletion failure/,
		);
		expect(existsSync(action.trash)).toBe(true);
		const failed = await host.readCatalog();
		expect(failed.transactions[0]?.state).toBe("recovery");
		expect(failed.units[0]?.phase).toBe("recovery");
		internal.removeTreeNoFollow = remove;
		await host.executeAction(action.transactionId, action.actionId);
		expect(existsSync(action.trash)).toBe(false);
	});

	it("rejects changed roots and unproved Windows reparse-point safety", async () => {
		const { host } = fixture();
		await host.transact(() => ({ value: undefined, changed: true }));
		renameSync(host.root, `${host.root}-old`);
		mkdirSync(host.root);
		await expect(host.readCatalog()).rejects.toThrow(/identity changed/);
		expect(readdirSync(host.root)).toEqual([]);

		const windows = fixture({ platform: "win32", isReparsePoint: () => undefined });
		mkdirSync(join(windows.host.root, "sessions", "child"), { recursive: true });
		await expect(windows.host.inspectDirectory({ kind: "runDir", childId: "child" })).rejects.toThrow(
			/proof is unavailable/,
		);
		expect(lstatSync(join(windows.host.root, "sessions", "child")).isDirectory()).toBe(true);
	});

	it("rejects Windows mutation without owner-only ACL proof even when reparse points are disproved", async () => {
		const fresh = fixture({ platform: "win32", isReparsePoint: () => false });
		await expect(fresh.host.transact(() => ({ value: undefined, changed: true }))).rejects.toThrow(
			/Windows.*mutations are disabled.*ACL/i,
		);
		expect(existsSync(fresh.host.root)).toBe(false);

		const { cwd, host } = fixture();
		const action = await ownedAction(host);
		const lock = await host.acquireLock();
		const windows = new ProjectCleanupHostAdapter({
			configCwd: cwd,
			getLockIdentity: () => lock.identity,
			isReparsePoint: () => false,
			platform: "win32",
		});
		const before = await windows.readCatalog();
		await expect(windows.transact(() => ({ value: undefined, changed: true }))).rejects.toThrow(
			/Windows.*mutations are disabled.*ACL/i,
		);
		await expect(windows.acquireLock()).rejects.toThrow(/Windows.*mutations are disabled.*ACL/i);
		await expect(windows.executeAction(action.transactionId, action.actionId)).rejects.toThrow(
			/Windows.*mutations are disabled.*ACL/i,
		);
		expect(await windows.releaseLock(lock)).toBe(false);
		expect(await windows.readCatalog()).toEqual(before);
		expect(existsSync(join(host.gcDirectory, "lock"))).toBe(true);
		expect(existsSync(action.source)).toBe(true);
		expect(existsSync(action.trash)).toBe(false);
		expect(existsSync(join(host.gcDirectory, "trash"))).toBe(false);
		expect(await host.releaseLock(lock)).toBe(true);
	});

	it("rejects artifact links into a different owning session while preserving regular nested and missing pins", async () => {
		const { host } = fixture();
		const sessions = join(host.root, "sessions");
		const sessionA = join(sessions, "a");
		const sessionB = join(sessions, "b");
		mkdirSync(join(sessionA, "nested"), { recursive: true });
		mkdirSync(sessionB, { recursive: true });
		writeFileSync(join(sessionA, "nested", "result.md"), "nested regular artifact");
		writeFileSync(join(sessionB, "result.md"), "other session artifact");
		linkDirectory(sessionB, join(sessionA, "link"));
		const unit: CleanupRuntimeUnitV1 = {
			childId: "child-a",
			leaseId: "lease-a",
			sessionId: "session-a",
			teamId: "team-a",
			sessionDirId: "a",
			runIds: [],
			phase: "active",
			runDirRemoved: false,
			sessionDirRemoved: false,
			pins: [],
			updatedAt: 1,
		};
		await expect(host.inspectArtifact(unit, "sessions/a/link/result.md")).rejects.toThrow(/Symlink|reparse/);
		await expect(host.inspectArtifact(unit, "sessions/a/nested/result.md")).resolves.toEqual({ bytes: 23 });
		await expect(host.inspectArtifact(unit, "sessions/a/nested/missing.md")).resolves.toBeUndefined();
		expect(readFileSync(join(sessionB, "result.md"), "utf8")).toBe("other session artifact");
	});
});

it("permits proven Windows metadata leases but never physical collection", async () => {
	let proofs = 0;
	const { host, identity } = fixture({
		platform: "win32",
		assertMetadataWritable: () => {
			proofs++;
		},
	});
	mkdirSync(host.gcDirectory, { recursive: true });
	await host.transact((catalog) => {
		catalog.sessions.push({
			leaseId: "windows-lease",
			sessionId: "session",
			teamId: "team",
			identity,
			state: "active",
			createdAt: 1,
		});
		return { value: undefined, changed: true };
	});
	expect((await host.readCatalog()).sessions[0]?.leaseId).toBe("windows-lease");
	expect(existsSync(join(host.gcDirectory, "lock"))).toBe(false);
	expect(proofs).toBeGreaterThan(1);
	await expect(host.executeAction("any", "any")).rejects.toThrow(/Windows.*mutations are disabled/);
	expect(existsSync(join(host.gcDirectory, "trash"))).toBe(false);
});

it("does not mutate metadata when Windows proof fails or is revoked", async () => {
	let revoked = true;
	const { host } = fixture({
		platform: "win32",
		assertMetadataWritable: () => {
			if (revoked) throw new Error("revoked");
		},
	});
	await expect(host.acquireLock()).rejects.toThrow("revoked");
	expect(existsSync(host.root)).toBe(false);
	revoked = false;
	mkdirSync(host.gcDirectory, { recursive: true });
	await host.transact(() => ({ value: undefined, changed: true }));
	const before = readFileSync(join(host.gcDirectory, "catalog.v1.json"), "utf8");
	await expect(
		host.transact((catalog) => {
			revoked = true;
			catalog.generation++;
			return { value: undefined, changed: true };
		}),
	).rejects.toThrow("revoked");
	expect(readFileSync(join(host.gcDirectory, "catalog.v1.json"), "utf8")).toBe(before);
	expect(readdirSync(host.gcDirectory).sort()).toEqual(["catalog.v1.json", "lock"]);
});

it("rejects unknown and symlink probes despite positive Windows metadata authority", async () => {
	for (const result of [undefined, true]) {
		const { host } = fixture({ platform: "win32", assertMetadataWritable: () => {}, isReparsePoint: () => result });
		mkdirSync(join(host.root, ".gc-v1"), { recursive: true });
		await expect(host.acquireLock()).rejects.toThrow(/proof is unavailable|reparse/);
		expect(readdirSync(host.gcDirectory)).toEqual([]);
	}
});
