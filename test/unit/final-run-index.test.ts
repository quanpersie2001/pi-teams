import { expect, it } from "vitest";
import {
	ProjectCleanupConflictError,
	ProjectCleanupEvidenceError,
	type ProjectCleanupHost,
	ProjectCleanupService,
	type ProjectCleanupTransactionResult,
} from "../../extension-src/pi-teams/app/project-cleanup-service.js";
import {
	assertProjectCleanupCatalog,
	type CleanupDirectoryRef,
	type CleanupLegacyCandidate,
	type CleanupPathInspection,
	type CleanupRunIndexBinding,
	type CleanupRunIndexClosure,
	type CleanupRuntimeUnitV1,
	emptyProjectCleanupCatalog,
	hasCompleteCleanupRunIndexReceipt,
	hasCompleteNativeCleanupRunIndexReceipt,
	isProjectCleanupCatalog,
	type ProjectCleanupCatalogV1,
	runDirPath,
} from "../../extension-src/pi-teams/domain/project-cleanup.js";

const NOW = 1_700_000_000_000;
const HOST_ID = { pid: 123, birthId: "birth-123", nonce: "123e4567-e89b-12d3-a456-426614174000" };
const FILE_ID = { dev: "1", ino: "2" };

class IndexCleanupHost implements ProjectCleanupHost {
	readonly root = "/temporary/project/.pi/teams";
	catalog: ProjectCleanupCatalogV1 = emptyProjectCleanupCatalog("index-fixture-root");
	readonly executed: string[] = [];

	async readCatalog(): Promise<ProjectCleanupCatalogV1> {
		return structuredClone(this.catalog);
	}

	async transact<T>(operation: (catalog: ProjectCleanupCatalogV1) => ProjectCleanupTransactionResult<T>): Promise<T> {
		const next = structuredClone(this.catalog);
		const result = operation(next);
		if (result.changed) {
			next.generation++;
			assertProjectCleanupCatalog(next);
			this.catalog = next;
		}
		return result.value;
	}

	async transactFencedClaim<T>(
		operation: (catalog: ProjectCleanupCatalogV1) => ProjectCleanupTransactionResult<T>,
	): Promise<T> {
		return this.transact(operation);
	}

	async scanLegacy(
		_knownPaths: ReadonlySet<string>,
		_limit: number,
	): Promise<{
		candidates: CleanupLegacyCandidate[];
		truncated: boolean;
	}> {
		return { candidates: [], truncated: false };
	}

	async inspectDirectory(ref: CleanupDirectoryRef): Promise<CleanupPathInspection> {
		return {
			identity: { ...FILE_ID, ino: ref.kind === "runDir" ? `run-${ref.childId}` : `session-${ref.sessionDirId}` },
			bytes: 1,
			entries: 1,
		};
	}

	async inspectArtifact(): Promise<undefined> {
		return undefined;
	}

	async executeAction(_transactionId: string, actionId: string): Promise<void> {
		this.executed.push(actionId);
	}
}

function harness() {
	const host = new IndexCleanupHost();
	const service = new ProjectCleanupService({ host, now: () => NOW });
	return { host, service };
}

async function registerRunUnit(
	_host: IndexCleanupHost,
	service: ProjectCleanupService,
	options: { runId?: string; membershipId?: string; sessionDirId?: string } = {},
) {
	const leaseId = await service.registerSession({ sessionId: "session", teamId: "team", identity: HOST_ID });
	const childId = "worker";
	await service.registerUnit({
		leaseId,
		teamId: "team",
		childId,
		sessionDirId: options.sessionDirId ?? "resume",
		...(options.membershipId !== undefined ? { membershipId: options.membershipId } : {}),
		...(options.runId !== undefined ? { runId: options.runId } : { runId: "run-original" }),
	});
	await service.markUnitActive(leaseId, childId);
	return { leaseId, childId };
}

function unitAt(host: IndexCleanupHost, childId = "worker"): CleanupRuntimeUnitV1 {
	const unit = host.catalog.units.find((row) => row.childId === childId);
	if (!unit) throw new Error("run-index fixture unit missing");
	return unit;
}

function bindingFor(unit: CleanupRuntimeUnitV1): CleanupRunIndexBinding {
	if (!unit.runIndexReceipt) throw new Error("run-index fixture marker missing");
	return {
		sessionId: unit.sessionId,
		teamId: unit.teamId,
		sessionDirId: unit.sessionDirId,
		...(unit.membershipId !== undefined ? { membershipId: unit.membershipId } : {}),
		originalRunId: unit.runIndexReceipt.originalRunId,
	};
}

function completeClosure(unit: CleanupRuntimeUnitV1, closedAt = NOW): CleanupRunIndexClosure {
	return { state: "complete", runIds: [...unit.runIds].sort(), closedAt };
}

it("creates an open marker only for original-run registration and leaves legacy units unupgraded", async () => {
	const { host, service } = harness();
	const { leaseId, childId } = await registerRunUnit(host, service, { sessionDirId: "resume", membershipId: "member" });
	const open = unitAt(host).runIndexReceipt;
	expect(open).toEqual({
		version: 1,
		state: "open",
		leaseId,
		childId,
		sessionId: "session",
		teamId: "team",
		sessionDirId: "resume",
		membershipId: "member",
		originalRunId: "run-original",
	});
	expect(Object.keys(open ?? {}).some((key) => key.toLowerCase().includes("path"))).toBe(false);
	await expect(service.markShutdownReady(leaseId, childId)).rejects.toBeInstanceOf(ProjectCleanupConflictError);

	const legacy = harness();
	const legacyLeaseId = await legacy.service.registerSession({
		sessionId: "session",
		teamId: "team",
		identity: HOST_ID,
	});
	await legacy.service.registerUnit({ leaseId: legacyLeaseId, teamId: "team", childId: "worker" });
	await legacy.service.markUnitActive(legacyLeaseId, "worker");
	await legacy.service.addRun(legacyLeaseId, "worker", "later-run");
	expect(legacy.host.catalog.units[0]?.runIndexReceipt).toBeUndefined();
	await legacy.service.recordDisposal(legacyLeaseId, "worker", {
		kind: "verified-process-disposal",
		runId: "later-run",
		verifiedAt: NOW,
	});
	expect(legacy.host.catalog.units[0]?.runIndexReceipt).toBeUndefined();
	const oldCatalog = structuredClone(legacy.host.catalog);
	expect(isProjectCleanupCatalog(oldCatalog)).toBe(true);
	await expect(
		legacy.service.recordRunIndexClosure(
			legacyLeaseId,
			"worker",
			{ sessionId: "session", teamId: "team", sessionDirId: "worker", originalRunId: "later-run" },
			{ state: "complete", runIds: ["later-run"], closedAt: NOW },
		),
	).rejects.toBeInstanceOf(ProjectCleanupConflictError);
	await expect(legacy.service.markShutdownReady(legacyLeaseId, "worker")).rejects.toBeInstanceOf(
		ProjectCleanupConflictError,
	);

	const neverLaunched = harness();
	const neverLeaseId = await neverLaunched.service.registerSession({
		sessionId: "session",
		teamId: "team",
		identity: HOST_ID,
	});
	await neverLaunched.service.registerUnit({ leaseId: neverLeaseId, teamId: "team", childId: "worker" });
	await neverLaunched.service.markUnitActive(neverLeaseId, "worker");
	await neverLaunched.service.addRun(neverLeaseId, "worker", "sole-run");
	await neverLaunched.service.recordNeverLaunched(neverLeaseId, "worker", {
		kind: "verified-never-launched",
		runId: "sole-run",
		observedAt: NOW,
	});
	expect(neverLaunched.host.catalog.units[0]?.neverLaunchedReceipt?.runId).toBe("sole-run");
	expect(neverLaunched.host.catalog.units[0]?.runIndexReceipt).toBeUndefined();
});

it("accepts only exact canonical complete sets and rejects malformed or mismatched bindings", async () => {
	const { host, service } = harness();
	const { leaseId, childId } = await registerRunUnit(host, service, { membershipId: "member" });
	await service.addRun(leaseId, childId, "run-a");
	await service.addRun(leaseId, childId, "run-z");
	expect(unitAt(host).runIndexReceipt?.state).toBe("open");
	expect(unitAt(host).runIndexReceipt?.originalRunId).toBe("run-original");
	const binding = bindingFor(unitAt(host));
	const valid = { state: "complete", runIds: ["run-a", "run-original", "run-z"], closedAt: NOW } as const;

	for (const captured of [
		{ ...binding, sessionId: "wrong-session" },
		{ ...binding, teamId: "wrong-team" },
		{ ...binding, sessionDirId: "wrong-directory-id" },
		{ ...binding, membershipId: "wrong-member" },
		{ ...binding, originalRunId: "wrong-original" },
	]) {
		await expect(service.recordRunIndexClosure(leaseId, childId, captured, valid)).rejects.toBeInstanceOf(
			ProjectCleanupConflictError,
		);
	}
	await expect(service.recordRunIndexClosure("wrong-lease", childId, binding, valid)).rejects.toBeInstanceOf(
		ProjectCleanupConflictError,
	);
	await expect(service.recordRunIndexClosure(leaseId, "wrong-child", binding, valid)).rejects.toBeInstanceOf(
		ProjectCleanupConflictError,
	);
	await expect(
		service.recordRunIndexClosure(leaseId, childId, binding, {
			state: "complete",
			runIds: ["run-a", "run-z"],
			closedAt: NOW,
		}),
	).rejects.toBeInstanceOf(ProjectCleanupConflictError);
	await expect(
		service.recordRunIndexClosure(leaseId, childId, binding, {
			state: "complete",
			runIds: ["extra", "run-a", "run-original", "run-z"],
			closedAt: NOW,
		}),
	).rejects.toBeInstanceOf(ProjectCleanupConflictError);
	await expect(
		service.recordRunIndexClosure(leaseId, childId, binding, {
			state: "complete",
			runIds: ["run-a", "run-original", "run-original"],
			closedAt: NOW,
		} as never),
	).rejects.toBeInstanceOf(TypeError);
	await expect(
		service.recordRunIndexClosure(leaseId, childId, binding, {
			state: "complete",
			runIds: ["run-z", "run-original", "run-a"],
			closedAt: NOW,
		} as never),
	).rejects.toBeInstanceOf(TypeError);

	await service.recordRunIndexClosure(leaseId, childId, binding, valid);
	expect(unitAt(host).runIndexReceipt).toMatchObject({ state: "complete", runIds: valid.runIds, closedAt: NOW });
	expect(isProjectCleanupCatalog(host.catalog)).toBe(true);
});

it("bounds final sets at 128 IDs and requires global run-ID unambiguity", async () => {
	const atLimit = harness();
	const { leaseId, childId } = await registerRunUnit(atLimit.host, atLimit.service);
	for (let index = 1; index < 128; index++)
		await atLimit.service.addRun(leaseId, childId, `run-${String(index).padStart(3, "0")}`);
	const unit = unitAt(atLimit.host);
	const closure = completeClosure(unit);
	if (closure.state !== "complete") throw new Error("complete fixture expected");
	expect(closure.runIds).toHaveLength(128);
	await atLimit.service.recordRunIndexClosure(leaseId, childId, bindingFor(unit), closure);
	expect(unitAt(atLimit.host).runIndexReceipt?.state).toBe("complete");

	const tooLarge = harness();
	const other = await registerRunUnit(tooLarge.host, tooLarge.service);
	const oversized = Array.from({ length: 129 }, (_, index) => `run-${String(index).padStart(3, "0")}`);
	await expect(
		tooLarge.service.recordRunIndexClosure(other.leaseId, other.childId, bindingFor(unitAt(tooLarge.host)), {
			state: "complete",
			runIds: oversized,
			closedAt: NOW,
		}),
	).rejects.toBeInstanceOf(TypeError);

	const ambiguous = harness();
	const ambiguousLease = await ambiguous.service.registerSession({
		sessionId: "session",
		teamId: "team",
		identity: HOST_ID,
	});
	for (const childId of ["first", "second"]) {
		await ambiguous.service.registerUnit({ leaseId: ambiguousLease, teamId: "team", childId, runId: "shared-run" });
		await ambiguous.service.markUnitActive(ambiguousLease, childId);
	}
	const first = unitAt(ambiguous.host, "first");
	await expect(
		ambiguous.service.recordRunIndexClosure(ambiguousLease, "first", bindingFor(first), {
			state: "complete",
			runIds: ["shared-run"],
			closedAt: NOW,
		}),
	).rejects.toBeInstanceOf(ProjectCleanupConflictError);
});

it("keeps incomplete and complete closures terminal, idempotent only for exact duplicate writes", async () => {
	const incomplete = harness();
	const first = await registerRunUnit(incomplete.host, incomplete.service);
	const binding = bindingFor(unitAt(incomplete.host));
	const failed = { state: "incomplete", reason: "observation-failed", closedAt: NOW } as const;
	const generation = incomplete.host.catalog.generation;
	await incomplete.service.recordRunIndexClosure(first.leaseId, first.childId, binding, failed);
	const afterClose = incomplete.host.catalog.generation;
	expect(afterClose).toBe(generation + 1);
	await incomplete.service.recordRunIndexClosure(first.leaseId, first.childId, binding, failed);
	expect(incomplete.host.catalog.generation).toBe(afterClose);
	await expect(incomplete.service.addRun(first.leaseId, first.childId, "late-run")).rejects.toBeInstanceOf(
		ProjectCleanupConflictError,
	);
	await expect(
		incomplete.service.recordRunIndexClosure(
			first.leaseId,
			first.childId,
			binding,
			completeClosure(unitAt(incomplete.host)),
		),
	).rejects.toBeInstanceOf(ProjectCleanupConflictError);
	await expect(
		incomplete.service.recordRunIndexClosure(first.leaseId, first.childId, binding, {
			state: "incomplete",
			reason: "overflow",
			closedAt: NOW,
		}),
	).rejects.toBeInstanceOf(ProjectCleanupConflictError);
	await expect(incomplete.service.markShutdownReady(first.leaseId, first.childId)).rejects.toBeInstanceOf(
		ProjectCleanupConflictError,
	);

	const complete = harness();
	const second = await registerRunUnit(complete.host, complete.service);
	const completeBinding = bindingFor(unitAt(complete.host));
	const closure = completeClosure(unitAt(complete.host));
	await complete.service.recordRunIndexClosure(second.leaseId, second.childId, completeBinding, closure);
	const terminalGeneration = complete.host.catalog.generation;
	await complete.service.recordRunIndexClosure(second.leaseId, second.childId, completeBinding, closure);
	expect(complete.host.catalog.generation).toBe(terminalGeneration);
	await expect(complete.service.addRun(second.leaseId, second.childId, "late-run")).rejects.toBeInstanceOf(
		ProjectCleanupConflictError,
	);
	await expect(
		complete.service.recordRunIndexClosure(second.leaseId, second.childId, completeBinding, {
			state: "incomplete",
			reason: "observation-failed",
			closedAt: NOW,
		}),
	).rejects.toBeInstanceOf(ProjectCleanupConflictError);
	await expect(
		complete.service.recordRunIndexClosure(second.leaseId, second.childId, completeBinding, {
			state: "complete",
			runIds: ["run-original"],
			closedAt: NOW - 1,
		}),
	).rejects.toBeInstanceOf(ProjectCleanupConflictError);
});

it("accepts closure only for an active or ending matching lease", async () => {
	const ending = harness();
	const activeUnit = await registerRunUnit(ending.host, ending.service);
	await ending.service.beginSessionEnding(activeUnit.leaseId);
	await ending.service.recordRunIndexClosure(
		activeUnit.leaseId,
		activeUnit.childId,
		bindingFor(unitAt(ending.host)),
		completeClosure(unitAt(ending.host)),
	);
	expect(unitAt(ending.host).runIndexReceipt?.state).toBe("complete");

	const ended = harness();
	const endedUnit = await registerRunUnit(ended.host, ended.service);
	await ended.host.transact((catalog) => {
		const lease = catalog.sessions.find((row) => row.leaseId === endedUnit.leaseId);
		if (!lease) throw new Error("lease fixture missing");
		lease.state = "ended";
		return { value: undefined, changed: true };
	});
	await expect(
		ended.service.recordRunIndexClosure(
			endedUnit.leaseId,
			endedUnit.childId,
			bindingFor(unitAt(ended.host)),
			completeClosure(unitAt(ended.host)),
		),
	).rejects.toBeInstanceOf(ProjectCleanupConflictError);
});

it("rejects bad, newer, extra-field, and tuple-mismatched persisted receipts while parsing legacy v1", async () => {
	const { host, service } = harness();
	await registerRunUnit(host, service, { membershipId: "member" });
	const legacy = structuredClone(host.catalog);
	delete legacy.units[0]?.runIndexReceipt;
	expect(isProjectCleanupCatalog(legacy)).toBe(true);

	const mutations: Array<(receipt: Record<string, unknown>) => void> = [
		(receipt) => {
			receipt.version = 2;
		},
		(receipt) => {
			receipt.unexpected = true;
		},
		(receipt) => {
			delete receipt.closedAt;
			receipt.leaseId = "wrong-lease";
		},
		(receipt) => {
			delete receipt.closedAt;
			receipt.childId = "wrong-child";
		},
		(receipt) => {
			delete receipt.closedAt;
			receipt.sessionId = "wrong-session";
		},
		(receipt) => {
			delete receipt.closedAt;
			receipt.teamId = "wrong-team";
		},
		(receipt) => {
			delete receipt.closedAt;
			receipt.sessionDirId = "wrong-session-dir";
		},
		(receipt) => {
			delete receipt.closedAt;
			receipt.membershipId = "wrong-member";
		},
		(receipt) => {
			delete receipt.closedAt;
			receipt.originalRunId = "not-original";
		},
		(receipt) => {
			receipt.state = "complete";
			receipt.runIds = ["run-original"];
			receipt.closedAt = Number.MAX_VALUE;
		},
		(receipt) => {
			receipt.reason = "unbounded-reason";
			receipt.state = "incomplete";
			receipt.closedAt = NOW;
		},
	];
	for (const mutate of mutations) {
		const malformed = structuredClone(host.catalog);
		const receipt = malformed.units[0]?.runIndexReceipt as unknown as Record<string, unknown>;
		if (!receipt) throw new Error("receipt fixture missing");
		mutate(receipt);
		expect(isProjectCleanupCatalog(malformed)).toBe(false);
	}

	const noMembership = harness();
	const noMembershipUnit = await registerRunUnit(noMembership.host, noMembership.service);
	const receipt = noMembership.host.catalog.units[0]?.runIndexReceipt;
	if (!receipt) throw new Error("receipt fixture missing");
	await noMembership.service.recordRunIndexClosure(
		noMembershipUnit.leaseId,
		noMembershipUnit.childId,
		bindingFor(unitAt(noMembership.host)),
		completeClosure(unitAt(noMembership.host)),
	);
	expect(isProjectCleanupCatalog(noMembership.host.catalog)).toBe(true);
	expect(Object.hasOwn(noMembership.host.catalog.units[0]?.runIndexReceipt ?? {}, "membershipId")).toBe(false);
});

it("keeps legacy shutdown-ready rows and recovery transactions blocked, and index alone proves no other gate", async () => {
	const legacy = harness();
	const legacyUnitIds = await registerRunUnit(legacy.host, legacy.service);
	await legacy.host.transact((catalog) => {
		const unit = catalog.units[0];
		if (!unit) throw new Error("unit fixture missing");
		delete unit.runIndexReceipt;
		unit.phase = "shutdown_ready";
		return { value: undefined, changed: true };
	});
	expect(isProjectCleanupCatalog(legacy.host.catalog)).toBe(true);
	const plan = await legacy.service.collect({ trigger: "project_start", mode: "dry-run" });
	expect(plan.actions).toEqual([]);
	expect(plan.blockers).toContainEqual({ unitId: "worker", reason: "run-index-not-complete" });
	await expect(
		legacy.service.recordRunIndexClosure(
			legacyUnitIds.leaseId,
			legacyUnitIds.childId,
			{ sessionId: "session", teamId: "team", sessionDirId: "resume", originalRunId: "run-original" },
			{ state: "complete", runIds: ["run-original"], closedAt: NOW },
		),
	).rejects.toBeInstanceOf(ProjectCleanupConflictError);

	const recovery = harness();
	const recoveryUnit = await registerRunUnit(recovery.host, recovery.service);
	await recovery.host.transact((catalog) => {
		const unit = catalog.units[0];
		if (!unit) throw new Error("unit fixture missing");
		delete unit.runIndexReceipt;
		unit.phase = "recovery";
		catalog.transactions.push({
			transactionId: "legacy-recovery",
			planId: "a".repeat(64),
			trigger: "manual",
			createdAt: NOW,
			state: "recovery",
			actions: [
				{
					actionId: "legacy-action",
					kind: "runDir",
					path: runDirPath(unit.childId),
					unitIds: [unit.childId],
					expectedIdentity: FILE_ID,
					trashName: "legacy-trash",
					state: "pending",
				},
			],
		});
		return { value: undefined, changed: true };
	});
	await expect(recovery.service.recover("legacy-recovery", "a".repeat(64))).rejects.toBeInstanceOf(
		ProjectCleanupEvidenceError,
	);
	expect(recovery.host.executed).toEqual([]);
	expect(recoveryUnit.childId).toBe("worker");

	const indexOnly = harness();
	const readyUnit = await registerRunUnit(indexOnly.host, indexOnly.service);
	await indexOnly.service.recordRunIndexClosure(
		readyUnit.leaseId,
		readyUnit.childId,
		bindingFor(unitAt(indexOnly.host)),
		completeClosure(unitAt(indexOnly.host)),
	);
	await indexOnly.service.markShutdownReady(readyUnit.leaseId, readyUnit.childId);
	const proofless = await indexOnly.service.collect({ trigger: "project_start", mode: "dry-run" });
	expect(proofless.actions).toEqual([]);
	expect(proofless.blockers).toContainEqual({ unitId: "worker", reason: "session-owner-unknown" });
	expect(proofless.blockers).toContainEqual({ unitId: "worker", reason: "process-resource-unknown" });
	expect(proofless.blockers).toContainEqual({ unitId: "worker", reason: "reference-proof-unavailable" });
	expect(indexOnly.host.executed).toEqual([]);
});

it("persists native protocol provenance only at the original OPEN to COMPLETE transition", async () => {
	const { host, service } = harness();
	const { leaseId, childId } = await registerRunUnit(host, service);
	const unit = unitAt(host);
	const closure = completeClosure(unit);
	await service.recordRunIndexClosure(leaseId, childId, bindingFor(unit), closure, "child-quiesced-v1");
	expect(hasCompleteNativeCleanupRunIndexReceipt(unitAt(host))).toBe(true);
	const receipt = structuredClone(unitAt(host).runIndexReceipt);
	await service.recordRunIndexClosure(leaseId, childId, bindingFor(unitAt(host)), closure, "child-quiesced-v1");
	expect(unitAt(host).runIndexReceipt).toEqual(receipt);
	const corrupt = structuredClone(host.catalog);
	if (corrupt.units[0]?.runIndexReceipt?.state !== "complete") throw new Error("Missing complete fixture");
	Reflect.set(corrupt.units[0].runIndexReceipt, "producerProof", "unverified-text");
	expect(isProjectCleanupCatalog(corrupt)).toBe(false);
});
it("cannot retrospectively turn an old COMPLETE receipt into native producer evidence", async () => {
	const { host, service } = harness();
	const { leaseId, childId } = await registerRunUnit(host, service);
	const unit = unitAt(host);
	const closure = completeClosure(unit);
	await service.recordRunIndexClosure(leaseId, childId, bindingFor(unit), closure);
	expect(hasCompleteCleanupRunIndexReceipt(unitAt(host))).toBe(true);
	expect(hasCompleteNativeCleanupRunIndexReceipt(unitAt(host))).toBe(false);
	await expect(
		service.recordRunIndexClosure(leaseId, childId, bindingFor(unitAt(host)), closure, "child-quiesced-v1"),
	).rejects.toThrow(/terminal/);
	expect(hasCompleteNativeCleanupRunIndexReceipt(unitAt(host))).toBe(false);
});
it("bounds never-launched provenance to the original sole run and rejects provenance on INCOMPLETE", async () => {
	const { host, service } = harness();
	const { leaseId, childId } = await registerRunUnit(host, service);
	const unit = unitAt(host);
	await expect(
		service.recordRunIndexClosure(
			leaseId,
			childId,
			bindingFor(unit),
			{ state: "incomplete", reason: "observation-failed", closedAt: NOW },
			"child-quiesced-v1",
		),
	).rejects.toThrow(/provenance/);
	await service.addRun(leaseId, childId, "run-next");
	await expect(
		service.recordRunIndexClosure(
			leaseId,
			childId,
			bindingFor(unitAt(host)),
			completeClosure(unitAt(host)),
			"never-launched-v1",
		),
	).rejects.toThrow(/provenance/);
	expect(unitAt(host).runIndexReceipt?.state).toBe("open");
});
