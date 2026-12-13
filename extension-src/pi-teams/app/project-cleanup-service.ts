// Project-scoped cleanup policy and lifecycle API. The host adapter owns all
// filesystem operations; injected evidence readers are read-only and fail closed.

import { createHash, randomUUID } from "node:crypto";
import {
	type CleanupActionPlan,
	type CleanupArtifactPinV1,
	type CleanupBlocker,
	type CleanupCollectionActionV1,
	type CleanupDirectoryRef,
	type CleanupDisposalReceiptV1,
	type CleanupFileIdentity,
	type CleanupLegacyCandidate,
	type CleanupMode,
	type CleanupNativeRunIndexProducerProof,
	type CleanupNeverLaunchedReceiptV1,
	type CleanupOutputProof,
	type CleanupOwnerProof,
	type CleanupPathInspection,
	type CleanupReferenceProof,
	type CleanupReportV1,
	type CleanupRequest,
	type CleanupResourceProof,
	type CleanupRunIndexBinding,
	type CleanupRunIndexClosure,
	type CleanupRunIndexReceiptV1,
	type CleanupRuntimeUnitV1,
	type CleanupSessionLeaseV1,
	type CleanupTarget,
	type CleanupTransactionV1,
	type CleanupTrigger,
	hasCompleteCleanupRunIndexReceipt,
	isCleanupDisposalReceipt,
	isCleanupHostIdentity,
	isCleanupNeverLaunchedReceipt,
	isCleanupRunIndexBinding,
	isCleanupRunIndexClosure,
	isSafeCleanupId,
	isSafeCleanupRelativePath,
	PROJECT_CLEANUP_DEFAULT_DEBUG_BYTES,
	PROJECT_CLEANUP_MAX_CANDIDATES,
	PROJECT_CLEANUP_MAX_CATALOG_BYTES,
	PROJECT_CLEANUP_MAX_DEBUG_RETENTION_MS,
	PROJECT_CLEANUP_MAX_DELETIONS,
	PROJECT_CLEANUP_MAX_PATH_FENCE_BYTES,
	PROJECT_CLEANUP_MAX_PATH_FENCES,
	PROJECT_CLEANUP_MAX_PIN_AGE_MS,
	PROJECT_CLEANUP_MAX_PINS_PER_UNIT,
	PROJECT_CLEANUP_MAX_RUN_IDS,
	PROJECT_CLEANUP_MAX_SESSIONS,
	type ProjectCleanupCatalogV1,
	runDirPath,
	sessionDirPath,
} from "../domain/project-cleanup.js";

export const PROJECT_CLEANUP_SCAN_THROTTLE_MS = 15 * 60 * 1000;
export const PROJECT_CLEANUP_MAX_PINNED_BYTES_PER_UNIT = 64 * 1024 * 1024;
export const PROJECT_CLEANUP_DEFAULT_PIN_MAX_AGE_MS = PROJECT_CLEANUP_MAX_PIN_AGE_MS;

export interface ProjectCleanupTransactionResult<T> {
	value: T;
	changed?: boolean;
}

/** Narrow adapter contract: no process signaling and no caller-supplied delete path. */
export interface ProjectCleanupHost {
	readonly root: string;
	readCatalog(): Promise<ProjectCleanupCatalogV1>;
	transact<T>(operation: (catalog: ProjectCleanupCatalogV1) => ProjectCleanupTransactionResult<T>): Promise<T>;
	/** Optional collection-claim path: catalog lock first, then the shared run-store publication gate. */
	transactFencedClaim?<T>(
		operation: (catalog: ProjectCleanupCatalogV1) => ProjectCleanupTransactionResult<T>,
	): Promise<T>;
	scanLegacy(
		knownPaths: ReadonlySet<string>,
		limit: number,
	): Promise<{ candidates: CleanupLegacyCandidate[]; truncated: boolean }>;
	inspectDirectory(ref: CleanupDirectoryRef): Promise<CleanupPathInspection | undefined>;
	inspectArtifact(unit: CleanupRuntimeUnitV1, path: string): Promise<{ bytes: number } | undefined>;
	/** Resolves a persisted transaction/action and deletes only its generated, verified quarantine path. */
	executeAction(transactionId: string, actionId: string): Promise<void>;
}

export interface CleanupReferenceEvidence {
	runDir: CleanupReferenceProof;
	sessionDir: CleanupReferenceProof;
	outputs: CleanupOutputProof;
}

export interface ProjectCleanupEvidence {
	/** PID + birth-identity probe. Missing/unsupported probes return unknown, never dead. */
	proveSessionOwner?(lease: CleanupSessionLeaseV1): Promise<CleanupOwnerProof>;
	/** Must only verify; process disposal/signaling belongs to the existing runtime owner. */
	proveResourceDisposed?(unit: CleanupRuntimeUnitV1): Promise<CleanupResourceProof>;
	/** Includes registry/history, task/workflow manifests, cold-resume refs and explicit pins. */
	readReferences?(unit: CleanupRuntimeUnitV1): Promise<CleanupReferenceEvidence | undefined>;
	/** Synchronous, read-only final facts; invoked only inside the shared publication gate. */
	readReferencesSync?(unit: CleanupRuntimeUnitV1): unknown;
}

export interface ProjectCleanupServiceOptions {
	host: ProjectCleanupHost;
	evidence?: ProjectCleanupEvidence;
	now?: () => number;
	/** Debug retention defaults to zero and is capped at seven days. */
	debugRetentionMs?: number;
	/** Per-directory byte cap; retention never protects a tree larger than this. */
	maxDebugBytes?: number;
}

export interface RegisterCleanupSessionInput {
	sessionId: string;
	teamId: string;
	identity: CleanupSessionLeaseV1["identity"];
	/** Opt in to exclusive ownership of this native session ID. */
	exclusive?: boolean;
}

export interface RegisterCleanupUnitInput {
	leaseId: string;
	childId: string;
	teamId: string;
	membershipId?: string;
	sessionDirId?: string;
	runId?: string;
	/** Explicit opt-in; zero by default and capped by the service. */
	debugRetentionMs?: number;
}

export interface AddCleanupPinInput {
	path: string;
	owner: string;
	expiresAt: number;
}

export class ProjectCleanupConflictError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ProjectCleanupConflictError";
	}
}

export class ProjectCleanupConfirmationError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ProjectCleanupConfirmationError";
	}
}

export class ProjectCleanupEvidenceError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ProjectCleanupEvidenceError";
	}
}

interface EvidenceRow {
	unit: CleanupRuntimeUnitV1;
	owner: CleanupOwnerProof;
	resource: CleanupResourceProof;
	references: CleanupReferenceEvidence | undefined;
	directories: Partial<Record<"runDir" | "sessionDir", CleanupPathInspection>>;
	blockers: CleanupBlocker[];
	eligible: boolean;
}

interface PlanState {
	catalog: ProjectCleanupCatalogV1;
	trigger: CleanupTrigger;
	target?: CleanupTarget;
	actions: CleanupActionPlan[];
	blockers: CleanupBlocker[];
	legacy: CleanupLegacyCandidate[];
	truncated: boolean;
	planId: string;
}

const randomId = (): string => randomUUID();
const sorted = <T>(items: readonly T[], key: (item: T) => string): T[] =>
	[...items].sort((a, b) => key(a).localeCompare(key(b)));
const EVIDENCE_TIMEOUT_MS = 1_000;

function sameRunIdSet(a: readonly string[], b: readonly string[]): boolean {
	if (a.length !== b.length) return false;
	const sortedA = [...a].sort();
	const sortedB = [...b].sort();
	return sortedA.every((runId, index) => runId === sortedB[index]);
}

function sameRunIndexReceipt(a: CleanupRunIndexReceiptV1, b: CleanupRunIndexReceiptV1): boolean {
	if (
		a.version !== b.version ||
		a.state !== b.state ||
		a.leaseId !== b.leaseId ||
		a.childId !== b.childId ||
		a.sessionId !== b.sessionId ||
		a.teamId !== b.teamId ||
		a.sessionDirId !== b.sessionDirId ||
		a.membershipId !== b.membershipId ||
		Object.hasOwn(a, "membershipId") !== Object.hasOwn(b, "membershipId") ||
		a.originalRunId !== b.originalRunId
	)
		return false;
	if (a.state === "open" || b.state === "open") return a.state === "open" && b.state === "open";
	if (a.state === "complete" && b.state === "complete")
		return (
			a.closedAt === b.closedAt &&
			a.producerProof === b.producerProof &&
			a.runIds.length === b.runIds.length &&
			a.runIds.every((id, index) => id === b.runIds[index])
		);
	return a.state === "incomplete" && b.state === "incomplete" && a.closedAt === b.closedAt && a.reason === b.reason;
}
const MAX_SESSION_LEASE_OWNER_PROBES = 8;

async function boundedEvidence<T>(promise: Promise<T> | undefined, fallback: T): Promise<T> {
	if (!promise) return fallback;
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<T>((resolvePromise) => {
				timer = setTimeout(() => resolvePromise(fallback), EVIDENCE_TIMEOUT_MS);
				timer.unref?.();
			}),
		]);
	} catch {
		return fallback;
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

function unitTargeted(unit: CleanupRuntimeUnitV1, target: CleanupTarget | undefined): boolean {
	if (!target) return false;
	if (target.leaseId !== undefined && target.leaseId !== unit.leaseId) return false;
	if (target.sessionId !== undefined && target.sessionId !== unit.sessionId) return false;
	if (target.teamId !== undefined && target.teamId !== unit.teamId) return false;
	if (target.membershipId !== undefined && target.membershipId !== unit.membershipId) return false;
	if (target.childIds !== undefined && !target.childIds.includes(unit.childId)) return false;
	return (
		target.leaseId !== undefined ||
		target.sessionId !== undefined ||
		target.teamId !== undefined ||
		target.membershipId !== undefined ||
		target.childIds !== undefined
	);
}

function sameIdentity(a: CleanupFileIdentity | undefined, b: CleanupFileIdentity | undefined): boolean {
	return a !== undefined && b !== undefined && a.dev === b.dev && a.ino === b.ino;
}

function sameSessionLease(a: CleanupSessionLeaseV1, b: CleanupSessionLeaseV1): boolean {
	return (
		a.leaseId === b.leaseId &&
		a.sessionId === b.sessionId &&
		a.teamId === b.teamId &&
		a.identity.pid === b.identity.pid &&
		a.identity.birthId === b.identity.birthId &&
		a.identity.nonce === b.identity.nonce &&
		a.identity.hostId === b.identity.hostId &&
		a.state === b.state &&
		a.createdAt === b.createdAt
	);
}

function leaseHasReferences(catalog: ProjectCleanupCatalogV1, lease: CleanupSessionLeaseV1): boolean {
	const unitIds = new Set(catalog.units.filter((unit) => unit.leaseId === lease.leaseId).map((unit) => unit.childId));
	const transactionReferencesLease = catalog.transactions.some(
		(transaction) =>
			(transaction.state === "collecting" || transaction.state === "recovery") &&
			(transaction.target?.leaseId === lease.leaseId ||
				transaction.target?.sessionId === lease.sessionId ||
				transaction.actions.some((action) => action.unitIds.some((unitId) => unitIds.has(unitId)))),
	);
	return unitIds.size > 0 || transactionReferencesLease;
}

function planDigest(input: {
	rootId: string;
	generation: number;
	trigger: CleanupTrigger;
	target?: CleanupTarget;
	actions: readonly CleanupActionPlan[];
	blockers: readonly CleanupBlocker[];
	legacy: readonly CleanupLegacyCandidate[];
}): string {
	const stable = {
		rootId: input.rootId,
		generation: input.generation,
		trigger: input.trigger,
		...(input.target ? { target: input.target } : {}),
		actions: sorted(input.actions, (action) => `${action.kind}:${action.path}`).map((action) => ({
			kind: action.kind,
			path: action.path,
			unitIds: [...action.unitIds].sort(),
			expectedIdentity: action.expectedIdentity,
		})),
		blockers: sorted(input.blockers, (blocker) => `${blocker.unitId ?? ""}:${blocker.path ?? ""}:${blocker.reason}`),
		legacy: sorted(input.legacy, (candidate) => candidate.path),
	};
	return createHash("sha256").update(JSON.stringify(stable)).digest("hex");
}

function actionPlanKey(action: CleanupActionPlan): string {
	return `${action.kind}:${action.path}:${[...action.unitIds].sort().join(",")}`;
}

function addBlocker(rows: CleanupBlocker[], blocker: CleanupBlocker): void {
	if (!rows.some((row) => row.unitId === blocker.unitId && row.path === blocker.path && row.reason === blocker.reason))
		rows.push(blocker);
}

function isThenable(value: unknown): boolean {
	if ((typeof value !== "object" || value === null) && typeof value !== "function") return false;
	try {
		return typeof Reflect.get(value, "then") === "function";
	} catch {
		return true;
	}
}

function isFinalReferenceEvidence(value: unknown): value is CleanupReferenceEvidence {
	if (typeof value !== "object" || value === null || Array.isArray(value) || isThenable(value)) return false;
	try {
		const keys = Reflect.ownKeys(value);
		if (
			keys.length !== 3 ||
			keys.some((key) => typeof key !== "string") ||
			!keys.includes("runDir") ||
			!keys.includes("sessionDir") ||
			!keys.includes("outputs")
		)
			return false;
		const facts = value as Record<string, unknown>;
		return (
			(facts.runDir === "clear" || facts.runDir === "referenced" || facts.runDir === "unknown") &&
			(facts.sessionDir === "clear" || facts.sessionDir === "referenced" || facts.sessionDir === "unknown") &&
			(facts.outputs === "handed_off" ||
				facts.outputs === "consumed_unpinned" ||
				facts.outputs === "blocked" ||
				facts.outputs === "unknown")
		);
	} catch {
		return false;
	}
}

export class ProjectCleanupService {
	private readonly host: ProjectCleanupHost;
	private readonly evidence: ProjectCleanupEvidence;
	private readonly now: () => number;
	private readonly debugRetentionMs: number;
	private readonly maxDebugBytes: number;
	private lastReapedLeaseProbeId?: string;

	constructor(options: ProjectCleanupServiceOptions) {
		this.host = options.host;
		this.evidence = options.evidence ?? {};
		this.now = options.now ?? (() => Date.now());
		this.debugRetentionMs = options.debugRetentionMs ?? 0;
		this.maxDebugBytes = options.maxDebugBytes ?? PROJECT_CLEANUP_DEFAULT_DEBUG_BYTES;
		if (
			!Number.isSafeInteger(this.debugRetentionMs) ||
			this.debugRetentionMs < 0 ||
			this.debugRetentionMs > PROJECT_CLEANUP_MAX_DEBUG_RETENTION_MS
		)
			throw new RangeError(`debugRetentionMs must be between 0 and ${PROJECT_CLEANUP_MAX_DEBUG_RETENTION_MS}.`);
		if (!Number.isSafeInteger(this.maxDebugBytes) || this.maxDebugBytes < 0 || this.maxDebugBytes > 256 * 1024 * 1024)
			throw new RangeError("maxDebugBytes must be a non-negative safe integer no greater than 256 MiB.");
	}

	get projectRoot(): string {
		return this.host.root;
	}

	async registerSession(input: RegisterCleanupSessionInput): Promise<string> {
		if (!isSafeCleanupId(input.sessionId) || !isSafeCleanupId(input.teamId))
			throw new TypeError("Session and team identifiers must be safe path-independent IDs.");
		if (!isCleanupHostIdentity(input.identity))
			throw new TypeError("A verified host PID, birth identity, and unique nonce are required for a session lease.");
		const sessionId = input.sessionId;
		const teamId = input.teamId;
		const identity = { ...input.identity };
		const exclusive = input.exclusive === true;
		const leaseId = randomId();
		const createdAt = this.now();
		const probeBudget = { remaining: MAX_SESSION_LEASE_OWNER_PROBES };
		const register = () =>
			exclusive
				? this.registerExclusiveSession(sessionId, teamId, identity, leaseId, createdAt, probeBudget)
				: this.host.transact((catalog) => {
						if (catalog.sessions.length >= PROJECT_CLEANUP_MAX_SESSIONS) return { value: false };
						catalog.sessions.push({
							leaseId,
							sessionId,
							teamId,
							identity: { ...identity },
							state: "active",
							createdAt,
						});
						return { value: true, changed: true };
					});
		if (!(await register())) {
			await this.reapUnusedDeadSessionLeases(probeBudget);
			if (!(await register())) throw new ProjectCleanupConflictError("Project cleanup session lease limit reached.");
		}
		return leaseId;
	}

	private async registerExclusiveSession(
		sessionId: string,
		teamId: string,
		identity: CleanupSessionLeaseV1["identity"],
		leaseId: string,
		createdAt: number,
		probeBudget: { remaining: number },
	): Promise<boolean> {
		const observedCatalog = await this.host.readCatalog();
		const observedOwners = this.exclusiveSessionOwners(observedCatalog, sessionId);
		if (observedOwners.length > probeBudget.remaining)
			throw new ProjectCleanupConflictError("Too many existing session owners to prove exclusive registration safely.");
		probeBudget.remaining -= observedOwners.length;

		const proofs = await Promise.all(
			observedOwners.map(async (lease) => {
				try {
					return await boundedEvidence(this.evidence.proveSessionOwner?.(lease), "unknown");
				} catch {
					return "unknown" as const;
				}
			}),
		);
		if (proofs.some((proof) => proof !== "dead"))
			throw new ProjectCleanupConflictError("An existing native session owner is live or could not be proven dead.");

		return this.host.transact((catalog) => {
			const currentOwners = this.exclusiveSessionOwners(catalog, sessionId);
			if (
				currentOwners.length !== observedOwners.length ||
				observedOwners.some((snapshot) => {
					const current = currentOwners.find((lease) => lease.leaseId === snapshot.leaseId);
					return current === undefined || !sameSessionLease(current, snapshot);
				})
			)
				throw new ProjectCleanupConflictError("Native session ownership changed during exclusive registration.");
			if (catalog.sessions.length >= PROJECT_CLEANUP_MAX_SESSIONS) return { value: false };
			catalog.sessions.push({
				leaseId,
				sessionId,
				teamId,
				identity: { ...identity },
				state: "active",
				createdAt,
			});
			return { value: true, changed: true };
		});
	}

	private exclusiveSessionOwners(catalog: ProjectCleanupCatalogV1, sessionId: string): CleanupSessionLeaseV1[] {
		return catalog.sessions.filter(
			(lease) =>
				lease.sessionId === sessionId &&
				(lease.state !== "ended" ||
					catalog.units.some(
						(unit) =>
							unit.leaseId === lease.leaseId &&
							(unit.phase === "active" ||
								unit.phase === "provisioning" ||
								unit.phase === "collecting" ||
								unit.phase === "recovery"),
					)),
		);
	}

	private async reapUnusedDeadSessionLeases(probeBudget: { remaining: number }): Promise<number> {
		if (probeBudget.remaining === 0) return 0;
		const catalog = await this.host.readCatalog();
		const candidates = catalog.sessions.filter((lease) => !leaseHasReferences(catalog, lease));
		if (candidates.length === 0) return 0;
		const previousIndex = this.lastReapedLeaseProbeId
			? candidates.findIndex((lease) => lease.leaseId === this.lastReapedLeaseProbeId)
			: -1;
		const start = previousIndex < 0 ? 0 : (previousIndex + 1) % candidates.length;
		const probeCount = Math.min(probeBudget.remaining, candidates.length);
		probeBudget.remaining -= probeCount;
		const probePage = [...candidates.slice(start), ...candidates.slice(0, start)].slice(0, probeCount);
		const lastProbe = probePage.at(-1);
		if (lastProbe) this.lastReapedLeaseProbeId = lastProbe.leaseId;

		const proofs = await Promise.all(
			probePage.map(async (lease) => {
				try {
					return {
						lease,
						proof: await boundedEvidence(this.evidence.proveSessionOwner?.(lease), "unknown"),
					};
				} catch {
					return { lease, proof: "unknown" as const };
				}
			}),
		);
		const deadLeases = proofs.filter((row) => row.proof === "dead").map((row) => row.lease);
		if (deadLeases.length === 0) return 0;

		return this.host.transact((current) => {
			let removed = 0;
			for (const snapshot of deadLeases) {
				const lease = current.sessions.find((row) => row.leaseId === snapshot.leaseId);
				if (!lease || !sameSessionLease(lease, snapshot) || leaseHasReferences(current, lease)) continue;
				current.sessions = current.sessions.filter((row) => row !== lease);
				removed++;
			}
			return { value: removed, changed: removed > 0 };
		});
	}

	async beginSessionEnding(leaseId: string): Promise<void> {
		await this.host.transact((catalog) => {
			const lease = catalog.sessions.find((row) => row.leaseId === leaseId);
			if (!lease) throw new ProjectCleanupConflictError("Unknown project cleanup session lease.");
			if (lease.state !== "active") return { value: undefined };
			if (
				catalog.units.some(
					(unit) => unit.leaseId === leaseId && (unit.phase === "collecting" || unit.phase === "recovery"),
				)
			)
				throw new ProjectCleanupConflictError("Cannot end a session while cleanup or recovery is unresolved.");
			lease.state = "ending";
			return { value: undefined, changed: true };
		});
	}

	async endSession(leaseId: string): Promise<void> {
		await this.host.transact((catalog) => {
			const lease = catalog.sessions.find((row) => row.leaseId === leaseId);
			if (!lease || lease.state === "ended") return { value: undefined };
			if (lease.state !== "ending")
				throw new ProjectCleanupConflictError("Session lease must enter ending before it can be ended.");
			if (
				catalog.units.some(
					(unit) =>
						unit.leaseId === leaseId &&
						(unit.phase === "active" ||
							unit.phase === "provisioning" ||
							unit.phase === "collecting" ||
							unit.phase === "recovery"),
				)
			)
				throw new ProjectCleanupConflictError(
					"Session lease remains until all runtime units are shut down or recovery is resolved.",
				);
			lease.state = "ended";
			if (!catalog.units.some((unit) => unit.leaseId === leaseId))
				catalog.sessions = catalog.sessions.filter((row) => row.leaseId !== leaseId);
			return { value: undefined, changed: true };
		});
	}

	async registerUnit(input: RegisterCleanupUnitInput): Promise<void> {
		if (!isSafeCleanupId(input.childId) || !isSafeCleanupId(input.sessionDirId ?? input.childId))
			throw new TypeError("Child and session-directory IDs must be safe path-independent IDs.");
		if (!isSafeCleanupId(input.leaseId) || !isSafeCleanupId(input.teamId))
			throw new TypeError("A valid active session lease and team ID are required.");
		if (input.membershipId !== undefined && !isSafeCleanupId(input.membershipId))
			throw new TypeError("Membership ID must be a safe ID.");
		if (input.runId !== undefined && !isSafeCleanupId(input.runId)) throw new TypeError("Run ID must be a safe ID.");
		const requestedRetention = input.debugRetentionMs ?? this.debugRetentionMs;
		if (
			!Number.isSafeInteger(requestedRetention) ||
			requestedRetention < 0 ||
			requestedRetention > PROJECT_CLEANUP_MAX_DEBUG_RETENTION_MS
		)
			throw new RangeError(`debugRetentionMs must be between 0 and ${PROJECT_CLEANUP_MAX_DEBUG_RETENTION_MS}.`);
		const now = this.now();
		await this.host.transact((catalog) => {
			const lease = catalog.sessions.find((row) => row.leaseId === input.leaseId);
			if (lease?.state !== "active" || lease.teamId !== input.teamId)
				throw new ProjectCleanupConflictError("Cleanup admission requires the matching active project session lease.");
			if (catalog.units.some((unit) => unit.childId === input.childId))
				throw new ProjectCleanupConflictError(`Cleanup unit ${input.childId} already exists.`);
			const runPath = runDirPath(input.childId);
			const sessionId = input.sessionDirId ?? input.childId;
			const sessionPath = sessionDirPath(sessionId);
			// Generated runtime names conservatively share a case-equivalent namespace on every platform.
			if (runPath !== sessionPath && runPath.toLowerCase() === sessionPath.toLowerCase())
				throw new ProjectCleanupConflictError("Cleanup roles conflict through case-equivalent runtime paths.");
			const requestedPaths = new Set([runPath, sessionPath].map((path) => path.toLowerCase()));
			const existingPaths = catalog.units.flatMap((unit) => [
				runDirPath(unit.childId),
				sessionDirPath(unit.sessionDirId),
			]);
			if (
				[runPath, sessionPath].some((path) =>
					existingPaths.some((existing) => existing !== path && existing.toLowerCase() === path.toLowerCase()),
				)
			)
				throw new ProjectCleanupConflictError("Cleanup admission conflicts with a case-equivalent runtime path.");
			const fenced = catalog.pathFences.some((path) => requestedPaths.has(path.toLowerCase()));
			const collecting = catalog.transactions.some((transaction) =>
				transaction.actions.some((action) => requestedPaths.has(action.path.toLowerCase())),
			);
			if (fenced || collecting)
				throw new ProjectCleanupConflictError(
					"Cleanup admission conflicts with a permanently fenced or collecting path.",
				);
			if (catalog.units.length >= 4096)
				throw new ProjectCleanupConflictError("Project cleanup runtime-unit limit reached.");
			const unit: CleanupRuntimeUnitV1 = {
				childId: input.childId,
				leaseId: lease.leaseId,
				sessionId: lease.sessionId,
				teamId: lease.teamId,
				...(input.membershipId !== undefined ? { membershipId: input.membershipId } : {}),
				sessionDirId: sessionId,
				runIds: input.runId !== undefined ? [input.runId] : [],
				phase: "provisioning",
				runDirRemoved: false,
				sessionDirRemoved: false,
				pins: [],
				...(requestedRetention > 0 ? { debugRetentionUntil: now + requestedRetention } : {}),
				...(input.runId !== undefined
					? {
							runIndexReceipt: {
								version: 1,
								state: "open",
								leaseId: lease.leaseId,
								childId: input.childId,
								sessionId: lease.sessionId,
								teamId: lease.teamId,
								sessionDirId: sessionId,
								...(input.membershipId !== undefined ? { membershipId: input.membershipId } : {}),
								originalRunId: input.runId,
							},
						}
					: {}),
				updatedAt: now,
			};
			catalog.units.push(unit);
			return { value: undefined, changed: true };
		});
	}

	/** Called after the backend created its exact sessions/<childId> resource. */
	async markUnitActive(leaseId: string, childId: string): Promise<void> {
		const catalog = await this.host.readCatalog();
		const unit = this.requireUnit(catalog, leaseId, childId);
		if (unit.disposalReceipt)
			throw new ProjectCleanupConflictError("A unit with a verified disposal receipt cannot become active again.");
		if (unit.neverLaunchedReceipt)
			throw new ProjectCleanupConflictError("A unit with a never-launched receipt cannot become active again.");
		if (unit.runIndexReceipt && unit.runIndexReceipt.state !== "open")
			throw new ProjectCleanupConflictError("A unit with a terminal run-index receipt cannot become active again.");
		if (unit.phase !== "provisioning")
			throw new ProjectCleanupConflictError("Only a provisioning unit can become active.");
		const runDirIdentity = await this.host.inspectDirectory({ kind: "runDir", childId });
		const sessionDirIdentity = await this.host.inspectDirectory({
			kind: "sessionDir",
			childId,
			sessionDirId: unit.sessionDirId,
		});
		if (!runDirIdentity || !sessionDirIdentity)
			throw new ProjectCleanupEvidenceError("Both owned runDir and sessionDir must exist before activating a unit.");
		await this.host.transact((current) => {
			const latest = this.requireUnit(current, leaseId, childId);
			const lease = current.sessions.find((row) => row.leaseId === leaseId);
			if (lease?.state !== "active") throw new ProjectCleanupConflictError("Session shutdown fenced unit activation.");
			if (latest.phase !== "provisioning")
				throw new ProjectCleanupConflictError("Unit state changed during activation.");
			if (latest.disposalReceipt)
				throw new ProjectCleanupConflictError("A unit with a verified disposal receipt cannot become active again.");
			if (latest.neverLaunchedReceipt)
				throw new ProjectCleanupConflictError("A unit with a never-launched receipt cannot become active again.");
			if (latest.runIndexReceipt && latest.runIndexReceipt.state !== "open")
				throw new ProjectCleanupConflictError("A unit with a terminal run-index receipt cannot become active again.");
			latest.phase = "active";
			latest.runDirIdentity = runDirIdentity.identity;
			latest.sessionDirIdentity = sessionDirIdentity.identity;
			latest.updatedAt = this.now();
			return { value: undefined, changed: true };
		});
	}

	async addRun(leaseId: string, childId: string, runId: string): Promise<void> {
		if (!isSafeCleanupId(runId)) throw new TypeError("Run ID must be a safe ID.");
		await this.host.transact((catalog) => {
			const unit = this.requireUnit(catalog, leaseId, childId);
			const lease = catalog.sessions.find((row) => row.leaseId === leaseId);
			if (lease?.state !== "active" || unit.phase !== "active" || unit.disposalReceipt || unit.neverLaunchedReceipt)
				throw new ProjectCleanupConflictError("Run admission is fenced for this cleanup unit.");
			if (unit.runIndexReceipt && unit.runIndexReceipt.state !== "open")
				throw new ProjectCleanupConflictError("Run admission is fenced by the terminal run-index receipt.");
			if (unit.runIds.includes(runId)) return { value: undefined };
			if (unit.runIds.length >= PROJECT_CLEANUP_MAX_RUN_IDS)
				throw new ProjectCleanupConflictError("Cleanup unit run-ID limit reached.");
			unit.runIds.push(runId);
			unit.updatedAt = this.now();
			return { value: undefined, changed: true };
		});
	}

	/** Record backend index closure; this receipt is not process, output, or resource proof. */
	async recordRunIndexClosure(
		leaseId: string,
		childId: string,
		capturedBinding: CleanupRunIndexBinding,
		closure: CleanupRunIndexClosure,
		producerProof?: CleanupNativeRunIndexProducerProof,
	): Promise<void> {
		if (!isSafeCleanupId(leaseId) || !isSafeCleanupId(childId))
			throw new TypeError("Run-index lease and child IDs must be safe IDs.");
		if (!isCleanupRunIndexBinding(capturedBinding)) throw new TypeError("Invalid captured run-index binding.");
		if (!isCleanupRunIndexClosure(closure)) throw new TypeError("Invalid run-index closure.");
		if (
			producerProof !== undefined &&
			(closure.state !== "complete" ||
				!["child-quiesced-v1", "never-launched-v1"].includes(producerProof) ||
				(producerProof === "never-launched-v1" && closure.runIds.length !== 1))
		)
			throw new TypeError("Invalid native run-index producer provenance.");
		const binding: CleanupRunIndexBinding = {
			sessionId: capturedBinding.sessionId,
			teamId: capturedBinding.teamId,
			sessionDirId: capturedBinding.sessionDirId,
			...(capturedBinding.membershipId !== undefined ? { membershipId: capturedBinding.membershipId } : {}),
			originalRunId: capturedBinding.originalRunId,
		};
		const requestedClosure: CleanupRunIndexClosure =
			closure.state === "complete"
				? { state: "complete", runIds: [...closure.runIds], closedAt: closure.closedAt }
				: { state: "incomplete", reason: closure.reason, closedAt: closure.closedAt };

		await this.host.transact((catalog) => {
			const unit = this.requireUnit(catalog, leaseId, childId);
			const lease = catalog.sessions.find((row) => row.leaseId === leaseId);
			if (
				!lease ||
				(lease.state !== "active" && lease.state !== "ending") ||
				lease.sessionId !== unit.sessionId ||
				lease.teamId !== unit.teamId
			)
				throw new ProjectCleanupConflictError(
					"Run-index closure requires the matching active or ending session lease.",
				);
			const receipt = unit.runIndexReceipt;
			if (!receipt)
				throw new ProjectCleanupConflictError("Run-index closure requires the original open registration marker.");
			if (
				binding.sessionId !== unit.sessionId ||
				binding.teamId !== unit.teamId ||
				binding.sessionDirId !== unit.sessionDirId ||
				binding.membershipId !== unit.membershipId ||
				Object.hasOwn(binding, "membershipId") !== Object.hasOwn(unit, "membershipId") ||
				binding.originalRunId !== receipt.originalRunId ||
				receipt.leaseId !== leaseId ||
				receipt.childId !== childId
			)
				throw new ProjectCleanupConflictError("Captured run-index binding does not match the original cleanup unit.");

			const base = {
				version: 1 as const,
				leaseId,
				childId,
				sessionId: unit.sessionId,
				teamId: unit.teamId,
				sessionDirId: unit.sessionDirId,
				...(unit.membershipId !== undefined ? { membershipId: unit.membershipId } : {}),
				originalRunId: receipt.originalRunId,
			};
			const terminal: CleanupRunIndexReceiptV1 =
				requestedClosure.state === "complete"
					? {
							...base,
							state: "complete",
							runIds: [...requestedClosure.runIds],
							closedAt: requestedClosure.closedAt,
							...(producerProof !== undefined ? { producerProof } : {}),
						}
					: { ...base, state: "incomplete", reason: requestedClosure.reason, closedAt: requestedClosure.closedAt };

			if (receipt.state !== "open") {
				if (sameRunIndexReceipt(receipt, terminal)) return { value: undefined };
				throw new ProjectCleanupConflictError("A terminal run-index receipt cannot be reopened or changed.");
			}
			if (unit.phase === "collecting" || unit.phase === "recovery")
				throw new ProjectCleanupConflictError("Cannot close a run index during collection or recovery.");
			if (requestedClosure.state === "complete") {
				if (
					!requestedClosure.runIds.includes(receipt.originalRunId) ||
					!sameRunIdSet(requestedClosure.runIds, unit.runIds)
				)
					throw new ProjectCleanupConflictError(
						"Complete run-index closure must equal the registered unit run-ID set and include its original run.",
					);
				if (
					catalog.units.some(
						(other) => other !== unit && requestedClosure.runIds.some((runId) => other.runIds.includes(runId)),
					)
				)
					throw new ProjectCleanupConflictError("Complete run-index closure contains a globally ambiguous run ID.");
			}
			unit.runIndexReceipt = terminal;
			unit.updatedAt = this.now();
			return { value: undefined, changed: true };
		});
	}

	/** End live ownership without granting collection or retiring any output/cold-resume reference. */
	async retainDisposedUnit(leaseId: string, childId: string): Promise<void> {
		await this.host.transact((catalog) => {
			const unit = this.requireUnit(catalog, leaseId, childId);
			if (unit.phase === "disposed_retained") return { value: undefined };
			if (unit.phase !== "active" && unit.phase !== "provisioning")
				throw new ProjectCleanupConflictError("Only an owned live/provisioning unit can enter disposed retention.");
			if (!unit.disposalReceipt && !unit.neverLaunchedReceipt)
				throw new ProjectCleanupConflictError("Disposed retention requires a positive backend receipt.");
			unit.phase = "disposed_retained";
			unit.updatedAt = this.now();
			return { value: undefined, changed: true };
		});
	}

	/** Caller invokes only after process disposal and required output handoff succeeded. */
	async markShutdownReady(leaseId: string, childId: string): Promise<void> {
		await this.host.transact((catalog) => {
			const unit = this.requireUnit(catalog, leaseId, childId);
			if (!hasCompleteCleanupRunIndexReceipt(unit))
				throw new ProjectCleanupConflictError("Shutdown readiness requires a positive complete run-index receipt.");
			if (
				unit.phase !== "active" &&
				unit.phase !== "provisioning" &&
				unit.phase !== "disposed_retained" &&
				unit.phase !== "private_collected"
			)
				throw new ProjectCleanupConflictError("Cleanup unit cannot enter shutdown-ready from its current phase.");
			unit.phase = "shutdown_ready";
			unit.updatedAt = this.now();
			return { value: undefined, changed: true };
		});
	}

	/**
	 * Records a trusted caller's receipt only after the runtime owner positively
	 * verified process disposal. This metadata write does not perform OS
	 * verification, signal a process, or authorize collection by itself. It
	 * leaves runIds and assignment outputs untouched; index reconciliation is
	 * the caller's responsibility.
	 */
	async recordDisposal(leaseId: string, childId: string, receipt: CleanupDisposalReceiptV1): Promise<void> {
		if (!isCleanupDisposalReceipt(receipt)) throw new TypeError("Invalid verified process-disposal receipt.");
		const requested: CleanupDisposalReceiptV1 = {
			kind: receipt.kind,
			runId: receipt.runId,
			...(receipt.membershipId !== undefined ? { membershipId: receipt.membershipId } : {}),
			verifiedAt: receipt.verifiedAt,
		};
		await this.host.transact((catalog) => {
			const unit = this.requireUnit(catalog, leaseId, childId);
			if (unit.phase === "collecting" || unit.phase === "recovery")
				throw new ProjectCleanupConflictError("Cannot record process disposal during collection or recovery.");
			if (unit.neverLaunchedReceipt)
				throw new ProjectCleanupConflictError("A never-launched receipt is already recorded for this unit.");
			const associatedUnits = catalog.units.filter((row) => row.runIds.includes(requested.runId));
			if (associatedUnits.length !== 1 || associatedUnits[0]?.childId !== unit.childId)
				throw new ProjectCleanupConflictError("Disposal receipt run ID is unknown or ambiguously associated.");
			if (requested.membershipId !== unit.membershipId)
				throw new ProjectCleanupConflictError("Disposal receipt membership does not match its runtime unit.");
			if (unit.disposalReceipt) {
				const previous = unit.disposalReceipt;
				if (
					previous.kind === requested.kind &&
					previous.runId === requested.runId &&
					previous.membershipId === requested.membershipId &&
					previous.verifiedAt === requested.verifiedAt
				)
					return { value: undefined };
				throw new ProjectCleanupConflictError("A different verified disposal receipt is already recorded.");
			}
			unit.disposalReceipt = requested;
			unit.updatedAt = this.now();
			return { value: undefined, changed: true };
		});
	}

	/**
	 * Records trusted backend control-flow evidence that launcher.launch was
	 * never invoked. This is not OS/process-disposal proof and does not change
	 * lifecycle phase, reconcile outputs, signal processes, or authorize collection.
	 */
	async recordNeverLaunched(leaseId: string, childId: string, receipt: CleanupNeverLaunchedReceiptV1): Promise<void> {
		if (!isCleanupNeverLaunchedReceipt(receipt)) throw new TypeError("Invalid verified never-launched receipt.");
		const requested: CleanupNeverLaunchedReceiptV1 = {
			kind: receipt.kind,
			runId: receipt.runId,
			...(receipt.membershipId !== undefined ? { membershipId: receipt.membershipId } : {}),
			observedAt: receipt.observedAt,
		};
		await this.host.transact((catalog) => {
			const unit = this.requireUnit(catalog, leaseId, childId);
			if (unit.phase === "collecting" || unit.phase === "recovery")
				throw new ProjectCleanupConflictError("Cannot record never-launched evidence during collection or recovery.");
			if (unit.disposalReceipt)
				throw new ProjectCleanupConflictError("A process-disposal receipt is already recorded for this unit.");
			const associatedUnits = catalog.units.filter((row) => row.runIds.includes(requested.runId));
			if (
				associatedUnits.length !== 1 ||
				associatedUnits[0]?.childId !== unit.childId ||
				unit.runIds.length !== 1 ||
				unit.runIds[0] !== requested.runId
			)
				throw new ProjectCleanupConflictError(
					"Never-launched receipt run ID must be the unique sole run associated with this runtime unit.",
				);
			if (requested.membershipId !== unit.membershipId)
				throw new ProjectCleanupConflictError("Never-launched receipt membership does not match its runtime unit.");
			if (unit.neverLaunchedReceipt) {
				const previous = unit.neverLaunchedReceipt;
				if (
					previous.kind === requested.kind &&
					previous.runId === requested.runId &&
					previous.membershipId === requested.membershipId &&
					previous.observedAt === requested.observedAt
				)
					return { value: undefined };
				throw new ProjectCleanupConflictError("A different never-launched receipt is already recorded.");
			}
			unit.neverLaunchedReceipt = requested;
			unit.updatedAt = this.now();
			return { value: undefined, changed: true };
		});
	}

	async addPin(leaseId: string, childId: string, input: AddCleanupPinInput): Promise<string> {
		if (!isSafeCleanupRelativePath(input.path))
			throw new TypeError("Artifact pin path must be a safe root-relative path.");
		if (typeof input.owner !== "string" || input.owner.length === 0 || input.owner.length > 256)
			throw new TypeError("Artifact pin owner is required and bounded.");
		const now = this.now();
		if (
			!Number.isFinite(input.expiresAt) ||
			input.expiresAt <= now ||
			input.expiresAt - now > PROJECT_CLEANUP_MAX_PIN_AGE_MS
		)
			throw new RangeError("Artifact pin expiry must be in the future and no more than 30 days away.");
		const catalog = await this.host.readCatalog();
		const unit = this.requireUnit(catalog, leaseId, childId);
		const expectedPrefix = `${sessionDirPath(unit.sessionDirId)}/`;
		if (!input.path.startsWith(expectedPrefix))
			throw new TypeError("Pins may reference only files below this unit's shared sessionDir.");
		const file = await this.host.inspectArtifact(unit, input.path);
		if (!file) throw new ProjectCleanupEvidenceError("Pinned artifact does not exist as a safe regular file.");
		const activePins = unit.pins.filter((pin) => pin.expiresAt > now);
		let pinnedBytes = file.bytes;
		for (const pin of activePins) {
			const existing = await this.host.inspectArtifact(unit, pin.path);
			if (!existing) throw new ProjectCleanupEvidenceError("Existing pin cannot be revalidated.");
			pinnedBytes += existing.bytes;
		}
		if (pinnedBytes > PROJECT_CLEANUP_MAX_PINNED_BYTES_PER_UNIT)
			throw new ProjectCleanupConflictError("Cleanup unit pinned-artifact byte limit reached.");
		const pinId = randomId();
		await this.host.transact((current) => {
			const latest = this.requireUnit(current, leaseId, childId);
			if (latest.phase === "collecting" || latest.phase === "recovery")
				throw new ProjectCleanupConflictError("Cannot pin an artifact while its runtime unit is being collected.");
			if (JSON.stringify(latest.pins) !== JSON.stringify(unit.pins))
				throw new ProjectCleanupConflictError("Artifact pins changed while the new pin was being checked.");
			if (latest.pins.length >= PROJECT_CLEANUP_MAX_PINS_PER_UNIT)
				throw new ProjectCleanupConflictError("Cleanup unit artifact-pin limit reached.");
			const pin: CleanupArtifactPinV1 = {
				pinId,
				path: input.path,
				owner: input.owner,
				createdAt: now,
				expiresAt: input.expiresAt,
			};
			latest.pins.push(pin);
			latest.updatedAt = now;
			return { value: pinId, changed: true };
		});
		return pinId;
	}

	async removePin(leaseId: string, childId: string, pinId: string, owner: string): Promise<boolean> {
		return this.host.transact((catalog) => {
			const unit = this.requireUnit(catalog, leaseId, childId);
			if (unit.phase === "collecting" || unit.phase === "recovery")
				throw new ProjectCleanupConflictError("Cannot change pins during collection or recovery.");
			const pin = unit.pins.find((row) => row.pinId === pinId && row.owner === owner);
			if (!pin) return { value: false };
			unit.pins = unit.pins.filter((row) => row !== pin);
			unit.updatedAt = this.now();
			return { value: true, changed: true };
		});
	}

	async collect(request: CleanupRequest): Promise<CleanupReportV1> {
		if (
			!["teammate_shutdown", "session_end", "project_start", "manual"].includes(request.trigger) ||
			(request.mode !== "dry-run" && request.mode !== "apply")
		)
			throw new TypeError("Invalid project cleanup trigger or mode.");
		const plan = await this.makePlan(request.trigger, request.target);
		const report = this.toReport(plan, request.trigger, request.mode, []);
		if (request.mode === "dry-run") return report;
		if (plan.actions.length === 0) {
			if (request.trigger === "project_start")
				await this.host.transact((catalog) => {
					if (catalog.rootId !== plan.catalog.rootId || catalog.generation !== plan.catalog.generation)
						return { value: undefined };
					const last = catalog.lastAutomaticSweepAt;
					if (last !== undefined && this.now() - last < PROJECT_CLEANUP_SCAN_THROTTLE_MS) return { value: undefined };
					catalog.lastAutomaticSweepAt = this.now();
					return { value: undefined, changed: true };
				});
			return report;
		}
		if (request.trigger === "manual" && request.confirmPlanId !== plan.planId)
			throw new ProjectCleanupConfirmationError("Manual apply requires the exact current dry-run planId.");
		if (request.confirmPlanId !== undefined && request.confirmPlanId !== plan.planId)
			throw new ProjectCleanupConfirmationError("Cleanup plan changed; rerun dry-run and confirm the new planId.");

		if (!this.host.transactFencedClaim)
			throw new ProjectCleanupConflictError("Apply requires the shared publication-fenced cleanup claim port.");
		if (typeof this.evidence.readReferencesSync !== "function")
			throw new ProjectCleanupEvidenceError(
				"Apply requires final synchronous reference evidence under the publication gate.",
			);

		const transactionId = randomId();
		const transaction = this.makeTransaction(plan, transactionId);
		await this.host.transactFencedClaim((catalog) => {
			if (catalog.generation !== plan.catalog.generation || catalog.rootId !== plan.catalog.rootId)
				throw new ProjectCleanupConflictError("Cleanup catalog changed after planning; no data was deleted.");
			if (request.trigger === "project_start") {
				const last = catalog.lastAutomaticSweepAt;
				if (last !== undefined && this.now() - last < PROJECT_CLEANUP_SCAN_THROTTLE_MS)
					throw new ProjectCleanupConflictError("Project cleanup sweep is throttled for this root.");
			}

			const candidateIds = new Set(transaction.actions.flatMap((action) => action.unitIds));
			const candidates: CleanupRuntimeUnitV1[] = [];
			for (const childId of candidateIds) {
				const unit = catalog.units.find((row) => row.childId === childId);
				const plannedUnit = plan.catalog.units.find((row) => row.childId === childId);
				if (
					!unit ||
					!plannedUnit ||
					(unit.phase !== "shutdown_ready" && unit.phase !== "private_collected") ||
					!hasCompleteCleanupRunIndexReceipt(unit) ||
					JSON.stringify(unit) !== JSON.stringify(plannedUnit)
				)
					throw new ProjectCleanupConflictError(`Cleanup unit ${childId} changed after planning.`);
				candidates.push(unit);
			}

			const readReferencesSync = this.evidence.readReferencesSync;
			if (typeof readReferencesSync !== "function")
				throw new ProjectCleanupEvidenceError("Final synchronous reference evidence is unavailable.");
			const finalReferences = new Map<string, CleanupReferenceEvidence>();
			for (const unit of candidates) {
				let value: unknown;
				try {
					value = readReferencesSync(unit);
				} catch {
					throw new ProjectCleanupEvidenceError(`Final reference evidence failed for ${unit.childId}.`);
				}
				if (!isFinalReferenceEvidence(value))
					throw new ProjectCleanupEvidenceError(
						`Final reference evidence is missing, asynchronous, or invalid for ${unit.childId}.`,
					);
				const mayDiscardConsumed =
					value.outputs === "consumed_unpinned" &&
					(transaction.trigger === "teammate_shutdown" ||
						transaction.trigger === "session_end" ||
						(transaction.trigger === "manual" && transaction.target !== undefined));
				if (
					value.runDir === "unknown" ||
					value.sessionDir === "unknown" ||
					(value.outputs !== "handed_off" && !mayDiscardConsumed)
				)
					throw new ProjectCleanupEvidenceError(`Final reference evidence blocks collection of ${unit.childId}.`);
				finalReferences.set(unit.childId, value);
			}
			for (const action of transaction.actions) {
				for (const childId of action.unitIds) {
					const unit = candidates.find((row) => row.childId === childId);
					const references = finalReferences.get(childId);
					if (!unit || !references)
						throw new ProjectCleanupEvidenceError(`Final reference evidence is unavailable for ${childId}.`);
					const roles = this.referenceRoles(unit, action.path);
					const blockedRole = roles.find((role) => references[role] !== "clear");
					if (roles.length === 0 || blockedRole)
						throw new ProjectCleanupEvidenceError(
							`Final ${blockedRole ?? "directory-role"} reference evidence blocks ${childId}.`,
						);
					if (roles.includes("sessionDir") && unit.pins.some((pin) => pin.expiresAt > this.now()))
						throw new ProjectCleanupEvidenceError(`An artifact pin blocks collection of ${unit.childId}.`);
				}
			}

			if (!catalog.pathFenceHistoryComplete)
				throw new ProjectCleanupConflictError(
					"Collection is unavailable while permanent path-fence history is incomplete.",
				);
			if (this.hasCaseEquivalentPaths(catalog))
				throw new ProjectCleanupConflictError("Collection is blocked by case-equivalent runtime paths.");
			if (request.trigger === "project_start") catalog.lastAutomaticSweepAt = this.now();
			for (const unit of candidates) {
				unit.phase = "collecting";
				unit.updatedAt = this.now();
			}
			catalog.transactions.push(transaction);
			this.preflightCollectionCapacity(catalog, transactionId);
			return { value: undefined, changed: true };
		});

		try {
			await this.revalidateTransaction(transactionId);
			for (const action of transaction.actions) await this.host.executeAction(transactionId, action.actionId);
			await this.finishTransaction(transactionId);
		} catch (error) {
			await this.markTransactionRecovery(transactionId).catch(() => {});
			throw error;
		}
		return this.toReport(
			plan,
			request.trigger,
			request.mode,
			transaction.actions.map((action) => action.actionId),
		);
	}

	/** Resume only a durable quarantine transaction; proofs are re-read and no process is signaled. */
	async recover(transactionId: string, confirmPlanId: string): Promise<string[]> {
		const catalog = await this.host.readCatalog();
		const transaction = catalog.transactions.find((row) => row.transactionId === transactionId);
		if (!transaction || (transaction.state !== "recovery" && transaction.state !== "collecting"))
			throw new ProjectCleanupConflictError("No recoverable cleanup transaction exists.");
		if (!catalog.pathFenceHistoryComplete)
			throw new ProjectCleanupConflictError(
				"Recovery is unavailable while permanent path-fence history is incomplete.",
			);
		if (!this.host.transactFencedClaim)
			throw new ProjectCleanupConflictError("Recovery requires the shared publication-fenced cleanup claim port.");
		if (confirmPlanId !== transaction.planId)
			throw new ProjectCleanupConfirmationError("Recovery requires confirmation of the original exact planId.");
		await this.revalidateTransaction(transactionId);
		if (this.hasCaseEquivalentPaths(catalog))
			throw new ProjectCleanupConflictError("Recovery is blocked by case-equivalent runtime paths.");
		this.preflightCollectionCapacity(catalog, transactionId);
		for (const action of transaction.actions) {
			if (action.state !== "removed") await this.host.executeAction(transactionId, action.actionId);
		}
		await this.finishTransaction(transactionId);
		return transaction.actions.map((action) => action.actionId);
	}

	private hasCaseEquivalentPaths(catalog: ProjectCleanupCatalogV1): boolean {
		const spellings = new Map<string, string>();
		const paths = [
			...catalog.pathFences,
			...catalog.units.flatMap((unit) => [runDirPath(unit.childId), sessionDirPath(unit.sessionDirId)]),
			...catalog.transactions.flatMap((transaction) => transaction.actions.map((action) => action.path)),
		];
		for (const path of paths) {
			const previous = spellings.get(path.toLowerCase());
			if (previous !== undefined && previous !== path) return true;
			spellings.set(path.toLowerCase(), path);
		}
		return false;
	}

	private async makePlan(trigger: CleanupTrigger, target?: CleanupTarget): Promise<PlanState> {
		const catalog = await this.host.readCatalog();
		const blockers: CleanupBlocker[] = [];
		const selected = this.selectUnits(catalog, trigger, target, blockers);
		const truncatedUnits = selected.length > PROJECT_CLEANUP_MAX_CANDIDATES;
		const considered = selected.slice(0, PROJECT_CLEANUP_MAX_CANDIDATES);
		if (truncatedUnits) addBlocker(blockers, { reason: "candidate-scan-truncated" });
		const evidenceRows = await Promise.all(considered.map((unit) => this.inspectUnit(catalog, unit, trigger, target)));
		for (const row of evidenceRows) blockers.push(...row.blockers);
		const actions = this.planActions(catalog, evidenceRows, trigger, target, blockers);
		if (this.hasCaseEquivalentPaths(catalog)) {
			addBlocker(blockers, { reason: "case-equivalent-runtime-paths" });
			actions.length = 0;
		}
		if (!catalog.pathFenceHistoryComplete) {
			addBlocker(blockers, { reason: "path-fence-history-incomplete" });
			actions.length = 0;
		}
		let truncated = truncatedUnits;
		if (actions.length > PROJECT_CLEANUP_MAX_DELETIONS) {
			actions.splice(PROJECT_CLEANUP_MAX_DELETIONS);
			truncated = true;
			addBlocker(blockers, { reason: "deletion-limit-truncated" });
		}
		const knownPaths = new Set<string>();
		for (const unit of catalog.units) {
			knownPaths.add(runDirPath(unit.childId));
			knownPaths.add(sessionDirPath(unit.sessionDirId));
		}
		const legacyScan = await this.host.scanLegacy(knownPaths, PROJECT_CLEANUP_MAX_CANDIDATES);
		if (legacyScan.truncated) {
			truncated = true;
			addBlocker(blockers, { reason: "legacy-scan-truncated" });
		}
		const legacy = legacyScan.candidates;
		const planId = planDigest({
			rootId: catalog.rootId,
			generation: catalog.generation,
			trigger,
			...(target ? { target } : {}),
			actions,
			blockers,
			legacy,
		});
		return {
			catalog,
			trigger,
			...(target ? { target } : {}),
			actions,
			blockers,
			legacy,
			truncated,
			planId,
		};
	}

	private selectUnits(
		catalog: ProjectCleanupCatalogV1,
		trigger: CleanupTrigger,
		target: CleanupTarget | undefined,
		blockers: CleanupBlocker[],
	): CleanupRuntimeUnitV1[] {
		if (trigger === "teammate_shutdown" && (!target?.membershipId || !target.leaseId)) {
			addBlocker(blockers, { reason: "exact-shutdown-membership-required" });
			return [];
		}
		if (trigger === "session_end" && !target?.leaseId) {
			addBlocker(blockers, { reason: "exact-ending-session-lease-required" });
			return [];
		}
		if (trigger === "project_start") {
			const last = catalog.lastAutomaticSweepAt;
			if (last !== undefined && this.now() - last < PROJECT_CLEANUP_SCAN_THROTTLE_MS) {
				addBlocker(blockers, { reason: "project-start-sweep-throttled" });
				return [];
			}
		}
		const matching = catalog.units.filter((unit) => !target || unitTargeted(unit, target));
		if (target && matching.length === 0) addBlocker(blockers, { reason: "target-has-no-managed-units" });
		return sorted(matching, (unit) => unit.updatedAt.toString().padStart(16, "0") + unit.childId);
	}

	private async inspectUnit(
		catalog: ProjectCleanupCatalogV1,
		unit: CleanupRuntimeUnitV1,
		trigger: CleanupTrigger,
		target: CleanupTarget | undefined,
	): Promise<EvidenceRow> {
		const blockers: CleanupBlocker[] = [];
		const lease = catalog.sessions.find((row) => row.leaseId === unit.leaseId);
		const owner: CleanupOwnerProof =
			lease?.state === "ended"
				? "dead"
				: lease
					? await boundedEvidence(this.evidence.proveSessionOwner?.(lease), "unknown")
					: "unknown";
		const resource = await boundedEvidence(this.evidence.proveResourceDisposed?.(unit), "unknown");
		const references = await boundedEvidence(this.evidence.readReferences?.(unit), undefined);
		const directories: EvidenceRow["directories"] = {};
		const indexComplete = hasCompleteCleanupRunIndexReceipt(unit);
		const ready = indexComplete && (unit.phase === "shutdown_ready" || unit.phase === "private_collected");
		const exactTarget = unitTargeted(unit, target);
		const permittedLiveOwner =
			exactTarget && ready && (trigger === "teammate_shutdown" || trigger === "session_end" || trigger === "manual");
		const ownerAllowed = owner === "dead" || (owner === "live" && permittedLiveOwner);
		const mayDiscardConsumed =
			references?.outputs === "consumed_unpinned" &&
			(trigger === "teammate_shutdown" || trigger === "session_end" || (trigger === "manual" && target !== undefined));
		const outputAllowed = references?.outputs === "handed_off" || mayDiscardConsumed;

		if (lease === undefined) addBlocker(blockers, { unitId: unit.childId, reason: "unknown-session-owner" });
		if (!indexComplete)
			addBlocker(blockers, {
				unitId: unit.childId,
				reason: unit.runIndexReceipt?.state === "incomplete" ? "run-index-incomplete" : "run-index-not-complete",
			});
		if (!ready) addBlocker(blockers, { unitId: unit.childId, reason: "unit-not-shutdown-ready" });
		if (unit.phase === "collecting" || unit.phase === "recovery")
			addBlocker(blockers, { unitId: unit.childId, reason: "unit-has-unresolved-collection-or-recovery" });
		if (owner === "live" && !permittedLiveOwner)
			addBlocker(blockers, { unitId: unit.childId, reason: "session-owner-live" });
		else if (owner === "unknown") addBlocker(blockers, { unitId: unit.childId, reason: "session-owner-unknown" });
		if (resource !== "disposed") addBlocker(blockers, { unitId: unit.childId, reason: `process-resource-${resource}` });
		if (!references) addBlocker(blockers, { unitId: unit.childId, reason: "reference-proof-unavailable" });
		else if (!outputAllowed)
			addBlocker(blockers, {
				unitId: unit.childId,
				reason:
					references.outputs === "consumed_unpinned"
						? "consumed-output-discard-requires-explicit-shutdown"
						: `output-handoff-${references.outputs}`,
			});
		if (trigger === "session_end" && lease?.state !== "ending")
			addBlocker(blockers, { unitId: unit.childId, reason: "session-lease-not-ending" });
		if (target?.leaseId && target.leaseId !== unit.leaseId)
			addBlocker(blockers, { unitId: unit.childId, reason: "target-lease-mismatch" });

		const inspections = await Promise.all(
			(["runDir", "sessionDir"] as const).map(async (kind) => {
				const removed = kind === "runDir" ? unit.runDirRemoved : unit.sessionDirRemoved;
				if (removed) return [kind, undefined] as const;
				try {
					const inspection = await boundedEvidence(
						this.host.inspectDirectory(this.directoryRef(unit, kind)),
						undefined,
					);
					if (inspection) {
						const expected = kind === "runDir" ? unit.runDirIdentity : unit.sessionDirIdentity;
						if (!sameIdentity(expected, inspection.identity))
							addBlocker(blockers, {
								unitId: unit.childId,
								path: this.pathOf(unit, kind),
								reason: "directory-identity-changed",
							});
						else return [kind, inspection] as const;
					} else if ((kind === "runDir" ? unit.runDirIdentity : unit.sessionDirIdentity) === undefined) {
						addBlocker(blockers, {
							unitId: unit.childId,
							path: this.pathOf(unit, kind),
							reason: "directory-identity-unrecorded",
						});
					} else {
						// The source may have been removed before a crash; executeAction accepts
						// this only when both source and the exact quarantine are absent.
						return [kind, undefined] as const;
					}
				} catch {
					addBlocker(blockers, {
						unitId: unit.childId,
						path: this.pathOf(unit, kind),
						reason: "unsafe-or-unreadable-directory",
					});
				}
				return [kind, undefined] as const;
			}),
		);
		for (const [kind, inspection] of inspections) if (inspection) directories[kind] = inspection;

		const activePins = unit.pins.filter((pin) => pin.expiresAt > this.now());
		if (activePins.length > 0)
			addBlocker(blockers, {
				unitId: unit.childId,
				path: sessionDirPath(unit.sessionDirId),
				reason: "artifact-pin-active",
			});
		if (references?.runDir !== "clear")
			addBlocker(blockers, {
				unitId: unit.childId,
				path: runDirPath(unit.childId),
				reason: `runDir-reference-${references?.runDir ?? "unknown"}`,
			});
		if (references?.sessionDir !== "clear")
			addBlocker(blockers, {
				unitId: unit.childId,
				path: sessionDirPath(unit.sessionDirId),
				reason: `sessionDir-reference-${references?.sessionDir ?? "unknown"}`,
			});

		return {
			unit,
			owner,
			resource,
			references,
			directories,
			blockers,
			eligible: lease !== undefined && ownerAllowed && resource === "disposed" && outputAllowed && ready,
		};
	}

	private planActions(
		catalog: ProjectCleanupCatalogV1,
		rows: EvidenceRow[],
		trigger: CleanupTrigger,
		target: CleanupTarget | undefined,
		blockers: CleanupBlocker[],
	): CleanupActionPlan[] {
		const actions: CleanupActionPlan[] = [];
		const eligible = new Map(rows.filter((row) => row.eligible).map((row) => [row.unit.childId, row]));
		for (const row of rows) {
			const { unit, references, directories } = row;
			const runPath = runDirPath(unit.childId);
			const sessionPath = sessionDirPath(unit.sessionDirId);
			const runSameAsSession = runPath === sessionPath;
			const runPathIsSharedSessionDir = catalog.units.some(
				(owner) => !owner.sessionDirRemoved && sessionDirPath(owner.sessionDirId) === runPath,
			);
			const debugRunRetention =
				unit.debugRetentionUntil !== undefined &&
				unit.debugRetentionUntil > this.now() &&
				(directories.runDir?.bytes ?? 0) <= this.maxDebugBytes;
			if (
				!unit.runDirRemoved &&
				row.eligible &&
				directories.runDir &&
				references?.runDir === "clear" &&
				!debugRunRetention &&
				!runPathIsSharedSessionDir
			) {
				if (runSameAsSession) continue;
				actions.push({
					kind: "runDir",
					path: runPath,
					unitIds: [unit.childId],
					expectedIdentity: directories.runDir.identity,
				});
			}
		}

		const sessionDirIds = [
			...new Set(catalog.units.filter((unit) => !unit.sessionDirRemoved).map((unit) => unit.sessionDirId)),
		];
		for (const sessionDirId of sessionDirIds) {
			// A cold-resume sessionDir may also be another unit's private runDir.
			const relevant = catalog.units.filter(
				(unit) =>
					(unit.sessionDirId === sessionDirId && !unit.sessionDirRemoved) ||
					(unit.childId === sessionDirId && !unit.runDirRemoved),
			);
			if (relevant.length === 0) continue;
			const rowsForGroup = relevant.map((unit) => eligible.get(unit.childId));
			const allEligible = rowsForGroup.every((row) => row !== undefined);
			const directoryOwnersSelected = relevant.every((unit) => {
				if (trigger === "teammate_shutdown") return unitTargeted(unit, target);
				if (trigger === "session_end") return target?.leaseId === unit.leaseId;
				if (target) return unitTargeted(unit, target);
				return true;
			});
			if (!allEligible || !directoryOwnersSelected) {
				for (const unit of relevant) {
					if (rowsForGroup.some((row) => row === undefined))
						addBlocker(blockers, {
							unitId: unit.childId,
							path: sessionDirPath(sessionDirId),
							reason: "shared-sessionDir-has-live-or-unresolved-owner",
						});
					else if (!directoryOwnersSelected)
						addBlocker(blockers, {
							unitId: unit.childId,
							path: sessionDirPath(sessionDirId),
							reason: "shared-sessionDir-outside-exact-target",
						});
				}
				continue;
			}
			const evidenceRows = rowsForGroup as EvidenceRow[];
			const pathEvidence = evidenceRows.map((row) => ({
				row,
				kind: row.unit.sessionDirId === sessionDirId ? ("sessionDir" as const) : ("runDir" as const),
			}));
			const first = pathEvidence[0];
			const inspection = first?.row.directories[first.kind];
			if (!inspection) continue;
			if (pathEvidence.some(({ row, kind }) => !sameIdentity(row.directories[kind]?.identity, inspection.identity))) {
				addBlocker(blockers, { path: sessionDirPath(sessionDirId), reason: "shared-sessionDir-identity-unverified" });
				continue;
			}
			if (pathEvidence.some(({ row, kind }) => row.references?.[kind] !== "clear")) continue;
			if (
				relevant.some(
					(unit) =>
						runDirPath(unit.childId) === sessionDirPath(sessionDirId) &&
						eligible.get(unit.childId)?.references?.runDir !== "clear",
				)
			)
				continue;
			if (
				pathEvidence.some(
					({ row, kind }) => kind === "sessionDir" && row.unit.pins.some((pin) => pin.expiresAt > this.now()),
				)
			)
				continue;
			if (
				pathEvidence.some(
					({ row, kind }) =>
						row.unit.debugRetentionUntil !== undefined &&
						row.unit.debugRetentionUntil > this.now() &&
						(row.directories[kind]?.bytes ?? Number.POSITIVE_INFINITY) <= this.maxDebugBytes,
				)
			)
				continue;
			const action: CleanupActionPlan = {
				kind: "sessionDir",
				path: sessionDirPath(sessionDirId),
				unitIds: relevant.map((unit) => unit.childId).sort(),
				expectedIdentity: inspection.identity,
			};
			if (!actions.some((candidate) => actionPlanKey(candidate) === actionPlanKey(action))) actions.push(action);
		}
		return actions;
	}

	private makeTransaction(plan: PlanState, transactionId: string): CleanupTransactionV1 {
		const actions: CleanupCollectionActionV1[] = plan.actions.map((action) => {
			const actionId = randomId();
			const trashName = `${transactionId.slice(0, 24)}-${actionId.slice(0, 24)}`;
			return {
				actionId,
				kind: action.kind,
				path: action.path,
				unitIds: [...action.unitIds],
				expectedIdentity: { ...action.expectedIdentity },
				trashName,
				state: "pending",
			};
		});
		return {
			transactionId,
			planId: plan.planId,
			trigger: plan.trigger,
			...(plan.target ? { target: plan.target } : {}),
			createdAt: this.now(),
			state: "collecting",
			actions,
		};
	}

	private async revalidateTransaction(transactionId: string): Promise<void> {
		const catalog = await this.host.readCatalog();
		const transaction = catalog.transactions.find((row) => row.transactionId === transactionId);
		if (!transaction) throw new ProjectCleanupConflictError("Cleanup transaction disappeared before deletion.");
		for (const action of transaction.actions) {
			for (const childId of action.unitIds) {
				const unit = catalog.units.find((row) => row.childId === childId);
				if (!unit || (unit.phase !== "collecting" && unit.phase !== "recovery"))
					throw new ProjectCleanupConflictError(`Cleanup unit ${childId} is no longer fenced for deletion.`);
				if (!hasCompleteCleanupRunIndexReceipt(unit))
					throw new ProjectCleanupEvidenceError(`Complete run-index proof is unavailable for ${childId}.`);
				const lease = catalog.sessions.find((row) => row.leaseId === unit.leaseId);
				const owner: CleanupOwnerProof =
					lease?.state === "ended"
						? "dead"
						: lease
							? await boundedEvidence(this.evidence.proveSessionOwner?.(lease), "unknown")
							: "unknown";
				const exactTarget = unitTargeted(unit, transaction.target);
				const liveOwnerAllowed =
					owner === "live" &&
					exactTarget &&
					(transaction.trigger === "teammate_shutdown" ||
						transaction.trigger === "session_end" ||
						transaction.trigger === "manual");
				if (owner === "unknown" || (owner === "live" && !liveOwnerAllowed))
					throw new ProjectCleanupEvidenceError(`Session owner proof changed for ${childId}.`);
				if (transaction.trigger === "session_end" && lease?.state !== "ending")
					throw new ProjectCleanupEvidenceError(`Session lease changed before deleting ${childId}.`);
				const resource = await boundedEvidence(this.evidence.proveResourceDisposed?.(unit), "unknown");
				const refs = await boundedEvidence(this.evidence.readReferences?.(unit), undefined);
				const mayDiscardConsumed =
					refs?.outputs === "consumed_unpinned" &&
					(transaction.trigger === "teammate_shutdown" ||
						transaction.trigger === "session_end" ||
						(transaction.trigger === "manual" && transaction.target !== undefined));
				if (resource !== "disposed")
					throw new ProjectCleanupEvidenceError(`Process disposal proof changed for ${childId}.`);
				if (!refs || (refs.outputs !== "handed_off" && !mayDiscardConsumed))
					throw new ProjectCleanupEvidenceError(`Output handoff proof changed for ${childId}.`);
				const roles = this.referenceRoles(unit, action.path);
				const blockedRole = roles.find((role) => refs[role] !== "clear");
				if (roles.length === 0 || blockedRole)
					throw new ProjectCleanupEvidenceError(
						`${blockedRole ?? "directory-role"} reference proof changed for ${childId}.`,
					);
				if (roles.includes("sessionDir") && unit.pins.some((pin) => pin.expiresAt > this.now()))
					throw new ProjectCleanupEvidenceError(`An artifact pin appeared for ${childId}.`);
				if (unit.debugRetentionUntil !== undefined && unit.debugRetentionUntil > this.now()) {
					for (const role of roles) {
						const inspection = await boundedEvidence(
							this.host.inspectDirectory(this.directoryRef(unit, role)),
							undefined,
						);
						if (inspection && inspection.bytes <= this.maxDebugBytes)
							throw new ProjectCleanupEvidenceError(`Debug retention is still active for ${childId}.`);
					}
				}
			}
		}
	}

	private referenceRoles(unit: CleanupRuntimeUnitV1, path: string): Array<"runDir" | "sessionDir"> {
		const roles: Array<"runDir" | "sessionDir"> = [];
		if (path === runDirPath(unit.childId)) roles.push("runDir");
		if (path === sessionDirPath(unit.sessionDirId)) roles.push("sessionDir");
		return roles;
	}

	private async finishTransaction(transactionId: string): Promise<void> {
		if (!this.host.transactFencedClaim)
			throw new ProjectCleanupConflictError(
				"Finishing collection requires the shared publication-fenced cleanup claim port.",
			);
		await this.host.transactFencedClaim((catalog) => {
			this.applyFinishedTransaction(catalog, transactionId);
			return { value: undefined, changed: true };
		});
	}

	private applyFinishedTransaction(catalog: ProjectCleanupCatalogV1, transactionId: string): void {
		const transaction = catalog.transactions.find((row) => row.transactionId === transactionId);
		if (!catalog.pathFenceHistoryComplete)
			throw new ProjectCleanupConflictError("Cannot finish collection with incomplete permanent path-fence history.");
		if (!transaction || transaction.actions.some((action) => action.state !== "removed"))
			throw new ProjectCleanupConflictError("Cleanup transaction is not completely removed.");
		const pathFences = new Set(catalog.pathFences);
		for (const action of transaction.actions) {
			if (action.state === "removed") pathFences.add(action.path);
			for (const childId of action.unitIds) {
				const unit = catalog.units.find((row) => row.childId === childId);
				if (!unit) continue;
				if (action.path === runDirPath(unit.childId)) unit.runDirRemoved = true;
				if (action.path === sessionDirPath(unit.sessionDirId)) unit.sessionDirRemoved = true;
			}
		}
		catalog.pathFences = [...pathFences].sort();
		catalog.transactions = catalog.transactions.filter((row) => row !== transaction);
		for (const unit of catalog.units) {
			if ((unit.runDirRemoved || unit.sessionDirRemoved) && (unit.phase === "collecting" || unit.phase === "recovery"))
				unit.phase = "private_collected";
		}
		catalog.units = catalog.units.filter((unit) => !(unit.runDirRemoved && unit.sessionDirRemoved));
		for (const lease of catalog.sessions) {
			if (lease.state === "ended" && !catalog.units.some((unit) => unit.leaseId === lease.leaseId))
				catalog.sessions = catalog.sessions.filter((candidate) => candidate !== lease);
		}
	}

	private preflightCollectionCapacity(catalog: ProjectCleanupCatalogV1, transactionId: string): void {
		const reservedPaths = new Set(catalog.pathFences);
		for (const transaction of catalog.transactions)
			for (const action of transaction.actions) reservedPaths.add(action.path);
		if (
			reservedPaths.size > PROJECT_CLEANUP_MAX_PATH_FENCES ||
			Buffer.byteLength(JSON.stringify([...reservedPaths].sort()), "utf8") > PROJECT_CLEANUP_MAX_PATH_FENCE_BYTES
		)
			throw new ProjectCleanupConflictError("Cleanup path-fence capacity is exhausted; no data was deleted.");

		const inProgress = structuredClone(catalog);
		inProgress.generation += 1;
		const inProgressTransaction = inProgress.transactions.find((row) => row.transactionId === transactionId);
		if (!inProgressTransaction)
			throw new ProjectCleanupConflictError("Collection claim disappeared during capacity preflight.");
		for (const action of inProgressTransaction.actions) action.state = "quarantined";
		this.assertSerializedCatalogCapacity(inProgress);

		const finished = structuredClone(inProgress);
		const finishedTransaction = finished.transactions.find((row) => row.transactionId === transactionId);
		if (!finishedTransaction)
			throw new ProjectCleanupConflictError("Collection claim disappeared during final preflight.");
		for (const action of finishedTransaction.actions) action.state = "removed";
		this.applyFinishedTransaction(finished, transactionId);
		finished.generation += 1;
		this.assertSerializedCatalogCapacity(finished);
	}

	private assertSerializedCatalogCapacity(catalog: ProjectCleanupCatalogV1): void {
		if (Buffer.byteLength(`${JSON.stringify(catalog)}\n`, "utf8") > PROJECT_CLEANUP_MAX_CATALOG_BYTES)
			throw new ProjectCleanupConflictError("Cleanup catalog capacity is exhausted; no data was deleted.");
	}

	private async markTransactionRecovery(transactionId: string): Promise<void> {
		await this.host.transact((catalog) => {
			const transaction = catalog.transactions.find((row) => row.transactionId === transactionId);
			if (!transaction) return { value: undefined };
			transaction.state = "recovery";
			for (const action of transaction.actions) {
				for (const childId of action.unitIds) {
					const unit = catalog.units.find((row) => row.childId === childId);
					if (unit) unit.phase = "recovery";
				}
			}
			return { value: undefined, changed: true };
		});
	}

	private toReport(plan: PlanState, trigger: CleanupTrigger, mode: CleanupMode, applied: string[]): CleanupReportV1 {
		return {
			version: 1,
			root: this.host.root,
			...(plan.catalog.rootId !== "uninitialized" ? { rootId: plan.catalog.rootId } : {}),
			generation: plan.catalog.generation,
			trigger,
			mode,
			planId: plan.planId,
			actions: plan.actions.map((action) => ({ ...action, unitIds: [...action.unitIds] })),
			blockers: [...plan.blockers],
			legacy: [...plan.legacy],
			truncated: plan.truncated,
			applied,
		};
	}

	private requireUnit(catalog: ProjectCleanupCatalogV1, leaseId: string, childId: string): CleanupRuntimeUnitV1 {
		const unit = catalog.units.find((row) => row.childId === childId && row.leaseId === leaseId);
		if (!unit) throw new ProjectCleanupConflictError(`Unknown cleanup unit ${childId} for this session lease.`);
		return unit;
	}

	private directoryRef(unit: CleanupRuntimeUnitV1, kind: "runDir" | "sessionDir"): CleanupDirectoryRef {
		return kind === "runDir"
			? { kind, childId: unit.childId }
			: { kind, childId: unit.childId, sessionDirId: unit.sessionDirId };
	}

	private pathOf(unit: CleanupRuntimeUnitV1, kind: "runDir" | "sessionDir"): string {
		return kind === "runDir" ? runDirPath(unit.childId) : sessionDirPath(unit.sessionDirId);
	}
}

/** Used by adapters/tests to validate a callback-supplied reference path before any policy work. */
export function isCleanupReferencePath(path: string): boolean {
	return isSafeCleanupRelativePath(path);
}
