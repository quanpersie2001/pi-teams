import { expect, it } from "vitest";
import {
	type CleanupReferenceEvidence,
	ProjectCleanupConfirmationError,
	ProjectCleanupConflictError,
	type ProjectCleanupEvidence,
	ProjectCleanupEvidenceError,
	type ProjectCleanupHost,
	ProjectCleanupService,
	type ProjectCleanupTransactionResult,
} from "../../extension-src/pi-teams/app/project-cleanup-service.js";
import {
	assertProjectCleanupCatalog,
	type CleanupDirectoryRef,
	type CleanupDisposalReceiptV1,
	type CleanupLegacyCandidate,
	type CleanupNeverLaunchedReceiptV1,
	type CleanupOwnerProof,
	type CleanupPathInspection,
	type CleanupReferenceProof,
	type CleanupRuntimeUnitV1,
	type CleanupSessionLeaseV1,
	emptyProjectCleanupCatalog,
	isProjectCleanupCatalog,
	PROJECT_CLEANUP_MAX_PATH_FENCES,
	PROJECT_CLEANUP_MAX_SESSIONS,
	type ProjectCleanupCatalogV1,
	parseProjectCleanupCatalog,
	runDirPath,
	sessionDirPath,
} from "../../extension-src/pi-teams/domain/project-cleanup.js";

const HOST_ID = { pid: 123, birthId: "birth-123", nonce: "123e4567-e89b-12d3-a456-426614174000" };
const FILE_ID = { dev: "1", ino: "2" };
const NOW = 1_700_000_000_000;

class FakeCleanupHost implements ProjectCleanupHost {
	readonly root = "/temporary/project/.pi/teams";
	catalog: ProjectCleanupCatalogV1 = emptyProjectCleanupCatalog("fixture-root", true);
	readonly directories = new Map<string, CleanupPathInspection>();
	readonly artifacts = new Map<string, number>();
	readonly owners = new Map<string, CleanupOwnerProof>();
	readonly resources = new Map<string, "disposed" | "live" | "unknown">();
	readonly references = new Map<string, CleanupReferenceEvidence>();
	legacy: CleanupLegacyCandidate[] = [];
	knownPaths = new Set<string>();
	applied: string[] = [];
	onExecute?: () => void;
	gate?: Promise<void>;
	inspectionGate?: Promise<void>;
	ownerGate?: Promise<void>;
	scanGate?: Promise<void>;
	onScanLegacy?: () => void;
	onFencedCommit?: (catalog: ProjectCleanupCatalogV1) => void;
	onInspect?: () => void;
	onProveOwner?: () => void;
	ownerCalls = 0;
	finalReferenceReads = 0;
	publicationGateHeld = false;
	failOnceAfterQuarantine = false;
	private publicationTail: Promise<void> = Promise.resolve();

	async readCatalog(): Promise<ProjectCleanupCatalogV1> {
		return structuredClone(this.catalog);
	}

	async transact<T>(operation: (catalog: ProjectCleanupCatalogV1) => ProjectCleanupTransactionResult<T>): Promise<T> {
		return this.commitTransaction(operation);
	}

	async transactFencedClaim<T>(
		operation: (catalog: ProjectCleanupCatalogV1) => ProjectCleanupTransactionResult<T>,
	): Promise<T> {
		return this.withPublicationGate(() => {
			const value = this.commitTransaction(operation);
			this.onFencedCommit?.(this.catalog);
			return value;
		});
	}

	async publishReference(childId: string, evidence: CleanupReferenceEvidence): Promise<void> {
		await this.withPublicationGate(() => {
			this.references.set(childId, structuredClone(evidence));
		});
	}

	private async withPublicationGate<T>(operation: () => T): Promise<T> {
		const previous = this.publicationTail;
		let release!: () => void;
		this.publicationTail = new Promise<void>((resolve) => {
			release = resolve;
		});
		await previous;
		this.publicationGateHeld = true;
		try {
			return operation();
		} finally {
			this.publicationGateHeld = false;
			release();
		}
	}

	private commitTransaction<T>(operation: (catalog: ProjectCleanupCatalogV1) => ProjectCleanupTransactionResult<T>): T {
		const next = structuredClone(this.catalog);
		const result = operation(next);
		if (result.changed) {
			next.generation++;
			assertProjectCleanupCatalog(next);
			this.catalog = next;
		}
		return result.value;
	}

	async scanLegacy(knownPaths: ReadonlySet<string>, limit: number) {
		this.knownPaths = new Set(knownPaths);
		this.onScanLegacy?.();
		if (this.scanGate) await this.scanGate;
		return { candidates: this.legacy.slice(0, limit), truncated: this.legacy.length > limit };
	}

	async inspectDirectory(ref: CleanupDirectoryRef): Promise<CleanupPathInspection | undefined> {
		this.onInspect?.();
		if (this.inspectionGate) await this.inspectionGate;
		const path = ref.kind === "runDir" ? runDirPath(ref.childId) : sessionDirPath(ref.sessionDirId ?? "");
		const row = this.directories.get(path);
		return row && structuredClone(row);
	}

	async inspectArtifact(_unit: CleanupRuntimeUnitV1, path: string) {
		const bytes = this.artifacts.get(path);
		return bytes === undefined ? undefined : { bytes };
	}

	async executeAction(transactionId: string, actionId: string): Promise<void> {
		this.onExecute?.();
		if (this.gate) await this.gate;
		await this.transact((catalog) => {
			const action = catalog.transactions
				.find((row) => row.transactionId === transactionId)
				?.actions.find((row) => row.actionId === actionId);
			if (!action) throw new Error("missing fake action");
			if (this.failOnceAfterQuarantine) {
				this.failOnceAfterQuarantine = false;
				action.state = "quarantined";
				return { value: undefined, changed: true };
			}
			action.state = "removed";
			this.applied.push(action.path);
			return { value: undefined, changed: true };
		});
		const stillQuarantined = this.catalog.transactions
			.find((row) => row.transactionId === transactionId)
			?.actions.some((row) => row.actionId === actionId && row.state === "quarantined");
		if (stillQuarantined) throw new Error("simulated crash after quarantine");
	}
}

function createHarness(
	options: {
		debugRetentionMs?: number;
		maxDebugBytes?: number;
		finalReferences?: false | ((unit: CleanupRuntimeUnitV1) => unknown);
	} = {},
) {
	const host = new FakeCleanupHost();
	const evidence: ProjectCleanupEvidence = {
		proveSessionOwner: async (lease) => {
			host.ownerCalls++;
			host.onProveOwner?.();
			if (host.ownerGate) await host.ownerGate;
			return host.owners.get(lease.leaseId) ?? "dead";
		},
		proveResourceDisposed: async (unit) => host.resources.get(unit.childId) ?? "disposed",
		readReferences: async (unit) =>
			host.references.get(unit.childId) ?? {
				runDir: "clear" as CleanupReferenceProof,
				sessionDir: "clear" as CleanupReferenceProof,
				outputs: "handed_off",
			},
	};
	if (options.finalReferences !== false)
		evidence.readReferencesSync = (unit) => {
			host.finalReferenceReads++;
			if (!host.publicationGateHeld) throw new Error("final reference proof ran outside the publication gate");
			if (options.finalReferences) return options.finalReferences(unit);
			return (
				host.references.get(unit.childId) ?? {
					runDir: "clear",
					sessionDir: "clear",
					outputs: "handed_off",
				}
			);
		};
	const service = new ProjectCleanupService({
		host,
		now: () => NOW,
		...(options.debugRetentionMs !== undefined ? { debugRetentionMs: options.debugRetentionMs } : {}),
		...(options.maxDebugBytes !== undefined ? { maxDebugBytes: options.maxDebugBytes } : {}),
		evidence,
	});
	return { host, service };
}

async function addLease(service: ProjectCleanupService, n = 1): Promise<string> {
	return service.registerSession({ sessionId: `session-${n}`, teamId: "team", identity: HOST_ID });
}

function fillSessionCapacity(host: FakeCleanupHost): void {
	const leases: CleanupSessionLeaseV1[] = Array.from({ length: PROJECT_CLEANUP_MAX_SESSIONS }, (_, index) => ({
		leaseId: `lease-${index}`,
		sessionId: `session-${index}`,
		teamId: "team",
		identity: { ...HOST_ID },
		state: "active",
		createdAt: 1,
	}));
	host.catalog.sessions = leases;
	for (const lease of leases) host.owners.set(lease.leaseId, "unknown");
}

async function addUnit(
	host: FakeCleanupHost,
	service: ProjectCleanupService,
	leaseId: string,
	childId: string,
	options: { sessionDirId?: string; membershipId?: string; ready?: boolean; runId?: string } = {},
): Promise<void> {
	const sessionDirId = options.sessionDirId ?? childId;
	const runId = options.runId ?? `run-${childId}`;
	await service.registerUnit({
		leaseId,
		teamId: "team",
		childId,
		sessionDirId,
		membershipId: options.membershipId ?? `member-${childId}`,
		runId,
	});
	for (const path of new Set([runDirPath(childId), sessionDirPath(sessionDirId)])) {
		if (!host.directories.has(path))
			host.directories.set(path, {
				identity: { ...FILE_ID, ino: String(host.directories.size + 1) },
				bytes: 100,
				entries: 1,
			});
	}
	await service.markUnitActive(leaseId, childId);
	if (options.ready !== false) {
		const unit = host.catalog.units.find((row) => row.childId === childId);
		if (!unit?.runIndexReceipt) throw new Error("fixture open run-index receipt missing");
		await service.recordRunIndexClosure(
			leaseId,
			childId,
			{
				sessionId: unit.sessionId,
				teamId: unit.teamId,
				sessionDirId: unit.sessionDirId,
				...(unit.membershipId !== undefined ? { membershipId: unit.membershipId } : {}),
				originalRunId: unit.runIndexReceipt.originalRunId,
			},
			{ state: "complete", runIds: [...unit.runIds].sort(), closedAt: NOW },
		);
		await service.markShutdownReady(leaseId, childId);
	}
}

it("strictly validates versioned catalogs, identities, path ownership, and unknown fields", () => {
	const catalog = emptyProjectCleanupCatalog("fixture-root");
	catalog.sessions.push({
		leaseId: "lease-1",
		sessionId: "session-1",
		teamId: "team",
		identity: HOST_ID,
		state: "active",
		createdAt: NOW,
	});
	catalog.units.push({
		childId: "child-1",
		leaseId: "lease-1",
		sessionId: "session-1",
		teamId: "team",
		sessionDirId: "resume-1",
		runIds: [],
		phase: "shutdown_ready",
		runDirRemoved: false,
		sessionDirRemoved: false,
		pins: [],
		updatedAt: NOW,
		runDirIdentity: FILE_ID,
		sessionDirIdentity: FILE_ID,
	});
	assertProjectCleanupCatalog(catalog);
	const unknownVersion = structuredClone(catalog) as ProjectCleanupCatalogV1 & { future?: boolean };
	(unknownVersion as { version: number }).version = 3;
	expect(isProjectCleanupCatalog(unknownVersion)).toBe(false);
	const unknownKey = structuredClone(catalog) as ProjectCleanupCatalogV1 & { unsafe?: string };
	unknownKey.unsafe = "ignored?";
	expect(isProjectCleanupCatalog(unknownKey)).toBe(false);
	const emptyDeviceId = structuredClone(catalog);
	const recordedUnit = emptyDeviceId.units.at(0);
	if (!recordedUnit?.runDirIdentity) throw new Error("fixture identity missing");
	recordedUnit.runDirIdentity.dev = "";
	expect(isProjectCleanupCatalog(emptyDeviceId)).toBe(false);
	const badNonce = structuredClone(catalog);
	const badNonceLease = badNonce.sessions.at(0);
	if (!badNonceLease) throw new Error("fixture lease missing");
	badNonceLease.identity.nonce = "not-a-unique-nonce";
	expect(isProjectCleanupCatalog(badNonce)).toBe(false);
	const wrongActionPath = structuredClone(catalog);
	wrongActionPath.transactions.push({
		transactionId: "tx-1",
		planId: "a".repeat(64),
		trigger: "manual",
		createdAt: NOW,
		state: "collecting",
		actions: [
			{
				actionId: "action-1",
				kind: "runDir",
				path: "sessions/other",
				unitIds: ["child-1"],
				expectedIdentity: FILE_ID,
				trashName: "trash-1",
				state: "pending",
			},
		],
	});
	expect(isProjectCleanupCatalog(wrongActionPath)).toBe(false);
});

it("normalizes V1 removed-path knowledge without claiming complete history", () => {
	const legacy = emptyProjectCleanupCatalog("legacy-root");
	legacy.sessions.push({
		leaseId: "lease-1",
		sessionId: "session-1",
		teamId: "team",
		identity: HOST_ID,
		state: "active",
		createdAt: NOW,
	});
	legacy.units.push({
		childId: "removed-child",
		leaseId: "lease-1",
		sessionId: "session-1",
		teamId: "team",
		sessionDirId: "resume-1",
		runIds: [],
		phase: "private_collected",
		runDirRemoved: true,
		sessionDirRemoved: false,
		pins: [],
		updatedAt: NOW,
	});
	const raw = structuredClone(legacy) as unknown as Record<string, unknown>;
	raw.version = 1;
	delete raw.pathFences;
	delete raw.pathFenceHistoryComplete;
	expect(isProjectCleanupCatalog(raw)).toBe(false);
	const normalized = parseProjectCleanupCatalog(raw);
	expect(normalized.version).toBe(2);
	expect(normalized.pathFences).toEqual([runDirPath("removed-child")]);
	expect(normalized.pathFenceHistoryComplete).toBe(false);
});

it("strictly validates and round-trips run- and membership-bound disposal receipts", () => {
	const catalog = emptyProjectCleanupCatalog("receipt-root");
	catalog.sessions.push({
		leaseId: "lease-1",
		sessionId: "session-1",
		teamId: "team",
		identity: HOST_ID,
		state: "active",
		createdAt: NOW,
	});
	const receipt: CleanupDisposalReceiptV1 = {
		kind: "verified-process-disposal",
		runId: "run-1",
		membershipId: "member-1",
		verifiedAt: NOW,
	};
	catalog.units.push({
		childId: "child-1",
		leaseId: "lease-1",
		sessionId: "session-1",
		teamId: "team",
		membershipId: "member-1",
		sessionDirId: "child-1",
		runIds: ["run-1"],
		phase: "shutdown_ready",
		runDirRemoved: false,
		sessionDirRemoved: false,
		pins: [],
		updatedAt: NOW,
		disposalReceipt: receipt,
	});
	assertProjectCleanupCatalog(catalog);
	expect(isProjectCleanupCatalog(structuredClone(catalog))).toBe(true);

	const unknownRun = structuredClone(catalog);
	const unknownRunUnit = unknownRun.units[0];
	if (!unknownRunUnit?.disposalReceipt) throw new Error("receipt fixture missing");
	unknownRunUnit.disposalReceipt.runId = "unknown-run";
	expect(isProjectCleanupCatalog(unknownRun)).toBe(false);

	const wrongMember = structuredClone(catalog);
	const wrongMemberUnit = wrongMember.units[0];
	if (!wrongMemberUnit?.disposalReceipt) throw new Error("receipt fixture missing");
	wrongMemberUnit.disposalReceipt.membershipId = "another-member";
	expect(isProjectCleanupCatalog(wrongMember)).toBe(false);

	const malformed = structuredClone(catalog) as ProjectCleanupCatalogV1 & {
		units: Array<CleanupRuntimeUnitV1 & { unexpected?: boolean }>;
	};
	const malformedUnit = malformed.units[0];
	if (!malformedUnit?.disposalReceipt) throw new Error("receipt fixture missing");
	malformedUnit.disposalReceipt = { ...malformedUnit.disposalReceipt, unexpected: true } as never;
	expect(isProjectCleanupCatalog(malformed)).toBe(false);

	const ambiguous = structuredClone(catalog);
	ambiguous.units.push({
		childId: "child-2",
		leaseId: "lease-1",
		sessionId: "session-1",
		teamId: "team",
		membershipId: "member-2",
		sessionDirId: "child-2",
		runIds: ["run-1"],
		phase: "active",
		runDirRemoved: false,
		sessionDirRemoved: false,
		pins: [],
		updatedAt: NOW,
	});
	expect(isProjectCleanupCatalog(ambiguous)).toBe(false);
});

it("accepts scoped identities and rejects malformed scopes before catalog mutation", async () => {
	const { host, service } = createHarness();
	const scoped = { ...HOST_ID, hostId: "a".repeat(64) };
	await service.registerSession({ sessionId: "scoped-session", teamId: "team", identity: scoped });
	expect(host.catalog.sessions[0]?.identity).toEqual(scoped);
	for (const hostId of ["", "A".repeat(64), "a".repeat(65), "foreign-host"])
		await expect(
			service.registerSession({ sessionId: "bad-session", teamId: "team", identity: { ...HOST_ID, hostId } }),
		).rejects.toBeInstanceOf(TypeError);
	expect(host.catalog.sessions).toHaveLength(1);
});

it("registers an active lead-only lease and ends it without requiring runtime units", async () => {
	const { host, service } = createHarness();
	const leaseId = await addLease(service);
	expect(host.catalog.sessions[0]).toMatchObject({ leaseId, sessionId: "session-1", state: "active" });
	await expect(service.endSession(leaseId)).rejects.toBeInstanceOf(ProjectCleanupConflictError);
	await service.beginSessionEnding(leaseId);
	await service.endSession(leaseId);
	expect(host.catalog.sessions).toEqual([]);
	await expect(service.registerUnit({ leaseId, teamId: "team", childId: "late" })).rejects.toBeInstanceOf(
		ProjectCleanupConflictError,
	);
});

it("makes exclusive session registration opt-in and requires positive death for the same native session", async () => {
	for (const proof of ["live", "unknown"] as const) {
		const { host, service } = createHarness();
		const priorLeaseId = await service.registerSession({
			sessionId: "native-session",
			teamId: "prior-team",
			identity: HOST_ID,
		});
		host.owners.set(priorLeaseId, proof);
		await expect(
			service.registerSession({
				sessionId: "native-session",
				teamId: "new-team",
				identity: HOST_ID,
				exclusive: true,
			}),
		).rejects.toBeInstanceOf(ProjectCleanupConflictError);
		expect(host.catalog.sessions).toHaveLength(1);
		expect(host.ownerCalls).toBe(1);

		// Omitting the opt-in preserves legacy behavior, including no liveness probe.
		await service.registerSession({ sessionId: "native-session", teamId: "default-team", identity: HOST_ID });
		expect(host.catalog.sessions).toHaveLength(2);
		expect(host.ownerCalls).toBe(1);
	}

	const dead = createHarness();
	const priorLeaseId = await dead.service.registerSession({
		sessionId: "native-session",
		teamId: "prior-team",
		identity: HOST_ID,
	});
	await dead.service.registerUnit({ leaseId: priorLeaseId, teamId: "prior-team", childId: "old-child" });
	dead.host.owners.set(priorLeaseId, "dead");
	const priorLease = structuredClone(dead.host.catalog.sessions[0]);
	const priorUnit = structuredClone(dead.host.catalog.units[0]);
	const newLeaseId = await dead.service.registerSession({
		sessionId: "native-session",
		teamId: "new-team",
		identity: HOST_ID,
		exclusive: true,
	});
	expect(dead.host.catalog.sessions).toContainEqual(priorLease);
	expect(dead.host.catalog.sessions.some((lease) => lease.leaseId === newLeaseId)).toBe(true);
	expect(dead.host.catalog.units).toEqual([priorUnit]);
	expect(dead.host.applied).toEqual([]);
});

it("allows exclusive registration for a different native session without probing unrelated owners", async () => {
	const { host, service } = createHarness();
	const priorLeaseId = await service.registerSession({
		sessionId: "native-session-old",
		teamId: "prior-team",
		identity: HOST_ID,
	});
	host.owners.set(priorLeaseId, "live");
	const newLeaseId = await service.registerSession({
		sessionId: "native-session-new",
		teamId: "new-team",
		identity: HOST_ID,
		exclusive: true,
	});
	expect(host.catalog.sessions.some((lease) => lease.leaseId === newLeaseId)).toBe(true);
	expect(host.ownerCalls).toBe(0);
});

it("rechecks exclusive ownership after proof so concurrent empty-snapshot claims cannot both win", async () => {
	const { host, service } = createHarness();
	const input = { sessionId: "native-session", teamId: "team", identity: HOST_ID, exclusive: true };
	const claims = await Promise.allSettled([service.registerSession(input), service.registerSession(input)]);
	expect(claims.filter((claim) => claim.status === "fulfilled")).toHaveLength(1);
	expect(claims.filter((claim) => claim.status === "rejected")).toHaveLength(1);
	expect(host.catalog.sessions).toHaveLength(1);
	expect(host.catalog.sessions[0]?.sessionId).toBe("native-session");
});

it("rejects an exclusive claim when a same-session lease identity or state changes during proof", async () => {
	for (const change of ["identity", "state"] as const) {
		const { host, service } = createHarness();
		const priorLeaseId = await service.registerSession({
			sessionId: "native-session",
			teamId: "prior-team",
			identity: HOST_ID,
		});
		host.owners.set(priorLeaseId, "dead");
		const started = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		host.ownerGate = gate.promise;
		host.onProveOwner = () => started.resolve();
		const claim = service.registerSession({
			sessionId: "native-session",
			teamId: "new-team",
			identity: HOST_ID,
			exclusive: true,
		});
		await started.promise;
		if (change === "state") await service.beginSessionEnding(priorLeaseId);
		else
			await host.transact((catalog) => {
				const lease = catalog.sessions.find((row) => row.leaseId === priorLeaseId);
				if (!lease) throw new Error("exclusive owner fixture missing");
				lease.identity.nonce = "223e4567-e89b-12d3-a456-426614174000";
				return { value: undefined, changed: true };
			});
		gate.resolve();
		await expect(claim).rejects.toBeInstanceOf(ProjectCleanupConflictError);
		expect(host.catalog.sessions).toHaveLength(1);
		if (change === "state") expect(host.catalog.sessions[0]?.state).toBe("ending");
		else expect(host.catalog.sessions[0]?.identity.nonce).toBe("223e4567-e89b-12d3-a456-426614174000");
	}
});

it("rejects equal-sized exclusive owner-set changes caused by ended-unit transitions", async () => {
	const { host, service } = createHarness();
	const leases: string[] = [];
	for (const childId of ["old-child", "other-child"]) {
		const leaseId = await service.registerSession({ sessionId: "native-session", teamId: "team", identity: HOST_ID });
		leases.push(leaseId);
		await addUnit(host, service, leaseId, childId);
		await service.beginSessionEnding(leaseId);
		await service.endSession(leaseId);
	}
	const collectChild = (childId: string) =>
		host.transact((catalog) => {
			for (const unit of catalog.units) unit.phase = unit.childId === childId ? "collecting" : "shutdown_ready";
			catalog.transactions = [
				{
					transactionId: "collection",
					planId: "a".repeat(64),
					trigger: "manual",
					createdAt: NOW,
					state: "collecting",
					actions: [
						{
							actionId: "action",
							kind: "runDir",
							path: runDirPath(childId),
							unitIds: [childId],
							expectedIdentity: FILE_ID,
							trashName: "quarantine",
							state: "pending",
						},
					],
				},
			];
			return { value: undefined, changed: true };
		});
	await collectChild("old-child");
	const oldLeaseId = leases[0];
	const otherLeaseId = leases[1];
	if (!oldLeaseId || !otherLeaseId) throw new Error("missing owner fixtures");
	host.owners.set(oldLeaseId, "dead");
	host.owners.set(otherLeaseId, "live");
	const started = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	host.onProveOwner = () => started.resolve();
	host.ownerGate = gate.promise;
	const claim = service.registerSession({
		sessionId: "native-session",
		teamId: "new-team",
		identity: HOST_ID,
		exclusive: true,
	});
	await started.promise;
	await collectChild("other-child");
	gate.resolve();
	await expect(claim).rejects.toBeInstanceOf(ProjectCleanupConflictError);
	expect(host.ownerCalls).toBe(1);
	expect(host.catalog.sessions).toHaveLength(2);
});

it("fails closed when exclusive registration requires more than eight owner proofs", async () => {
	const { host, service } = createHarness();
	await host.transact((catalog) => {
		for (let index = 0; index < 9; index++)
			catalog.sessions.push({
				leaseId: `owner-${index}`,
				sessionId: "native-session",
				teamId: `team-${index}`,
				identity: { ...HOST_ID, nonce: `123e4567-e89b-12d3-a456-42661417400${index}` },
				state: "active",
				createdAt: 1,
			});
		return { value: undefined, changed: true };
	});
	for (const lease of host.catalog.sessions) host.owners.set(lease.leaseId, "dead");
	await expect(
		service.registerSession({
			sessionId: "native-session",
			teamId: "new-team",
			identity: HOST_ID,
			exclusive: true,
		}),
	).rejects.toBeInstanceOf(ProjectCleanupConflictError);
	expect(host.ownerCalls).toBeLessThanOrEqual(8);
	expect(host.catalog.sessions).toHaveLength(9);
});

it("shares the eight-probe exclusive registration bound with capacity reaping and retries", async () => {
	const { host, service } = createHarness();
	fillSessionCapacity(host);
	host.owners.set("lease-0", "dead");
	const leaseId = await service.registerSession({
		sessionId: "session-0",
		teamId: "new-team",
		identity: HOST_ID,
		exclusive: true,
	});
	expect(host.ownerCalls).toBeLessThanOrEqual(8);
	expect(host.catalog.sessions).toHaveLength(PROJECT_CLEANUP_MAX_SESSIONS);
	expect(host.catalog.sessions.some((lease) => lease.leaseId === leaseId)).toBe(true);
	for (let index = 1; index < PROJECT_CLEANUP_MAX_SESSIONS; index++)
		expect(host.catalog.sessions.some((lease) => lease.leaseId === `lease-${index}`)).toBe(true);
});

it("treats missing, throwing, and timed-out exclusive owner proofs as conflicts", async () => {
	const cases: Array<{ name: string; service: ProjectCleanupService }> = [];
	for (const proof of [
		{ name: "missing", evidence: undefined },
		{
			name: "throwing",
			evidence: {
				proveSessionOwner: async () => {
					throw new Error("probe failed");
				},
			},
		},
		{ name: "timed-out", evidence: { proveSessionOwner: async () => new Promise<"dead">(() => {}) } },
	]) {
		const host = new FakeCleanupHost();
		host.catalog.sessions.push({
			leaseId: `prior-${proof.name}`,
			sessionId: "native-session",
			teamId: "prior-team",
			identity: HOST_ID,
			state: "active",
			createdAt: 1,
		});
		cases.push({
			name: proof.name,
			service: new ProjectCleanupService({
				host,
				now: () => NOW,
				...(proof.evidence !== undefined ? { evidence: proof.evidence } : {}),
			}),
		});
	}
	for (const { name, service } of cases)
		await expect(
			service.registerSession({
				sessionId: "native-session",
				teamId: "new-team",
				identity: HOST_ID,
				exclusive: true,
			}),
			name,
		).rejects.toBeInstanceOf(ProjectCleanupConflictError);
});

it("reclaims only positively-dead unitless active and ending leases at capacity", async () => {
	const { host, service } = createHarness();
	fillSessionCapacity(host);
	host.owners.set("lease-0", "dead");
	host.owners.set("lease-1", "dead");
	await host.transact((catalog) => {
		const endingLease = catalog.sessions.find((lease) => lease.leaseId === "lease-1");
		if (!endingLease) throw new Error("ending lease fixture missing");
		endingLease.state = "ending";
		return { value: undefined, changed: true };
	});

	const registeredLease = await service.registerSession({
		sessionId: "new-session",
		teamId: "team",
		identity: HOST_ID,
	});
	const remainingIds = host.catalog.sessions.map((lease) => lease.leaseId);
	expect(remainingIds).not.toContain("lease-0");
	expect(remainingIds).not.toContain("lease-1");
	expect(remainingIds).toContain(registeredLease);
	expect(host.catalog.sessions).toHaveLength(PROJECT_CLEANUP_MAX_SESSIONS - 1);
	expect(host.ownerCalls).toBe(8);
});

it("protects live and unknown owners regardless of lease age", async () => {
	for (const proof of ["live", "unknown"] as const) {
		const { host, service } = createHarness();
		fillSessionCapacity(host);
		host.owners.set("lease-0", proof);
		await expect(
			service.registerSession({ sessionId: "new-session", teamId: "team", identity: HOST_ID }),
		).rejects.toThrow("session lease limit reached");
		expect(host.catalog.sessions).toHaveLength(PROJECT_CLEANUP_MAX_SESSIONS);
		expect(host.catalog.sessions.some((lease) => lease.leaseId === "lease-0")).toBe(true);
		expect(host.ownerCalls).toBe(8);
	}
});

it("pages bounded owner probes across capacity registration retries", async () => {
	const { host, service } = createHarness();
	fillSessionCapacity(host);
	host.owners.set("lease-8", "dead");
	const input = { sessionId: "new-session", teamId: "team", identity: HOST_ID };

	await expect(service.registerSession(input)).rejects.toThrow("session lease limit reached");
	expect(host.ownerCalls).toBe(8);
	expect(host.catalog.sessions).toHaveLength(PROJECT_CLEANUP_MAX_SESSIONS);

	const registeredLease = await service.registerSession(input);
	expect(host.ownerCalls).toBe(16);
	expect(host.catalog.sessions).toHaveLength(PROJECT_CLEANUP_MAX_SESSIONS);
	expect(host.catalog.sessions.some((lease) => lease.leaseId === "lease-8")).toBe(false);
	expect(host.catalog.sessions.some((lease) => lease.leaseId === registeredLease)).toBe(true);
});

it("protects unit-bearing leases and leases referenced by recovery transactions", async () => {
	const withUnit = createHarness();
	fillSessionCapacity(withUnit.host);
	withUnit.host.owners.set("lease-0", "dead");
	await withUnit.service.registerUnit({ leaseId: "lease-0", teamId: "team", childId: "protected-unit" });
	await expect(
		withUnit.service.registerSession({ sessionId: "new-session", teamId: "team", identity: HOST_ID }),
	).rejects.toThrow("session lease limit reached");
	expect(withUnit.host.catalog.sessions.some((lease) => lease.leaseId === "lease-0")).toBe(true);
	expect(withUnit.host.catalog.units.some((unit) => unit.childId === "protected-unit")).toBe(true);

	const withRecovery = createHarness();
	fillSessionCapacity(withRecovery.host);
	withRecovery.host.owners.set("lease-0", "dead");
	await withRecovery.service.registerUnit({ leaseId: "lease-1", teamId: "team", childId: "recovery-unit" });
	await withRecovery.host.transact((catalog) => {
		const unit = catalog.units.find((row) => row.childId === "recovery-unit");
		if (!unit) throw new Error("recovery unit fixture missing");
		unit.phase = "recovery";
		catalog.transactions.push({
			transactionId: "recovery-tx",
			planId: "a".repeat(64),
			trigger: "manual",
			target: { leaseId: "lease-0" },
			createdAt: NOW,
			state: "recovery",
			actions: [
				{
					actionId: "recovery-action",
					kind: "runDir",
					path: runDirPath(unit.childId),
					unitIds: [unit.childId],
					expectedIdentity: FILE_ID,
					trashName: "recovery-trash",
					state: "pending",
				},
			],
		});
		return { value: undefined, changed: true };
	});
	assertProjectCleanupCatalog(withRecovery.host.catalog);
	await expect(
		withRecovery.service.registerSession({ sessionId: "new-session", teamId: "team", identity: HOST_ID }),
	).rejects.toThrow("session lease limit reached");
	expect(withRecovery.host.catalog.sessions.some((lease) => lease.leaseId === "lease-0")).toBe(true);
	expect(
		withRecovery.host.catalog.transactions.some((transaction) => transaction.transactionId === "recovery-tx"),
	).toBe(true);
});

it("revalidates lease identity and unit absence after asynchronous dead-owner proof", async () => {
	const withUnitRace = createHarness();
	fillSessionCapacity(withUnitRace.host);
	withUnitRace.host.owners.set("lease-0", "dead");
	let releaseUnitProof!: () => void;
	let unitProofStarted!: () => void;
	const unitProofStartedPromise = new Promise<void>((resolve) => {
		unitProofStarted = resolve;
	});
	withUnitRace.host.ownerGate = new Promise<void>((resolve) => {
		releaseUnitProof = resolve;
	});
	withUnitRace.host.onProveOwner = unitProofStarted;
	const unitRaceRegistration = withUnitRace.service.registerSession({
		sessionId: "new-session",
		teamId: "team",
		identity: HOST_ID,
	});
	await unitProofStartedPromise;
	await withUnitRace.service.registerUnit({ leaseId: "lease-0", teamId: "team", childId: "raced-unit" });
	releaseUnitProof();
	await expect(unitRaceRegistration).rejects.toThrow("session lease limit reached");
	expect(withUnitRace.host.catalog.sessions.some((lease) => lease.leaseId === "lease-0")).toBe(true);
	expect(withUnitRace.host.catalog.units.some((unit) => unit.childId === "raced-unit")).toBe(true);

	const withIdentityRace = createHarness();
	fillSessionCapacity(withIdentityRace.host);
	withIdentityRace.host.owners.set("lease-0", "dead");
	let releaseIdentityProof!: () => void;
	let identityProofStarted!: () => void;
	const identityProofStartedPromise = new Promise<void>((resolve) => {
		identityProofStarted = resolve;
	});
	withIdentityRace.host.ownerGate = new Promise<void>((resolve) => {
		releaseIdentityProof = resolve;
	});
	withIdentityRace.host.onProveOwner = identityProofStarted;
	const identityRaceRegistration = withIdentityRace.service.registerSession({
		sessionId: "new-session",
		teamId: "team",
		identity: HOST_ID,
	});
	await identityProofStartedPromise;
	await withIdentityRace.host.transact((catalog) => {
		const lease = catalog.sessions.find((row) => row.leaseId === "lease-0");
		if (!lease) throw new Error("identity-race lease fixture missing");
		lease.identity.nonce = "223e4567-e89b-12d3-a456-426614174000";
		return { value: undefined, changed: true };
	});
	releaseIdentityProof();
	await expect(identityRaceRegistration).rejects.toThrow("session lease limit reached");
	expect(withIdentityRace.host.catalog.sessions.find((lease) => lease.leaseId === "lease-0")?.identity.nonce).toBe(
		"223e4567-e89b-12d3-a456-426614174000",
	);
});

it("does not reap a lease whose host scope changed during owner proof", async () => {
	const { host, service } = createHarness();
	fillSessionCapacity(host);
	const lease = host.catalog.sessions[0];
	if (!lease) throw new Error("Missing scoped lease fixture");
	lease.identity.hostId = "a".repeat(64);
	host.owners.set(lease.leaseId, "dead");
	const started = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	host.ownerGate = gate.promise;
	host.onProveOwner = () => started.resolve();
	const registration = service.registerSession({ sessionId: "new-session", teamId: "team", identity: HOST_ID });
	await started.promise;
	await host.transact((catalog) => {
		const current = catalog.sessions[0];
		if (!current) throw new Error("Missing scoped lease fixture");
		current.identity.hostId = "b".repeat(64);
		return { value: undefined, changed: true };
	});
	gate.resolve();
	await expect(registration).rejects.toThrow("session lease limit reached");
	expect(host.catalog.sessions[0]?.identity.hostId).toBe("b".repeat(64));
});

it("records trusted disposal receipts idempotently without replacing run-index state", async () => {
	const { host, service } = createHarness();
	const leaseId = await addLease(service);
	await addUnit(host, service, leaseId, "worker", { ready: false, runId: "run-worker" });
	const receipt: CleanupDisposalReceiptV1 = {
		kind: "verified-process-disposal",
		runId: "run-worker",
		membershipId: "member-worker",
		verifiedAt: NOW,
	};
	const originalRunIds = [...(host.catalog.units[0]?.runIds ?? [])];
	const originalRunIndex = structuredClone(host.catalog.units[0]?.runIndexReceipt);
	const initialGeneration = host.catalog.generation;
	await service.recordDisposal(leaseId, "worker", receipt);
	const recorded = host.catalog.units[0];
	expect(recorded?.disposalReceipt).toEqual(receipt);
	expect(recorded?.runIndexReceipt).toEqual(originalRunIndex);
	expect(recorded?.phase).toBe("active");
	expect(recorded?.runIds).toEqual(originalRunIds);
	expect(host.catalog.generation).toBe(initialGeneration + 1);

	await service.recordDisposal(leaseId, "worker", receipt);
	expect(host.catalog.generation).toBe(initialGeneration + 1);
	await expect(service.recordDisposal(leaseId, "worker", { ...receipt, verifiedAt: NOW - 1 })).rejects.toBeInstanceOf(
		ProjectCleanupConflictError,
	);
	await expect(service.addRun(leaseId, "worker", "late-run")).rejects.toBeInstanceOf(ProjectCleanupConflictError);
	expect(host.catalog.units[0]?.disposalReceipt).toEqual(receipt);
	expect(host.catalog.units[0]?.runIds).toEqual(originalRunIds);
});

it("rejects malformed, unknown, wrong-member, and ambiguous receipts atomically", async () => {
	const { host, service } = createHarness();
	const leaseId = await addLease(service);
	await addUnit(host, service, leaseId, "first", { runId: "run-first" });
	await addUnit(host, service, leaseId, "second", { runId: "run-second" });
	const initialGeneration = host.catalog.generation;
	const base = { kind: "verified-process-disposal", runId: "run-first", verifiedAt: NOW } as const;
	await expect(service.recordDisposal(leaseId, "first", { ...base, unexpected: true } as never)).rejects.toThrow(
		/Invalid verified process-disposal receipt/,
	);
	await expect(service.recordDisposal(leaseId, "first", { ...base, runId: "unknown-run" })).rejects.toBeInstanceOf(
		ProjectCleanupConflictError,
	);
	await expect(service.recordDisposal(leaseId, "first", { ...base, runId: "run-second" })).rejects.toBeInstanceOf(
		ProjectCleanupConflictError,
	);
	await expect(
		service.recordDisposal(leaseId, "first", { ...base, membershipId: "wrong-member" }),
	).rejects.toBeInstanceOf(ProjectCleanupConflictError);
	await expect(service.recordDisposal(leaseId, "first", { ...base, verifiedAt: Number.MAX_VALUE })).rejects.toThrow(
		/Invalid verified process-disposal receipt/,
	);
	expect(host.catalog.generation).toBe(initialGeneration);
	expect(host.catalog.units.every((unit) => unit.disposalReceipt === undefined)).toBe(true);

	const ambiguous = createHarness();
	const ambiguousLease = await addLease(ambiguous.service);
	await addUnit(ambiguous.host, ambiguous.service, ambiguousLease, "first", { runId: "shared-run", ready: false });
	await addUnit(ambiguous.host, ambiguous.service, ambiguousLease, "second", { runId: "shared-run", ready: false });
	const ambiguousGeneration = ambiguous.host.catalog.generation;
	await expect(
		ambiguous.service.recordDisposal(ambiguousLease, "first", {
			kind: "verified-process-disposal",
			runId: "shared-run",
			membershipId: "member-first",
			verifiedAt: NOW,
		}),
	).rejects.toBeInstanceOf(ProjectCleanupConflictError);
	expect(ambiguous.host.catalog.generation).toBe(ambiguousGeneration);
	expect(ambiguous.host.catalog.units.every((unit) => unit.disposalReceipt === undefined)).toBe(true);
});

it("strictly validates optional never-launched receipts without breaking legacy units", () => {
	const catalog = emptyProjectCleanupCatalog("never-launched-root");
	catalog.sessions.push({
		leaseId: "lease-1",
		sessionId: "session-1",
		teamId: "team",
		identity: HOST_ID,
		state: "active",
		createdAt: NOW,
	});
	const receipt: CleanupNeverLaunchedReceiptV1 = {
		kind: "verified-never-launched",
		runId: "run-1",
		membershipId: "member-1",
		observedAt: NOW,
	};
	catalog.units.push({
		childId: "child-1",
		leaseId: "lease-1",
		sessionId: "session-1",
		teamId: "team",
		membershipId: "member-1",
		sessionDirId: "child-1",
		runIds: ["run-1"],
		phase: "provisioning",
		runDirRemoved: false,
		sessionDirRemoved: false,
		pins: [],
		updatedAt: NOW,
		neverLaunchedReceipt: receipt,
	});
	assertProjectCleanupCatalog(catalog);
	expect(isProjectCleanupCatalog(structuredClone(catalog))).toBe(true);
	const legacy = structuredClone(catalog);
	delete legacy.units[0]?.neverLaunchedReceipt;
	expect(isProjectCleanupCatalog(legacy)).toBe(true);

	const unknownKey = structuredClone(catalog);
	const unitWithUnknownReceiptKey = unknownKey.units[0];
	if (!unitWithUnknownReceiptKey?.neverLaunchedReceipt) throw new Error("never-launched receipt fixture missing");
	unitWithUnknownReceiptKey.neverLaunchedReceipt = {
		...unitWithUnknownReceiptKey.neverLaunchedReceipt,
		unexpected: true,
	} as never;
	expect(isProjectCleanupCatalog(unknownKey)).toBe(false);

	const invalidTimestamp = structuredClone(catalog);
	const timestampUnit = invalidTimestamp.units[0];
	if (!timestampUnit?.neverLaunchedReceipt) throw new Error("never-launched receipt fixture missing");
	timestampUnit.neverLaunchedReceipt.observedAt = Number.MAX_VALUE;
	expect(isProjectCleanupCatalog(invalidTimestamp)).toBe(false);
	const fractionalTimestamp = structuredClone(catalog);
	const fractionalUnit = fractionalTimestamp.units[0];
	if (!fractionalUnit?.neverLaunchedReceipt) throw new Error("never-launched receipt fixture missing");
	fractionalUnit.neverLaunchedReceipt.observedAt = 1.5;
	expect(isProjectCleanupCatalog(fractionalTimestamp)).toBe(false);
	const unsafeRunId = structuredClone(catalog);
	const unsafeRunUnit = unsafeRunId.units[0];
	if (!unsafeRunUnit?.neverLaunchedReceipt) throw new Error("never-launched receipt fixture missing");
	unsafeRunUnit.neverLaunchedReceipt.runId = "x".repeat(129);
	expect(isProjectCleanupCatalog(unsafeRunId)).toBe(false);

	const omittedMembership = structuredClone(catalog);
	const omittedMembershipUnit = omittedMembership.units[0];
	if (!omittedMembershipUnit?.neverLaunchedReceipt) throw new Error("never-launched receipt fixture missing");
	delete omittedMembershipUnit.membershipId;
	delete omittedMembershipUnit.neverLaunchedReceipt.membershipId;
	expect(isProjectCleanupCatalog(omittedMembership)).toBe(true);

	const invalidMembership = structuredClone(catalog);
	const membershipUnit = invalidMembership.units[0];
	if (!membershipUnit?.neverLaunchedReceipt) throw new Error("never-launched receipt fixture missing");
	membershipUnit.neverLaunchedReceipt.membershipId = "another-member";
	expect(isProjectCleanupCatalog(invalidMembership)).toBe(false);

	const unknownRun = structuredClone(catalog);
	const unknownRunUnit = unknownRun.units[0];
	if (!unknownRunUnit?.neverLaunchedReceipt) throw new Error("never-launched receipt fixture missing");
	unknownRunUnit.neverLaunchedReceipt.runId = "unknown-run";
	expect(isProjectCleanupCatalog(unknownRun)).toBe(false);

	const multipleUnitRuns = structuredClone(catalog);
	const multiRunUnit = multipleUnitRuns.units[0];
	if (!multiRunUnit) throw new Error("never-launched unit fixture missing");
	multiRunUnit.runIds.push("run-2");
	expect(isProjectCleanupCatalog(multipleUnitRuns)).toBe(false);

	const ambiguous = structuredClone(catalog);
	ambiguous.units.push({
		childId: "child-2",
		leaseId: "lease-1",
		sessionId: "session-1",
		teamId: "team",
		membershipId: "member-2",
		sessionDirId: "child-2",
		runIds: ["run-1"],
		phase: "active",
		runDirRemoved: false,
		sessionDirRemoved: false,
		pins: [],
		updatedAt: NOW,
	});
	expect(isProjectCleanupCatalog(ambiguous)).toBe(false);

	const dualReceipt = structuredClone(catalog);
	const dualUnit = dualReceipt.units[0];
	if (!dualUnit) throw new Error("never-launched unit fixture missing");
	dualUnit.disposalReceipt = { kind: "verified-process-disposal", runId: "run-1", verifiedAt: NOW };
	expect(isProjectCleanupCatalog(dualReceipt)).toBe(false);
});

it("records never-launched control-flow evidence idempotently without lifecycle side effects", async () => {
	const { host, service } = createHarness();
	const leaseId = await addLease(service);
	await addUnit(host, service, leaseId, "worker", { ready: false, runId: "run-worker" });
	const receipt: CleanupNeverLaunchedReceiptV1 = {
		kind: "verified-never-launched",
		runId: "run-worker",
		membershipId: "member-worker",
		observedAt: NOW,
	};
	const originalRunIds = [...(host.catalog.units[0]?.runIds ?? [])];
	const originalRunIndex = structuredClone(host.catalog.units[0]?.runIndexReceipt);
	const initialGeneration = host.catalog.generation;
	await service.recordNeverLaunched(leaseId, "worker", receipt);
	const recorded = host.catalog.units[0];
	expect(recorded?.neverLaunchedReceipt).toEqual(receipt);
	expect(recorded?.runIndexReceipt).toEqual(originalRunIndex);
	expect(recorded?.phase).toBe("active");
	expect(recorded?.runIds).toEqual(originalRunIds);
	expect(recorded?.runDirRemoved).toBe(false);
	expect(recorded?.sessionDirRemoved).toBe(false);
	expect(host.catalog.transactions).toEqual([]);
	expect(host.applied).toEqual([]);
	expect(host.catalog.generation).toBe(initialGeneration + 1);

	await service.recordNeverLaunched(leaseId, "worker", receipt);
	expect(host.catalog.generation).toBe(initialGeneration + 1);
	await expect(
		service.recordNeverLaunched(leaseId, "worker", { ...receipt, observedAt: NOW - 1 }),
	).rejects.toBeInstanceOf(ProjectCleanupConflictError);
	await expect(service.addRun(leaseId, "worker", "late-run")).rejects.toBeInstanceOf(ProjectCleanupConflictError);
	await expect(
		service.recordDisposal(leaseId, "worker", {
			kind: "verified-process-disposal",
			runId: "run-worker",
			membershipId: "member-worker",
			verifiedAt: NOW,
		}),
	).rejects.toBeInstanceOf(ProjectCleanupConflictError);
	expect(host.catalog.units[0]?.neverLaunchedReceipt).toEqual(receipt);
	expect(host.catalog.units[0]?.disposalReceipt).toBeUndefined();
	expect(host.catalog.units[0]?.phase).toBe("active");
	expect(host.catalog.units[0]?.runIds).toEqual(originalRunIds);
});

it("rejects malformed, ambiguous, mismatched, and non-sole never-launched run associations atomically", async () => {
	const { host, service } = createHarness();
	const leaseId = await addLease(service);
	await addUnit(host, service, leaseId, "first", { ready: false, runId: "run-first" });
	await addUnit(host, service, leaseId, "second", { runId: "run-second" });
	const initialGeneration = host.catalog.generation;
	const base = { kind: "verified-never-launched", runId: "run-first", observedAt: NOW } as const;
	await expect(service.recordNeverLaunched(leaseId, "first", { ...base, unexpected: true } as never)).rejects.toThrow(
		/Invalid verified never-launched receipt/,
	);
	await expect(
		service.recordNeverLaunched(leaseId, "first", { ...base, observedAt: Number.MAX_VALUE }),
	).rejects.toThrow(/Invalid verified never-launched receipt/);
	await expect(service.recordNeverLaunched(leaseId, "first", { ...base, runId: "unknown-run" })).rejects.toBeInstanceOf(
		ProjectCleanupConflictError,
	);
	await expect(service.recordNeverLaunched(leaseId, "first", { ...base, runId: "run-second" })).rejects.toBeInstanceOf(
		ProjectCleanupConflictError,
	);
	await expect(
		service.recordNeverLaunched(leaseId, "first", { ...base, membershipId: "wrong-member" }),
	).rejects.toBeInstanceOf(ProjectCleanupConflictError);
	await expect(service.recordNeverLaunched(leaseId, "first", base)).rejects.toBeInstanceOf(ProjectCleanupConflictError);
	await service.addRun(leaseId, "first", "later-run");
	await expect(
		service.recordNeverLaunched(leaseId, "first", { ...base, membershipId: "member-first" }),
	).rejects.toBeInstanceOf(ProjectCleanupConflictError);
	expect(host.catalog.units.every((unit) => unit.neverLaunchedReceipt === undefined)).toBe(true);

	const noRun = createHarness();
	const noRunLease = await addLease(noRun.service);
	await noRun.service.registerUnit({ leaseId: noRunLease, teamId: "team", childId: "no-run" });
	await expect(
		noRun.service.recordNeverLaunched(noRunLease, "no-run", {
			kind: "verified-never-launched",
			runId: "missing-run",
			observedAt: NOW,
		}),
	).rejects.toBeInstanceOf(ProjectCleanupConflictError);

	const ambiguous = createHarness();
	const ambiguousLease = await addLease(ambiguous.service);
	await addUnit(ambiguous.host, ambiguous.service, ambiguousLease, "first", { runId: "shared-run", ready: false });
	await addUnit(ambiguous.host, ambiguous.service, ambiguousLease, "second", { runId: "shared-run", ready: false });
	const ambiguousGeneration = ambiguous.host.catalog.generation;
	await expect(
		ambiguous.service.recordNeverLaunched(ambiguousLease, "first", {
			kind: "verified-never-launched",
			runId: "shared-run",
			membershipId: "member-first",
			observedAt: NOW,
		}),
	).rejects.toBeInstanceOf(ProjectCleanupConflictError);
	expect(ambiguous.host.catalog.generation).toBe(ambiguousGeneration);
	expect(ambiguous.host.catalog.units.every((unit) => unit.neverLaunchedReceipt === undefined)).toBe(true);
	expect(host.catalog.generation).toBe(initialGeneration + 1);
});

it("keeps receipt and run-index races atomic and freezes activation after no-launch proof", async () => {
	const racing = createHarness();
	const leaseId = await addLease(racing.service);
	await addUnit(racing.host, racing.service, leaseId, "worker", { ready: false, runId: "run-worker" });
	const receipt: CleanupNeverLaunchedReceiptV1 = {
		kind: "verified-never-launched",
		runId: "run-worker",
		membershipId: "member-worker",
		observedAt: NOW,
	};
	const outcomes = await Promise.allSettled([
		racing.service.recordNeverLaunched(leaseId, "worker", receipt),
		racing.service.addRun(leaseId, "worker", "raced-run"),
	]);
	expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
	expect(outcomes.filter((outcome) => outcome.status === "rejected")).toHaveLength(1);
	const racedUnit = racing.host.catalog.units[0];
	if (!racedUnit) throw new Error("never-launched race unit missing");
	expect(racedUnit.phase).toBe("active");
	if (racedUnit.neverLaunchedReceipt) expect(racedUnit.runIds).toEqual(["run-worker"]);
	else expect(racedUnit.runIds).toEqual(["run-worker", "raced-run"]);
	expect(racedUnit.disposalReceipt).toBeUndefined();

	const receiptRace = createHarness();
	const receiptLease = await addLease(receiptRace.service);
	await addUnit(receiptRace.host, receiptRace.service, receiptLease, "worker", {
		ready: false,
		runId: "run-worker",
	});
	const receiptOutcomes = await Promise.allSettled([
		receiptRace.service.recordNeverLaunched(receiptLease, "worker", receipt),
		receiptRace.service.recordDisposal(receiptLease, "worker", {
			kind: "verified-process-disposal",
			runId: "run-worker",
			membershipId: "member-worker",
			verifiedAt: NOW,
		}),
	]);
	expect(receiptOutcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
	expect(receiptOutcomes.filter((outcome) => outcome.status === "rejected")).toHaveLength(1);
	expect(
		Boolean(receiptRace.host.catalog.units[0]?.neverLaunchedReceipt) !==
			Boolean(receiptRace.host.catalog.units[0]?.disposalReceipt),
	).toBe(true);

	const disposalFirst = createHarness();
	const disposalLease = await addLease(disposalFirst.service);
	await addUnit(disposalFirst.host, disposalFirst.service, disposalLease, "worker", { runId: "run-worker" });
	await disposalFirst.service.recordDisposal(disposalLease, "worker", {
		kind: "verified-process-disposal",
		runId: "run-worker",
		membershipId: "member-worker",
		verifiedAt: NOW,
	});
	await expect(disposalFirst.service.recordNeverLaunched(disposalLease, "worker", receipt)).rejects.toBeInstanceOf(
		ProjectCleanupConflictError,
	);
	expect(disposalFirst.host.catalog.units[0]?.disposalReceipt?.runId).toBe("run-worker");
	expect(disposalFirst.host.catalog.units[0]?.neverLaunchedReceipt).toBeUndefined();

	const activation = createHarness();
	const activationLease = await addLease(activation.service);
	await activation.service.registerUnit({
		leaseId: activationLease,
		teamId: "team",
		childId: "provisioning",
		membershipId: "member-provisioning",
		runId: "run-provisioning",
	});
	activation.host.directories.set("sessions/provisioning", { identity: FILE_ID, bytes: 10, entries: 1 });
	let release!: () => void;
	let started!: () => void;
	const inspectionStarted = new Promise<void>((resolve) => {
		started = resolve;
	});
	activation.host.inspectionGate = new Promise<void>((resolve) => {
		release = resolve;
	});
	activation.host.onInspect = () => started();
	const activating = activation.service.markUnitActive(activationLease, "provisioning");
	await inspectionStarted;
	await activation.service.recordNeverLaunched(activationLease, "provisioning", {
		kind: "verified-never-launched",
		runId: "run-provisioning",
		membershipId: "member-provisioning",
		observedAt: NOW,
	});
	release();
	await expect(activating).rejects.toBeInstanceOf(ProjectCleanupConflictError);
	expect(activation.host.catalog.units[0]?.phase).toBe("provisioning");
	expect(activation.host.catalog.units[0]?.neverLaunchedReceipt?.runId).toBe("run-provisioning");
});

it("keeps permanent path fences after pruning and rejects both reused role paths", async () => {
	const { host, service } = createHarness();
	const leaseId = await addLease(service);
	await addUnit(host, service, leaseId, "worker", { sessionDirId: "resume" });
	await service.collect({
		trigger: "teammate_shutdown",
		mode: "apply",
		target: { leaseId, membershipId: "member-worker" },
	});
	expect(host.catalog.units).toEqual([]);
	expect(host.catalog.transactions).toEqual([]);
	expect(host.catalog.pathFences).toEqual([runDirPath("worker"), sessionDirPath("resume")].sort());

	// A new inode at either old path does not make that generated name reusable.
	host.directories.set(runDirPath("worker"), { identity: { ...FILE_ID, ino: "new-run" }, bytes: 1, entries: 1 });
	host.directories.set(sessionDirPath("resume"), {
		identity: { ...FILE_ID, ino: "new-session" },
		bytes: 1,
		entries: 1,
	});
	await expect(service.registerUnit({ leaseId, teamId: "team", childId: "worker" })).rejects.toBeInstanceOf(
		ProjectCleanupConflictError,
	);
	await expect(
		service.registerUnit({ leaseId, teamId: "team", childId: "replacement", sessionDirId: "resume" }),
	).rejects.toBeInstanceOf(ProjectCleanupConflictError);
});

it("keeps removed transaction actions fenced until finish commits", async () => {
	const { host, service } = createHarness();
	const leaseId = await addLease(service);
	await addUnit(host, service, leaseId, "worker", { sessionDirId: "resume" });
	const executeAction = host.executeAction.bind(host);
	const removedAction = Promise.withResolvers<void>();
	const continueCollection = Promise.withResolvers<void>();
	let paused = false;
	host.executeAction = async (transactionId, actionId) => {
		await executeAction(transactionId, actionId);
		if (paused) return;
		const action = host.catalog.transactions
			.find((transaction) => transaction.transactionId === transactionId)
			?.actions.find((candidate) => candidate.actionId === actionId);
		if (action?.state === "removed") {
			paused = true;
			removedAction.resolve();
			await continueCollection.promise;
		}
	};
	const collection = service.collect({
		trigger: "teammate_shutdown",
		mode: "apply",
		target: { leaseId, membershipId: "member-worker" },
	});
	await removedAction.promise;
	const transaction = host.catalog.transactions[0];
	expect(transaction?.actions[0]?.state).toBe("removed");
	await expect(
		service.registerUnit({ leaseId, teamId: "team", childId: "replacement", sessionDirId: "worker" }),
	).rejects.toBeInstanceOf(ProjectCleanupConflictError);
	continueCollection.resolve();
	await collection;
});

it("allows an unfenced shared session retained by a sibling owner", async () => {
	const { host, service } = createHarness();
	const ownerLease = await addLease(service, 1);
	const siblingLease = await addLease(service, 2);
	await addUnit(host, service, ownerLease, "owner", { sessionDirId: "shared" });
	await addUnit(host, service, siblingLease, "sibling", { sessionDirId: "shared", ready: false });
	await service.collect({
		trigger: "teammate_shutdown",
		mode: "apply",
		target: { leaseId: ownerLease, membershipId: "member-owner" },
	});
	expect(host.catalog.pathFences).toEqual([runDirPath("owner")]);
	expect(host.catalog.units.map((unit) => unit.childId)).toEqual(["owner", "sibling"]);
	await service.registerUnit({ leaseId: siblingLease, teamId: "team", childId: "new-owner", sessionDirId: "shared" });
});

it("refuses path-fence capacity exhaustion before executing any action", async () => {
	const { host, service } = createHarness();
	const leaseId = await addLease(service);
	await addUnit(host, service, leaseId, "worker", { sessionDirId: "resume" });
	host.catalog.pathFences = Array.from(
		{ length: PROJECT_CLEANUP_MAX_PATH_FENCES },
		(_, index) => `sessions/fence-${String(index).padStart(4, "0")}`,
	);
	await expect(service.collect({ trigger: "project_start", mode: "apply" })).rejects.toThrow(/capacity is exhausted/);
	expect(host.applied).toEqual([]);
	expect(host.catalog.transactions).toEqual([]);
	expect(host.catalog.pathFences).toHaveLength(PROJECT_CLEANUP_MAX_PATH_FENCES);
});

it("does not let never-launched proof authorize readiness, output handoff, or collection", async () => {
	const { host, service } = createHarness();
	const leaseId = await addLease(service);
	await addUnit(host, service, leaseId, "worker", { ready: false, runId: "run-worker" });
	await service.recordNeverLaunched(leaseId, "worker", {
		kind: "verified-never-launched",
		runId: "run-worker",
		membershipId: "member-worker",
		observedAt: NOW,
	});
	host.references.set("worker", { runDir: "clear", sessionDir: "clear", outputs: "blocked" });
	const report = await service.collect({ trigger: "project_start", mode: "dry-run" });
	expect(host.catalog.units[0]?.phase).toBe("active");
	expect(report.actions).toEqual([]);
	expect(report.blockers).toContainEqual({ unitId: "worker", reason: "unit-not-shutdown-ready" });
	expect(report.blockers).toContainEqual({ unitId: "worker", reason: "output-handoff-blocked" });
	expect(host.catalog.transactions).toEqual([]);
	expect(host.applied).toEqual([]);
});

it("fences activation when disposal is recorded during its asynchronous inspection", async () => {
	const { host, service } = createHarness();
	const leaseId = await addLease(service);
	await service.registerUnit({
		leaseId,
		teamId: "team",
		childId: "provisioning",
		membershipId: "member-provisioning",
		runId: "run-provisioning",
	});
	host.directories.set("sessions/provisioning", { identity: FILE_ID, bytes: 10, entries: 1 });
	let release!: () => void;
	let started!: () => void;
	const inspectStarted = new Promise<void>((resolve) => {
		started = resolve;
	});
	host.inspectionGate = new Promise<void>((resolve) => {
		release = resolve;
	});
	host.onInspect = () => started();
	const activation = service.markUnitActive(leaseId, "provisioning");
	await inspectStarted;
	await service.recordDisposal(leaseId, "provisioning", {
		kind: "verified-process-disposal",
		runId: "run-provisioning",
		membershipId: "member-provisioning",
		verifiedAt: NOW,
	});
	release();
	await expect(activation).rejects.toBeInstanceOf(ProjectCleanupConflictError);
	expect(host.catalog.units[0]?.phase).toBe("provisioning");
	expect(host.catalog.units[0]?.disposalReceipt?.runId).toBe("run-provisioning");
});

it("does not let a receipt substitute for independent owner, resource, reference, or output evidence", async () => {
	const host = new FakeCleanupHost();
	const service = new ProjectCleanupService({ host, now: () => NOW });
	const leaseId = await addLease(service);
	await addUnit(host, service, leaseId, "worker", { runId: "run-worker" });
	await service.recordDisposal(leaseId, "worker", {
		kind: "verified-process-disposal",
		runId: "run-worker",
		membershipId: "member-worker",
		verifiedAt: NOW,
	});
	const plan = await service.collect({ trigger: "project_start", mode: "dry-run" });
	expect(plan.actions).toEqual([]);
	expect(plan.blockers).toContainEqual({ unitId: "worker", reason: "session-owner-unknown" });
	expect(plan.blockers).toContainEqual({ unitId: "worker", reason: "process-resource-unknown" });
	expect(plan.blockers).toContainEqual({ unitId: "worker", reason: "reference-proof-unavailable" });
});

it("fences activation and run admission once session ending begins", async () => {
	const { host, service } = createHarness();
	const leaseId = await addLease(service);
	await service.registerUnit({ leaseId, teamId: "team", childId: "provisioning" });
	host.directories.set("sessions/provisioning", { identity: FILE_ID, bytes: 10, entries: 1 });
	let release!: () => void;
	let started!: () => void;
	host.inspectionGate = new Promise<void>((resolve) => {
		release = resolve;
	});
	host.onInspect = () => started();
	const inspectStarted = new Promise<void>((resolve) => {
		started = resolve;
	});
	const activation = service.markUnitActive(leaseId, "provisioning");
	await inspectStarted;
	await service.beginSessionEnding(leaseId);
	release();
	await expect(activation).rejects.toBeInstanceOf(ProjectCleanupConflictError);
	await expect(service.addRun(leaseId, "provisioning", "late-run")).rejects.toBeInstanceOf(ProjectCleanupConflictError);
});

it("fences admission while an exact collection action is in progress", async () => {
	const { host, service } = createHarness();
	const leaseId = await addLease(service);
	await addUnit(host, service, leaseId, "worker", { sessionDirId: "resume", runId: "run-worker" });
	let release!: () => void;
	let started!: () => void;
	const startedPromise = new Promise<void>((resolve) => {
		started = resolve;
	});
	host.gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	host.onExecute = started;
	const collection = service.collect({
		trigger: "teammate_shutdown",
		mode: "apply",
		target: { leaseId, membershipId: "member-worker" },
	});
	await startedPromise;
	await expect(service.registerUnit({ leaseId, teamId: "team", childId: "resume" })).rejects.toBeInstanceOf(
		ProjectCleanupConflictError,
	);
	await expect(
		service.recordDisposal(leaseId, "worker", {
			kind: "verified-process-disposal",
			runId: "run-worker",
			membershipId: "member-worker",
			verifiedAt: NOW,
		}),
	).rejects.toBeInstanceOf(ProjectCleanupConflictError);
	await expect(
		service.recordNeverLaunched(leaseId, "worker", {
			kind: "verified-never-launched",
			runId: "run-worker",
			membershipId: "member-worker",
			observedAt: NOW,
		}),
	).rejects.toBeInstanceOf(ProjectCleanupConflictError);
	release();
	await collection;
});

it("rejects unknown modes instead of interpreting them as destructive apply", async () => {
	const { host, service } = createHarness();
	const lease = await addLease(service);
	await addUnit(host, service, lease, "worker");
	await expect(service.collect({ trigger: "project_start", mode: "aply" } as never)).rejects.toThrow(
		/Invalid project cleanup/,
	);
	await expect(service.collect({ trigger: "unknown", mode: "apply" } as never)).rejects.toThrow(
		/Invalid project cleanup/,
	);
	expect(host.applied).toEqual([]);
});

it("throttles empty startup sweeps without mutating dry runs", async () => {
	const { host, service } = createHarness();
	const before = structuredClone(host.catalog);
	await service.collect({ trigger: "project_start", mode: "dry-run" });
	expect(host.catalog).toEqual(before);
	await service.collect({ trigger: "project_start", mode: "apply" });
	expect(host.catalog.lastAutomaticSweepAt).toBe(NOW);
	const next = await service.collect({ trigger: "project_start", mode: "dry-run" });
	expect(next.blockers).toContainEqual({ reason: "project-start-sweep-throttled" });
});

it("fails closed when apply lacks the fenced claim port or final synchronous reference evidence", async () => {
	const missingPort = createHarness();
	const missingPortLease = await addLease(missingPort.service);
	await addUnit(missingPort.host, missingPort.service, missingPortLease, "missing-port");
	Object.defineProperty(missingPort.host, "transactFencedClaim", { value: undefined });
	await expect(missingPort.service.collect({ trigger: "project_start", mode: "apply" })).rejects.toBeInstanceOf(
		ProjectCleanupConflictError,
	);
	expect(missingPort.host.catalog.transactions).toEqual([]);
	expect(missingPort.host.applied).toEqual([]);

	const missingProof = createHarness({ finalReferences: false });
	const missingProofLease = await addLease(missingProof.service);
	await addUnit(missingProof.host, missingProof.service, missingProofLease, "missing-proof");
	await expect(missingProof.service.collect({ trigger: "project_start", mode: "apply" })).rejects.toBeInstanceOf(
		ProjectCleanupEvidenceError,
	);
	expect(missingProof.host.catalog.transactions).toEqual([]);
	expect(missingProof.host.applied).toEqual([]);
});

const invalidFinalEvidenceCases: Array<[string, (unit: CleanupRuntimeUnitV1) => unknown]> = [
	[
		"throwing",
		(): unknown => {
			throw new Error("reference adapter failed");
		},
	],
	["thenable", async () => ({ runDir: "clear", sessionDir: "clear", outputs: "handed_off" })],
	["missing", () => undefined],
	["invalid", () => ({ runDir: "clear", sessionDir: "unknown", outputs: "handed_off" })],
	["contradictory", () => ({ runDir: "referenced", sessionDir: "clear", outputs: "handed_off" })],
];

it.each(invalidFinalEvidenceCases)(
	"rejects %s final reference evidence before persisting a collecting claim",
	async (_name, proof) => {
		const { host, service } = createHarness({ finalReferences: proof });
		const leaseId = await addLease(service);
		await addUnit(host, service, leaseId, "worker");
		await expect(service.collect({ trigger: "project_start", mode: "apply" })).rejects.toBeInstanceOf(
			ProjectCleanupEvidenceError,
		);
		expect(host.catalog.transactions).toEqual([]);
		expect(host.catalog.units[0]?.phase).toBe("shutdown_ready");
		expect(host.applied).toEqual([]);
	},
);

it("sees a reference published after planning and before the fenced claim without claiming or executing", async () => {
	const { host, service } = createHarness();
	const leaseId = await addLease(service);
	await addUnit(host, service, leaseId, "worker");
	const scanStarted = Promise.withResolvers<void>();
	const continueScan = Promise.withResolvers<void>();
	host.scanGate = continueScan.promise;
	host.onScanLegacy = () => scanStarted.resolve();

	const applying = service.collect({ trigger: "project_start", mode: "apply" });
	await scanStarted.promise;
	await host.publishReference("worker", { runDir: "referenced", sessionDir: "clear", outputs: "handed_off" });
	continueScan.resolve();
	await expect(applying).rejects.toBeInstanceOf(ProjectCleanupEvidenceError);
	expect(host.finalReferenceReads).toBe(1);
	expect(host.catalog.transactions).toEqual([]);
	expect(host.catalog.units[0]?.phase).toBe("shutdown_ready");
	expect(host.applied).toEqual([]);
});

it("applies only the clear candidate path while retaining an explicitly referenced sibling path", async () => {
	const { host, service } = createHarness();
	const leaseId = await addLease(service);
	await addUnit(host, service, leaseId, "worker", { sessionDirId: "resume" });
	host.references.set("worker", {
		runDir: "referenced",
		sessionDir: "clear",
		outputs: "handed_off",
	});
	const report = await service.collect({
		trigger: "teammate_shutdown",
		mode: "apply",
		target: { leaseId, membershipId: "member-worker" },
	});
	expect(report.actions.map((action) => action.path)).toEqual([sessionDirPath("resume")]);
	expect(host.applied).toEqual([sessionDirPath("resume")]);
	expect(host.catalog.units[0]).toMatchObject({
		phase: "private_collected",
		runDirRemoved: false,
		sessionDirRemoved: true,
	});
});

it.each(["claim", "postclaim"] as const)("protects every aliased directory role at %s", async (stage) => {
	const { host, service } = createHarness(
		stage === "claim"
			? { finalReferences: () => ({ runDir: "clear", sessionDir: "referenced", outputs: "handed_off" }) }
			: {},
	);
	const leaseId = await addLease(service);
	await addUnit(host, service, leaseId, "aliased");
	if (stage === "postclaim")
		host.onFencedCommit = () => {
			host.references.set("aliased", { runDir: "clear", sessionDir: "referenced", outputs: "handed_off" });
		};
	await expect(service.collect({ trigger: "project_start", mode: "apply" })).rejects.toBeInstanceOf(
		ProjectCleanupEvidenceError,
	);
	expect(host.applied).toEqual([]);
	expect(host.directories.has(runDirPath("aliased"))).toBe(true);
	if (stage === "claim") {
		expect(host.catalog.transactions).toEqual([]);
		expect(host.catalog.units[0]?.phase).toBe("shutdown_ready");
	} else expect(host.catalog.transactions[0]?.state).toBe("recovery");
});

it("runs final evidence and persists the collecting fence inside the fake publication gate", async () => {
	const { host, service } = createHarness();
	const leaseId = await addLease(service);
	await addUnit(host, service, leaseId, "worker");
	let committedUnderGate = false;
	host.onFencedCommit = (catalog) => {
		committedUnderGate ||=
			host.publicationGateHeld &&
			catalog.units.some((unit) => unit.childId === "worker" && unit.phase === "collecting") &&
			catalog.transactions.some((transaction) => transaction.state === "collecting");
	};
	await service.collect({ trigger: "project_start", mode: "apply" });
	expect(host.finalReferenceReads).toBe(1);
	expect(committedUnderGate).toBe(true);
	expect(host.applied).toHaveLength(1);
});

it("requires the exact current plan for manual apply", async () => {
	const { host, service } = createHarness();
	const leaseId = await addLease(service);
	await addUnit(host, service, leaseId, "worker");
	const target = { childIds: ["worker"] };
	const plan = await service.collect({ trigger: "manual", mode: "dry-run", target });
	await expect(service.collect({ trigger: "manual", mode: "apply", target })).rejects.toBeInstanceOf(
		ProjectCleanupConfirmationError,
	);
	await expect(
		service.collect({ trigger: "manual", mode: "apply", target, confirmPlanId: "0".repeat(64) }),
	).rejects.toBeInstanceOf(ProjectCleanupConfirmationError);
	expect(host.applied).toEqual([]);
	const applied = await service.collect({ trigger: "manual", mode: "apply", target, confirmPlanId: plan.planId });
	expect(applied.applied.length).toBeGreaterThan(0);
	expect(host.applied.length).toBe(applied.actions.length);
});

it("fails closed on live/unknown owners and unresolved resource, output, or path proofs", async () => {
	for (const unsafe of [
		"live-owner",
		"unknown-owner",
		"live-resource",
		"unknown-resource",
		"output",
		"run-reference",
		"session-reference",
	] as const) {
		const { host, service } = createHarness();
		const leaseId = await addLease(service);
		await addUnit(host, service, leaseId, "worker");
		const unit = host.catalog.units.at(0);
		if (!unit) throw new Error("fixture unit missing");
		if (unsafe === "live-owner") host.owners.set(leaseId, "live");
		if (unsafe === "unknown-owner") host.owners.set(leaseId, "unknown");
		if (unsafe === "live-resource" || unsafe === "unknown-resource")
			host.resources.set(unit.childId, unsafe === "live-resource" ? "live" : "unknown");
		const refs =
			unsafe === "output"
				? { outputs: "blocked" as const }
				: unsafe === "run-reference"
					? { runDir: "referenced" as const }
					: unsafe === "session-reference"
						? { sessionDir: "unknown" as const }
						: {};
		host.references.set(unit.childId, {
			runDir: "clear",
			sessionDir: "clear",
			outputs: "handed_off",
			...refs,
		});
		const report = await service.collect({ trigger: "project_start", mode: "dry-run" });
		const forbiddenPath =
			unsafe === "run-reference"
				? runDirPath(unit.childId)
				: unsafe === "session-reference"
					? sessionDirPath(unit.sessionDirId)
					: undefined;
		if (forbiddenPath)
			expect(
				report.actions.some((action) => action.path === forbiddenPath),
				unsafe,
			).toBe(false);
		else expect(report.actions, unsafe).toEqual([]);
		expect(host.applied, unsafe).toEqual([]);
	}
});

it("permits only exact targeted shutdown with live session owner and consumed unpinned output", async () => {
	const { host, service } = createHarness();
	const leaseId = await addLease(service);
	await addUnit(host, service, leaseId, "worker", { membershipId: "member-worker" });
	host.owners.set(leaseId, "live");
	host.references.set("worker", { runDir: "clear", sessionDir: "clear", outputs: "consumed_unpinned" });
	const report = await service.collect({
		trigger: "teammate_shutdown",
		mode: "apply",
		target: { leaseId, membershipId: "member-worker" },
	});
	expect(report.applied.length).toBeGreaterThan(0);
});

it("reports legacy paths but automatic apply only executes catalog-bound managed actions", async () => {
	const { host, service } = createHarness();
	const leaseId = await addLease(service);
	await addUnit(host, service, leaseId, "managed");
	host.legacy = [{ name: "legacy", path: "sessions/legacy", reason: "unowned legacy data" }];
	const report = await service.collect({ trigger: "project_start", mode: "apply" });
	expect(report.legacy).toEqual(host.legacy);
	expect(report.actions.every((action) => action.path !== "sessions/legacy")).toBe(true);
	expect(host.applied).not.toContain("sessions/legacy");
	expect(host.knownPaths).toContain("sessions/managed");
});

it("keeps pinned/debug-retained data and protects shared or overlapping session paths", async () => {
	const pinned = createHarness();
	const leaseId = await addLease(pinned.service);
	await addUnit(pinned.host, pinned.service, leaseId, "pinned", { sessionDirId: "shared" });
	pinned.host.artifacts.set("sessions/shared/result.json", 12);
	await pinned.service.addPin(leaseId, "pinned", {
		path: "sessions/shared/result.json",
		owner: "workflow",
		expiresAt: NOW + 10_000,
	});
	const pinPlan = await pinned.service.collect({ trigger: "project_start", mode: "dry-run" });
	expect(pinPlan.actions.map((action) => action.path)).toContain("sessions/pinned");
	expect(pinPlan.actions.map((action) => action.path)).not.toContain("sessions/shared");

	const retained = createHarness({ debugRetentionMs: 5_000, maxDebugBytes: 200 });
	const retainedLease = await addLease(retained.service);
	await addUnit(retained.host, retained.service, retainedLease, "retained");
	expect((await retained.service.collect({ trigger: "project_start", mode: "dry-run" })).actions).toEqual([]);
	const oversized = createHarness({ debugRetentionMs: 5_000, maxDebugBytes: 50 });
	const oversizedLease = await addLease(oversized.service);
	await addUnit(oversized.host, oversized.service, oversizedLease, "oversized");
	expect(
		(await oversized.service.collect({ trigger: "project_start", mode: "dry-run" })).actions.length,
	).toBeGreaterThan(0);

	const shared = createHarness();
	const ownerLease = await addLease(shared.service, 1);
	const liveLease = await addLease(shared.service, 2);
	await addUnit(shared.host, shared.service, ownerLease, "owner", { sessionDirId: "common" });
	await addUnit(shared.host, shared.service, liveLease, "other", { sessionDirId: "common", ready: false });
	const sharedPlan = await shared.service.collect({ trigger: "project_start", mode: "dry-run" });
	expect(sharedPlan.actions.map((action) => action.path)).toContain("sessions/owner");
	expect(sharedPlan.actions.map((action) => action.path)).not.toContain("sessions/common");

	const overlap = createHarness();
	const overlapLease = await addLease(overlap.service);
	await addUnit(overlap.host, overlap.service, overlapLease, "owner", { sessionDirId: "worker" });
	await addUnit(overlap.host, overlap.service, overlapLease, "worker", { sessionDirId: "other" });
	const overlapPlan = await overlap.service.collect({ trigger: "project_start", mode: "dry-run" });
	expect(overlapPlan.actions.filter((action) => action.path === "sessions/worker")).toHaveLength(1);
	expect(overlapPlan.actions.find((action) => action.path === "sessions/worker")).toMatchObject({
		kind: "sessionDir",
		unitIds: ["owner", "worker"],
	});
});

it("does not plan a shared directory when one owner's recorded identity is stale", async () => {
	const { host, service } = createHarness();
	const lease = await addLease(service);
	await addUnit(host, service, lease, "first", { sessionDirId: "shared" });
	await addUnit(host, service, lease, "second", { sessionDirId: "shared" });
	const second = host.catalog.units.find((unit) => unit.childId === "second");
	if (!second) throw new Error("fixture owner missing");
	second.sessionDirIdentity = { dev: "1", ino: "stale" };
	const plan = await service.collect({ trigger: "project_start", mode: "dry-run" });
	expect(plan.actions.some((action) => action.path === "sessions/shared")).toBe(false);
	expect(plan.blockers).toContainEqual({ path: "sessions/shared", reason: "shared-sessionDir-identity-unverified" });
});

it("bounds applied action count and resumes a quarantined fake-host receipt", async () => {
	const bounded = createHarness();
	const leaseId = await addLease(bounded.service);
	for (let i = 0; i < 20; i++) await addUnit(bounded.host, bounded.service, leaseId, `worker-${i}`);
	const plan = await bounded.service.collect({ trigger: "project_start", mode: "dry-run" });
	expect(plan.truncated).toBe(true);
	const applied = await bounded.service.collect({ trigger: "project_start", mode: "apply" });
	expect(applied.actions.length).toBeLessThanOrEqual(16);
	expect(bounded.host.applied.length).toBeLessThanOrEqual(16);

	const recovering = createHarness();
	const recoveryLease = await addLease(recovering.service);
	await addUnit(recovering.host, recovering.service, recoveryLease, "recover-me", {
		sessionDirId: "recovery-session",
		runId: "run-recovery",
	});
	recovering.host.artifacts.set("sessions/recovery-session/pinned.json", 5);
	const pinId = await recovering.service.addPin(recoveryLease, "recover-me", {
		path: "sessions/recovery-session/pinned.json",
		owner: "workflow",
		expiresAt: NOW + 10_000,
	});
	recovering.host.failOnceAfterQuarantine = true;
	await expect(recovering.service.collect({ trigger: "project_start", mode: "apply" })).rejects.toThrow(
		"simulated crash",
	);
	const receipt = recovering.host.catalog.transactions.at(0);
	if (!receipt) throw new Error("recovery receipt missing");
	expect(receipt.state).toBe("recovery");
	expect(receipt.actions[0]?.state).toBe("quarantined");
	await expect(
		recovering.service.recordDisposal(recoveryLease, "recover-me", {
			kind: "verified-process-disposal",
			runId: "run-recovery",
			membershipId: "member-recover-me",
			verifiedAt: NOW,
		}),
	).rejects.toBeInstanceOf(ProjectCleanupConflictError);
	await expect(
		recovering.service.recordNeverLaunched(recoveryLease, "recover-me", {
			kind: "verified-never-launched",
			runId: "run-recovery",
			membershipId: "member-recover-me",
			observedAt: NOW,
		}),
	).rejects.toBeInstanceOf(ProjectCleanupConflictError);
	await expect(recovering.service.removePin(recoveryLease, "recover-me", pinId, "workflow")).rejects.toBeInstanceOf(
		ProjectCleanupConflictError,
	);
	await expect(recovering.service.recover(receipt.transactionId, "0".repeat(64))).rejects.toBeInstanceOf(
		ProjectCleanupConfirmationError,
	);
	await recovering.service.recover(receipt.transactionId, receipt.planId);
	expect(recovering.host.catalog.transactions).toEqual([]);
	expect(
		recovering.host.catalog.units.every(
			(unit) => unit.phase === "private_collected" || (unit.runDirRemoved && unit.sessionDirRemoved),
		),
	).toBe(true);
});

it.each([{ childId: "Worker" }, { childId: "replacement", sessionDirId: "Resume" }])(
	"does not reuse a collected name through case-equivalent admission %j",
	async (request) => {
		const { host, service } = createHarness();
		const leaseId = await addLease(service);
		await addUnit(host, service, leaseId, "worker", { sessionDirId: "resume" });
		await service.collect({
			trigger: "teammate_shutdown",
			mode: "apply",
			target: { leaseId, membershipId: "member-worker" },
		});
		await expect(service.registerUnit({ leaseId, teamId: "team", ...request })).rejects.toThrow(
			/fenced|case-equivalent/,
		);
	},
);
it("does not admit distinct case spellings of a live generated path", async () => {
	const { service } = createHarness();
	const leaseId = await addLease(service);
	await service.registerUnit({ leaseId, teamId: "team", childId: "worker" });
	await expect(service.registerUnit({ leaseId, teamId: "team", childId: "Worker" })).rejects.toThrow(/case-equivalent/);
});
it("retains an existing case-equivalent fence conflict instead of collecting through it", async () => {
	const { host, service } = createHarness();
	const leaseId = await addLease(service);
	await addUnit(host, service, leaseId, "Worker");
	host.catalog.pathFences = ["sessions/worker"];
	const report = await service.collect({ trigger: "project_start", mode: "dry-run" });
	expect(report.actions).toEqual([]);
	expect(report.blockers).toContainEqual({ reason: "case-equivalent-runtime-paths" });
	expect(host.applied).toEqual([]);
});

it("refuses case-only aliases between the two roles of one admission", async () => {
	const { service } = createHarness();
	const leaseId = await addLease(service);
	await expect(
		service.registerUnit({ leaseId, teamId: "team", childId: "pair", sessionDirId: "Pair" }),
	).rejects.toThrow(/case-equivalent/);
});
