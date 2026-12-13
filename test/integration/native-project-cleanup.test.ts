import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProjectCleanupService } from "../../extension-src/pi-teams/app/project-cleanup-service.js";
import type { AgentRegistryEntry } from "../../extension-src/pi-teams/app/run-registry.js";
import { deriveTeamId } from "../../extension-src/pi-teams/domain/team.js";
import { ProjectCleanupHostAdapter } from "../../extension-src/pi-teams/pi/cleanup-host.js";
import {
	createNativeProjectCleanup,
	type NativeProjectCleanupOptions,
} from "../../extension-src/pi-teams/pi/native-project-cleanup.js";
import { createProjectSessionController } from "../../extension-src/pi-teams/pi/project-session-controller.js";
import { createSubagentRunStore } from "../../extension-src/pi-teams/pi/registry-host.js";
import { createWorkflowArtifactHost } from "../../extension-src/pi-teams/pi/workflow-artifact-host.js";

const roots: string[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const identity = {
	pid: process.pid,
	birthId: "native-cleanup-fixture",
	nonce: "123e4567-e89b-12d3-a456-426614174000",
	hostId: "a".repeat(64),
};

type FixtureOptions = {
	resourceWitness?: boolean;
	inventoryState?: "complete" | "unknown";
	applyCollection?: boolean;
};

async function fixture(options: FixtureOptions = {}) {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "native-project-cleanup-")));
	roots.push(cwd);
	mkdirSync(join(cwd, ".pi"), { mode: 0o700 });
	const sessionId = "native-cleanup-session";
	const teamId = deriveTeamId(sessionId);
	const store = createSubagentRunStore(cwd);
	const readRunStoreSnapshot = store.readReferenceSnapshot;
	if (!readRunStoreSnapshot)
		throw new Error("Temporary fixture requires the raw synchronous run-store snapshot source.");
	const ownership = {
		getSelfIdentity: async () => identity,
		proveOwner: async () => "live" as const,
	};
	const controller = createProjectSessionController({ configCwd: cwd, runStore: () => store, ownership });
	const lease = await controller.acquire(sessionId);
	const cleanupAuthority = controller.captureCleanupAuthority(sessionId);
	const traceAuthority = controller.captureTraceAuthority(sessionId);
	const observerHost = new ProjectCleanupHostAdapter({ configCwd: cwd, getLockIdentity: () => identity });
	const observerService = new ProjectCleanupService({ host: observerHost });
	const workflowHost = createWorkflowArtifactHost({ root: cleanupAuthority.teamsRoot });
	const context = {
		childId: "native-cleanup-child",
		runId: "native-cleanup-run",
		runDir: join(cleanupAuthority.teamsRoot, "sessions", "native-cleanup-child"),
		sessionDir: join(cleanupAuthority.teamsRoot, "sessions", "native-cleanup-resume"),
		membershipId: "native-cleanup-member",
	};
	await lease.resourceLifecycle?.prepare(context);
	mkdirSync(context.runDir, { recursive: true, mode: 0o700 });
	mkdirSync(context.sessionDir, { recursive: true, mode: 0o700 });
	await lease.resourceLifecycle?.activate(context);

	const result = "This is the real copied workflow result for the temporary cleanup fixture.\n";
	const resultKey = createHash("sha256").update(context.runId).digest("hex");
	const sourcePath = join(context.runDir, "runs", resultKey, "result.md");
	mkdirSync(join(context.runDir, "runs", resultKey), { recursive: true, mode: 0o700 });
	writeFileSync(sourcePath, result, { mode: 0o600 });
	const output = await workflowHost.promote({
		runId: context.runId,
		sessionId,
		teamId,
		status: "completed",
		run: { type: "general-purpose", description: "temporary native GC integration fixture" },
		startedAt: 1,
		completedAt: 2,
		sourcePath,
	});

	// Explicit test double for the backend's captured native final-index and
	// never-launched observations; no process/provider is started or contacted.
	await lease.resourceLifecycle?.observe?.(context, {
		kind: "run-index-closed",
		closure: { state: "complete", runIds: [context.runId], closedAt: 3 },
		producerProof: "never-launched-v1",
	});
	if (options.resourceWitness !== false) {
		await lease.resourceLifecycle?.observe?.(context, {
			kind: "never-launched",
			proof: "launcher-not-invoked",
			observedAt: 4,
		});
	} else {
		// A persisted positive receipt is deliberately not the controller's
		// original backend witness, even after original retirement succeeds.
		await observerService.recordNeverLaunched(cleanupAuthority.leaseId, context.childId, {
			kind: "verified-never-launched",
			runId: context.runId,
			membershipId: context.membershipId,
			observedAt: 4,
		});
		await observerService.retainDisposedUnit(cleanupAuthority.leaseId, context.childId);
	}
	if (!lease.retirement) throw new Error("Missing original controller retirement port");
	let committed: readonly string[] = [];
	const retirement = await lease.retirement.retire(
		[
			{
				runId: context.runId,
				membershipId: context.membershipId,
				owner: { kind: "conversation", sessionId },
				output,
				worktreeProtected: false,
			},
		],
		true,
		(runIds) => {
			committed = [...runIds];
		},
	);
	if (!retirement.retired.includes(context.runId) || committed[0] !== context.runId)
		throw new Error("Original retirement fixture did not commit the exact run ID");

	let inventoryState = options.inventoryState ?? "complete";
	const runtimeSource = {
		readRuntimeInventory() {
			return { state: inventoryState, records: [] };
		},
	};
	const coverageSource = {
		calls: 0,
		assert() {
			// Isolated fixture assertion only. This is not evidence that native
			// TaskBoard publishers are wired in the production extension.
			this.calls++;
		},
	};
	const nativeOptions: NativeProjectCleanupOptions = {
		cleanupAuthority,
		traceAuthority,
		ownership,
		readRunStoreSnapshot: { callback: readRunStoreSnapshot, receiver: store },
		readRuntimeInventory: { callback: runtimeSource.readRuntimeInventory, receiver: runtimeSource },
		readWorkflowSync: { callback: workflowHost.readSync, receiver: workflowHost },
		assertNativePublisherCoverage: { callback: coverageSource.assert, receiver: coverageSource },
		...(options.applyCollection === true ? { applyCollection: true } : {}),
	};
	const nativeCleanup = createNativeProjectCleanup(nativeOptions);
	const target = { membershipId: context.membershipId, childIds: [context.childId] };

	return {
		cwd,
		controller,
		lease,
		cleanupAuthority,
		observerHost,
		observerService,
		store,
		workflowHost,
		nativeCleanup,
		nativeOptions,
		context,
		target,
		output,
		coverageSource,
		setInventoryState(value: "complete" | "unknown") {
			inventoryState = value;
		},
		breakOutput(kind: "missing" | "corrupt") {
			const outputPath = join(cleanupAuthority.teamsRoot, ...output.artifact.path.split("/"));
			if (kind === "missing") rmSync(outputPath, { force: true });
			else writeFileSync(outputPath, "corrupt bytes", { mode: 0o600 });
		},
	};
}

function lateReference(path: string, cwd: string): AgentRegistryEntry {
	return {
		id: "unrelated-late-reference",
		type: "general-purpose",
		description: "late raw store reference",
		status: "completed",
		backend: "process",
		cwd,
		configCwd: cwd,
		owner: { kind: "extension", id: "fixture" },
		delivery: "none",
		startedAt: 1,
		completedAt: 2,
		sessionFile: path,
	};
}

describe("native project cleanup scope consumer", () => {
	it("does not multiply catalog reads by recursive filesystem entry count", async () => {
		const fx = await fixture();
		await fx.nativeCleanup.prepareShutdownReady(fx.target);
		const reads = vi.spyOn(ProjectCleanupHostAdapter.prototype, "readCatalogSnapshotSync");
		const before = reads.mock.calls.length;
		await fx.nativeCleanup.collect({ trigger: "manual", mode: "dry-run", target: fx.target });
		const baseline = reads.mock.calls.length - before;
		for (let index = 0; index < 128; index++) writeFileSync(join(fx.context.runDir, `bounded-${index}`), "fixture");
		const next = reads.mock.calls.length;
		await fx.nativeCleanup.collect({ trigger: "manual", mode: "dry-run", target: fx.target });
		expect(reads.mock.calls.length - next).toBeLessThanOrEqual(baseline + 20);
		await fx.lease.close();
	});

	it("releases its exact lock token when scope drifts just after acquisition", async () => {
		const fx = await fixture();
		let current = true;
		const originalAssert = fx.cleanupAuthority.assertCurrent;
		const scoped = createNativeProjectCleanup({
			...fx.nativeOptions,
			cleanupAuthority: {
				...fx.cleanupAuthority,
				assertCurrent() {
					if (!current) throw new Error("fixture scope changed");
					originalAssert.call(fx.cleanupAuthority);
				},
			},
		});
		const acquire = ProjectCleanupHostAdapter.prototype.acquireLock;
		const probe = vi.spyOn(ProjectCleanupHostAdapter.prototype, "acquireLock").mockImplementation(async function (
			this: ProjectCleanupHostAdapter,
		) {
			const held = await acquire.call(this);
			current = false;
			return held;
		});
		await expect(scoped.prepareShutdownReady(fx.target)).rejects.toThrow(/scope changed/);
		const stranded = existsSync(join(fx.cleanupAuthority.teamsRoot, ".gc-v1", "lock"));
		expect.soft(stranded).toBe(false);
		probe.mockRestore();
		current = true;
		if (!stranded) await fx.lease.close(); // RED retains only its owned temp fixture, never reclaims a live lock.
	});

	it.each([1, 2])("keeps private data when scope drifts at executeAction catalog await %s", async (driftAt) => {
		const fx = await fixture({ applyCollection: true });
		await fx.nativeCleanup.prepareShutdownReady(fx.target);
		let current = true;
		let executing = false;
		let reads = 0;
		const execute = ProjectCleanupHostAdapter.prototype.executeAction;
		const read = ProjectCleanupHostAdapter.prototype.readCatalog;
		vi.spyOn(ProjectCleanupHostAdapter.prototype, "executeAction").mockImplementation(async function (
			this: ProjectCleanupHostAdapter,
			transaction,
			action,
		) {
			executing = true;
			try {
				return await execute.call(this, transaction, action);
			} finally {
				executing = false;
			}
		});
		vi.spyOn(ProjectCleanupHostAdapter.prototype, "readCatalog").mockImplementation(async function (
			this: ProjectCleanupHostAdapter,
		) {
			const catalog = await read.call(this);
			if (executing && ++reads === driftAt) current = false;
			return catalog;
		});
		const scoped = createNativeProjectCleanup({
			...fx.nativeOptions,
			cleanupAuthority: {
				...fx.cleanupAuthority,
				assertCurrent() {
					if (!current) throw new Error("execute scope changed");
					fx.cleanupAuthority.assertCurrent();
				},
			},
		});
		const plan = await scoped.collect({ trigger: "manual", mode: "dry-run", target: fx.target });
		await expect(
			scoped.collect({ trigger: "manual", mode: "apply", target: fx.target, confirmPlanId: plan.planId }),
		).rejects.toThrow(/scope changed/);
		const transaction = fx.observerHost.readCatalogSnapshotSync().transactions[0];
		const action = transaction?.actions[0];
		if (!action) throw new Error("Missing protected transaction");
		expect(action.state).not.toBe("removed");
		expect(
			existsSync(fx.context.runDir) ||
				existsSync(join(fx.cleanupAuthority.teamsRoot, ".gc-v1", "trash", action.trashName)),
		).toBe(true);
		expect(existsSync(fx.context.sessionDir)).toBe(true);
	});

	it("audits old project units read-only without adopting their original resource authority", async () => {
		const fx = await fixture();
		await fx.nativeCleanup.prepareShutdownReady(fx.target);
		const oldLease = fx.cleanupAuthority.leaseId;
		await fx.lease.close();
		const next = await fx.controller.acquire("native-cleanup-session");
		const authority = fx.controller.captureCleanupAuthority("native-cleanup-session");
		const scoped = createNativeProjectCleanup({
			...fx.nativeOptions,
			cleanupAuthority: authority,
			traceAuthority: fx.controller.captureTraceAuthority("native-cleanup-session"),
		});
		const report = await scoped.collect({ trigger: "project_start", mode: "dry-run" });
		expect(
			report.blockers.some((row) => row.unitId === fx.context.childId && row.reason === "process-resource-unknown"),
		).toBe(true);
		expect(report.actions).toEqual([]);
		expect(existsSync(fx.context.runDir)).toBe(true);
		await expect(scoped.collect({ trigger: "manual", mode: "dry-run", target: { leaseId: oldLease } })).rejects.toThrow(
			/captured lease/,
		);
		await next.close();
	});

	it("keeps dry-run metadata-only and marks readiness only from original disposal, retirement, and native-index witnesses", async () => {
		const fx = await fixture();
		const before = fx.observerHost.readCatalogSnapshotSync().units[0];
		expect(before?.phase).toBe("disposed_retained");
		const dryRunBeforeReady = await fx.nativeCleanup.collect({
			trigger: "manual",
			mode: "dry-run",
			target: fx.target,
		});
		expect(dryRunBeforeReady.actions).toEqual([]);
		expect(fx.observerHost.readCatalogSnapshotSync().units[0]?.phase).toBe("disposed_retained");

		const readiness = await fx.nativeCleanup.prepareShutdownReady(fx.target);
		expect(readiness).toEqual({ ready: [fx.context.childId], protected: [] });
		const report = await fx.nativeCleanup.collect({
			trigger: "manual",
			mode: "dry-run",
			target: fx.target,
		});
		expect(report.actions.map((action) => action.kind)).toEqual(["runDir", "sessionDir"]);
		expect(existsSync(fx.context.runDir)).toBe(true);
		expect(existsSync(fx.context.sessionDir)).toBe(true);
		await fx.lease.close();
	});

	it("does not upgrade persisted disposal metadata when the original resource witness is missing", async () => {
		const fx = await fixture({ resourceWitness: false });
		const persistedUnit = fx.observerHost.readCatalogSnapshotSync().units[0];
		if (!persistedUnit) throw new Error("Missing persisted fixture unit");
		expect(fx.cleanupAuthority.proveResourceDisposed(persistedUnit)).toBe("unknown");
		const readiness = await fx.nativeCleanup.prepareShutdownReady(fx.target);
		expect(readiness.ready).toEqual([]);
		expect(readiness.protected).toEqual([
			{ childId: fx.context.childId, reason: "original-resource-or-retirement-witness-unknown" },
		]);
		expect(fx.observerHost.readCatalogSnapshotSync().units[0]?.phase).toBe("disposed_retained");
		expect(existsSync(fx.context.runDir)).toBe(true);
		await fx.lease.close();
	});

	it("keeps directories protected when the complete runtime inventory is honestly unknown", async () => {
		const fx = await fixture({ inventoryState: "unknown" });
		expect((await fx.nativeCleanup.prepareShutdownReady(fx.target)).ready).toEqual([fx.context.childId]);
		const report = await fx.nativeCleanup.collect({ trigger: "manual", mode: "dry-run", target: fx.target });
		expect(report.actions).toEqual([]);
		expect(report.blockers.some((blocker) => blocker.reason === "runDir-reference-unknown")).toBe(true);
		expect(existsSync(fx.context.runDir)).toBe(true);
		expect(existsSync(fx.context.sessionDir)).toBe(true);
		await fx.lease.close();
	});

	it.each(["missing", "corrupt"] as const)("blocks real workflow outputs that are %s", async (kind) => {
		const fx = await fixture();
		await fx.nativeCleanup.prepareShutdownReady(fx.target);
		fx.breakOutput(kind);
		const report = await fx.nativeCleanup.collect({ trigger: "manual", mode: "dry-run", target: fx.target });
		expect(report.actions).toEqual([]);
		expect(report.blockers.some((blocker) => blocker.reason === "output-handoff-unknown")).toBe(true);
		expect(existsSync(fx.context.runDir)).toBe(true);
		await fx.lease.close();
	});

	it("rechecks a late raw-store path reference and does not plan deletion", async () => {
		const fx = await fixture();
		await fx.nativeCleanup.prepareShutdownReady(fx.target);
		fx.store.writeRegistry([lateReference(join(fx.context.runDir, "late-session.jsonl"), fx.cwd)]);
		const report = await fx.nativeCleanup.collect({ trigger: "manual", mode: "dry-run", target: fx.target });
		expect(report.actions.some((action) => action.kind === "runDir")).toBe(false);
		expect(report.blockers.some((blocker) => blocker.reason === "runDir-reference-referenced")).toBe(true);
		expect(existsSync(fx.context.runDir)).toBe(true);
		await fx.lease.close();
	});

	it("refuses disabled apply before planning or changing temporary data", async () => {
		const fx = await fixture();
		await fx.nativeCleanup.prepareShutdownReady(fx.target);
		await expect(
			fx.nativeCleanup.collect({
				trigger: "manual",
				mode: "apply",
				target: fx.target,
				confirmPlanId: "a".repeat(64),
			}),
		).rejects.toThrow("Native cleanup apply is disabled");
		expect(fx.observerHost.readCatalogSnapshotSync().transactions).toEqual([]);
		expect(existsSync(fx.context.runDir)).toBe(true);
		expect(existsSync(fx.context.sessionDir)).toBe(true);
		await fx.lease.close();
	});

	it("uses the real reader, host, and copied output bytes for explicit fixture-only apply", async () => {
		const fx = await fixture({ applyCollection: true });
		const readiness = await fx.nativeCleanup.prepareShutdownReady(fx.target);
		expect(readiness.ready).toEqual([fx.context.childId]);
		const plan = await fx.nativeCleanup.collect({ trigger: "manual", mode: "dry-run", target: fx.target });
		expect(plan.actions).toHaveLength(2);
		const applied = await fx.nativeCleanup.collect({
			trigger: "manual",
			mode: "apply",
			target: fx.target,
			confirmPlanId: plan.planId,
		});
		expect(applied.applied).toHaveLength(2);
		expect(fx.coverageSource.calls).toBe(1);
		// Independent filesystem oracle: report metadata is not treated as deletion proof.
		expect(existsSync(fx.context.runDir)).toBe(false);
		expect(existsSync(fx.context.sessionDir)).toBe(false);
		await fx.lease.close();
	});

	it("seals and drains before one ending-scope audit, without reopening external requests", async () => {
		const fx = await fixture();
		await fx.nativeCleanup.prepareShutdownReady(fx.target);
		const draining = fx.nativeCleanup.seal();
		await expect(fx.nativeCleanup.collect({ trigger: "manual", mode: "dry-run", target: fx.target })).rejects.toThrow(
			"sealed",
		);
		await draining;
		await expect(fx.nativeCleanup.finalSessionEnd()).rejects.toThrow("required lifecycle state");
		await fx.observerService.beginSessionEnding(fx.cleanupAuthority.leaseId);
		const finalReport = await fx.nativeCleanup.finalSessionEnd();
		expect(finalReport.trigger).toBe("session_end");
		expect(finalReport.mode).toBe("dry-run");
		await expect(fx.nativeCleanup.finalSessionEnd()).rejects.toThrow("already been invoked");
		expect(fx.cleanupAuthority.readCatalog().sessions[0]?.state).toBe("ending");
		await fx.lease.close();
	});

	it("keeps a captured service fenced after its original controller lease is replaced", async () => {
		const fx = await fixture();
		const oldLeaseId = fx.cleanupAuthority.leaseId;
		await fx.lease.close();
		const replacement = await fx.controller.acquire("native-cleanup-session");
		const replacementAuthority = fx.controller.captureCleanupAuthority("native-cleanup-session");
		expect(replacementAuthority.leaseId).not.toBe(oldLeaseId);
		await expect(fx.nativeCleanup.prepareShutdownReady()).rejects.toThrow();
		await replacement.close();
	});
});
