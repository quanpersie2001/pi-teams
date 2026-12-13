// Versioned project-local cleanup metadata and pure validation contracts.
// Filesystem/process authority remains in app ports and pi/ adapters.

export const PROJECT_CLEANUP_VERSION = 2 as const;
export const PROJECT_CLEANUP_MAX_CATALOG_BYTES = 4 * 1024 * 1024;
export const PROJECT_CLEANUP_MAX_PATH_FENCES = 8192;
export const PROJECT_CLEANUP_MAX_PATH_FENCE_BYTES = 1.25 * 1024 * 1024;
export const PROJECT_CLEANUP_MAX_SESSIONS = 512;
export const PROJECT_CLEANUP_MAX_UNITS = 4096;
export const PROJECT_CLEANUP_MAX_TRANSACTIONS = 64;
export const PROJECT_CLEANUP_MAX_RUN_IDS = 128;
export const PROJECT_CLEANUP_MAX_PINS_PER_UNIT = 32;
export const PROJECT_CLEANUP_MAX_CANDIDATES = 64;
export const PROJECT_CLEANUP_MAX_DELETIONS = 16;
export const PROJECT_CLEANUP_MAX_TREE_ENTRIES = 4096;
export const PROJECT_CLEANUP_MAX_PIN_AGE_MS = 30 * 24 * 60 * 60 * 1000;
export const PROJECT_CLEANUP_MAX_DEBUG_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const PROJECT_CLEANUP_DEFAULT_DEBUG_BYTES = 32 * 1024 * 1024;

export type CleanupProof = "proven" | "refuted" | "unknown";
export type CleanupOwnerProof = "live" | "dead" | "unknown";
export type CleanupResourceProof = "disposed" | "live" | "unknown";
export type CleanupReferenceProof = "clear" | "referenced" | "unknown";
export type CleanupOutputProof = "handed_off" | "consumed_unpinned" | "blocked" | "unknown";
export type CleanupTrigger = "teammate_shutdown" | "session_end" | "project_start" | "manual";
export type CleanupMode = "dry-run" | "apply";
export type CleanupUnitPhase =
	| "provisioning"
	| "active"
	| "disposed_retained"
	| "shutdown_ready"
	| "private_collected"
	| "collecting"
	| "recovery";
export type CleanupPathKind = "runDir" | "sessionDir";
export type CleanupActionState = "pending" | "quarantined" | "removed";

export interface CleanupHostIdentity {
	pid: number;
	/** OS process birth identity; never a TTL or a caller-asserted liveness flag. */
	birthId: string;
	nonce: string;
	/** Opaque host/boot/PID-namespace hash; legacy missing scope must remain unknown. */
	hostId?: string;
}

export interface CleanupFileIdentity {
	dev: string;
	ino: string;
}

export interface CleanupSessionLeaseV1 {
	leaseId: string;
	sessionId: string;
	teamId: string;
	identity: CleanupHostIdentity;
	state: "active" | "ending" | "ended";
	createdAt: number;
}

export interface CleanupArtifactPinV1 {
	pinId: string;
	path: string;
	owner: string;
	createdAt: number;
	expiresAt: number;
}

/** Trusted runtime-owner record of an already-verified process disposal. */
export interface CleanupDisposalReceiptV1 {
	kind: "verified-process-disposal";
	runId: string;
	membershipId?: string;
	verifiedAt: number;
}

/** Trusted backend control-flow proof that launcher.launch was never invoked. */
export interface CleanupNeverLaunchedReceiptV1 {
	kind: "verified-never-launched";
	runId: string;
	membershipId?: string;
	observedAt: number;
}

export type CleanupRunIndexFailureReason =
	| "observation-failed"
	| "overflow"
	| "ambiguous-association"
	| "run-id-capacity"
	| "launch-observation-gap";

export interface CleanupRunIndexBinding {
	sessionId: string;
	teamId: string;
	sessionDirId: string;
	membershipId?: string;
	originalRunId: string;
}

export type CleanupRunIndexClosure =
	| { state: "complete"; runIds: readonly string[]; closedAt: number }
	| { state: "incomplete"; reason: CleanupRunIndexFailureReason; closedAt: number };

interface CleanupRunIndexReceiptBindingV1 extends CleanupRunIndexBinding {
	version: 1;
	leaseId: string;
	childId: string;
}

/** Versioned native producer path, not standalone process/output/reference authority. */
export type CleanupNativeRunIndexProducerProof = "child-quiesced-v1" | "never-launched-v1";

export type CleanupRunIndexReceiptV1 =
	| (CleanupRunIndexReceiptBindingV1 & { state: "open" })
	| (CleanupRunIndexReceiptBindingV1 & {
			state: "complete";
			runIds: string[];
			closedAt: number;
			producerProof?: CleanupNativeRunIndexProducerProof;
	  })
	| (CleanupRunIndexReceiptBindingV1 & {
			state: "incomplete";
			reason: CleanupRunIndexFailureReason;
			closedAt: number;
	  });

export interface CleanupRuntimeUnitV1 {
	childId: string;
	leaseId: string;
	sessionId: string;
	teamId: string;
	membershipId?: string;
	/** The cold-resume source directory; it may be shared by several childIds. */
	sessionDirId: string;
	runIds: string[];
	phase: CleanupUnitPhase;
	runDirRemoved: boolean;
	sessionDirRemoved: boolean;
	runDirIdentity?: CleanupFileIdentity;
	sessionDirIdentity?: CleanupFileIdentity;
	debugRetentionUntil?: number;
	runIndexReceipt?: CleanupRunIndexReceiptV1;
	disposalReceipt?: CleanupDisposalReceiptV1;
	neverLaunchedReceipt?: CleanupNeverLaunchedReceiptV1;
	pins: CleanupArtifactPinV1[];
	updatedAt: number;
}

export interface CleanupCollectionActionV1 {
	actionId: string;
	kind: CleanupPathKind;
	/** Generated from unit IDs; always root-relative and validated against catalog units. */
	path: string;
	unitIds: string[];
	expectedIdentity: CleanupFileIdentity;
	trashName: string;
	state: CleanupActionState;
}

export interface CleanupTransactionV1 {
	transactionId: string;
	planId: string;
	trigger: CleanupTrigger;
	target?: CleanupTarget;
	createdAt: number;
	state: "collecting" | "recovery";
	actions: CleanupCollectionActionV1[];
}

export interface ProjectCleanupCatalog {
	version: typeof PROJECT_CLEANUP_VERSION;
	rootId: string;
	generation: number;
	sessions: CleanupSessionLeaseV1[];
	units: CleanupRuntimeUnitV1[];
	transactions: CleanupTransactionV1[];
	/** Sorted, permanent generated paths whose directories have been removed. */
	pathFences: string[];
	/** False means older, already-pruned path history cannot be reconstructed. */
	pathFenceHistoryComplete: boolean;
	lastAutomaticSweepAt?: number;
}

/** @deprecated Preserved API name; this is the canonical v2 catalog shape. */
export type ProjectCleanupCatalogV1 = ProjectCleanupCatalog;

export interface LegacyProjectCleanupCatalogV1
	extends Omit<ProjectCleanupCatalog, "version" | "pathFences" | "pathFenceHistoryComplete"> {
	version: 1;
}

export interface CleanupDirectoryRef {
	kind: CleanupPathKind;
	childId: string;
	sessionDirId?: string;
}

export interface CleanupPathInspection {
	identity: CleanupFileIdentity;
	bytes: number;
	entries: number;
}

export interface CleanupLegacyCandidate {
	name: string;
	path: string;
	reason: string;
}

export interface CleanupActionPlan {
	kind: CleanupPathKind;
	path: string;
	unitIds: string[];
	expectedIdentity: CleanupFileIdentity;
}

export interface CleanupBlocker {
	unitId?: string;
	path?: string;
	reason: string;
}

export interface CleanupReportV1 {
	version: 1;
	root: string;
	rootId?: string;
	generation: number;
	trigger: CleanupTrigger;
	mode: CleanupMode;
	planId: string;
	actions: CleanupActionPlan[];
	blockers: CleanupBlocker[];
	legacy: CleanupLegacyCandidate[];
	truncated: boolean;
	applied: string[];
}

export interface CleanupTarget {
	leaseId?: string;
	teamId?: string;
	sessionId?: string;
	membershipId?: string;
	childIds?: string[];
}

export interface CleanupRequest {
	trigger: CleanupTrigger;
	mode: CleanupMode;
	target?: CleanupTarget;
	/** Required for manual apply; an exact dry-run digest, never an override. */
	confirmPlanId?: string;
}

export class ProjectCleanupMetadataError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ProjectCleanupMetadataError";
	}
}

export function runDirPath(childId: string): string {
	return `sessions/${childId}`;
}

export function sessionDirPath(sessionDirId: string): string {
	return `sessions/${sessionDirId}`;
}

export function isSafeCleanupId(value: unknown): value is string {
	return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value);
}

export function isSafeCleanupRelativePath(value: unknown): value is string {
	if (typeof value !== "string" || value.length === 0 || value.length > 1024) return false;
	if (value.startsWith("/") || value.includes("\\") || value.includes(":") || value.includes("\0")) return false;
	const segments = value.split("/");
	return segments.every(
		(segment) => segment.length > 0 && segment !== "." && segment !== ".." && /^[A-Za-z0-9._-]+$/.test(segment),
	);
}

function record(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function exactKeys(
	value: Record<string, unknown>,
	required: readonly string[],
	optional: readonly string[] = [],
): boolean {
	const keys = Object.keys(value);
	return (
		required.every((key) => Object.hasOwn(value, key)) &&
		keys.every((key) => required.includes(key) || optional.includes(key))
	);
}

function safeNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export function isCleanupHostIdentity(value: unknown): value is CleanupHostIdentity {
	return (
		record(value) &&
		exactKeys(value, ["pid", "birthId", "nonce"], ["hostId"]) &&
		(value.hostId === undefined || (typeof value.hostId === "string" && /^[a-f0-9]{64}$/.test(value.hostId))) &&
		Number.isSafeInteger(value.pid) &&
		(value.pid as number) > 0 &&
		typeof value.birthId === "string" &&
		value.birthId.length > 0 &&
		value.birthId.length <= 512 &&
		typeof value.nonce === "string" &&
		/^[a-f0-9-]{16,128}$/i.test(value.nonce)
	);
}

function validFileIdentity(value: unknown): value is CleanupFileIdentity {
	return (
		record(value) &&
		exactKeys(value, ["dev", "ino"]) &&
		typeof value.dev === "string" &&
		value.dev.length > 0 &&
		value.dev.length <= 128 &&
		typeof value.ino === "string" &&
		value.ino.length > 0 &&
		value.ino.length <= 128
	);
}

function validLease(value: unknown): value is CleanupSessionLeaseV1 {
	return (
		record(value) &&
		exactKeys(value, ["leaseId", "sessionId", "teamId", "identity", "state", "createdAt"]) &&
		isSafeCleanupId(value.leaseId) &&
		isSafeCleanupId(value.sessionId) &&
		isSafeCleanupId(value.teamId) &&
		isCleanupHostIdentity(value.identity) &&
		(value.state === "active" || value.state === "ending" || value.state === "ended") &&
		safeNumber(value.createdAt)
	);
}

export function isCleanupDisposalReceipt(value: unknown): value is CleanupDisposalReceiptV1 {
	return (
		record(value) &&
		exactKeys(value, ["kind", "runId", "verifiedAt"], ["membershipId"]) &&
		value.kind === "verified-process-disposal" &&
		isSafeCleanupId(value.runId) &&
		(!Object.hasOwn(value, "membershipId") || isSafeCleanupId(value.membershipId)) &&
		Number.isSafeInteger(value.verifiedAt) &&
		(value.verifiedAt as number) >= 0
	);
}

export function isCleanupNeverLaunchedReceipt(value: unknown): value is CleanupNeverLaunchedReceiptV1 {
	return (
		record(value) &&
		exactKeys(value, ["kind", "runId", "observedAt"], ["membershipId"]) &&
		value.kind === "verified-never-launched" &&
		isSafeCleanupId(value.runId) &&
		(!Object.hasOwn(value, "membershipId") || isSafeCleanupId(value.membershipId)) &&
		Number.isSafeInteger(value.observedAt) &&
		(value.observedAt as number) >= 0
	);
}

export function isCleanupRunIndexBinding(value: unknown): value is CleanupRunIndexBinding {
	return (
		record(value) &&
		exactKeys(value, ["sessionId", "teamId", "sessionDirId", "originalRunId"], ["membershipId"]) &&
		isSafeCleanupId(value.sessionId) &&
		isSafeCleanupId(value.teamId) &&
		isSafeCleanupId(value.sessionDirId) &&
		isSafeCleanupId(value.originalRunId) &&
		(!Object.hasOwn(value, "membershipId") || isSafeCleanupId(value.membershipId))
	);
}

function validRunIndexClosedAt(value: unknown): value is number {
	return Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= 8_640_000_000_000_000;
}

function canonicalRunIds(value: unknown): value is string[] {
	return (
		Array.isArray(value) &&
		value.length <= PROJECT_CLEANUP_MAX_RUN_IDS &&
		value.every(isSafeCleanupId) &&
		value.every((runId, index) => {
			if (typeof runId !== "string") return false;
			if (index === 0) return true;
			const previous = value[index - 1];
			return typeof previous === "string" && previous < runId;
		})
	);
}

function sameRunIdSet(a: readonly string[], b: readonly string[]): boolean {
	if (a.length !== b.length) return false;
	const sortedA = [...a].sort();
	const sortedB = [...b].sort();
	return sortedA.every((runId, index) => runId === sortedB[index]);
}

export function isCleanupRunIndexClosure(value: unknown): value is CleanupRunIndexClosure {
	if (!record(value)) return false;
	if (value.state === "complete")
		return (
			exactKeys(value, ["state", "runIds", "closedAt"]) &&
			canonicalRunIds(value.runIds) &&
			validRunIndexClosedAt(value.closedAt)
		);
	if (value.state === "incomplete")
		return (
			exactKeys(value, ["state", "reason", "closedAt"]) &&
			["observation-failed", "overflow", "ambiguous-association", "run-id-capacity", "launch-observation-gap"].includes(
				String(value.reason),
			) &&
			validRunIndexClosedAt(value.closedAt)
		);
	return false;
}

function validRunIndexReceipt(value: unknown, unit: CleanupRuntimeUnitV1): value is CleanupRunIndexReceiptV1 {
	if (!record(value)) return false;
	const identityKeys = [
		"version",
		"state",
		"leaseId",
		"childId",
		"sessionId",
		"teamId",
		"sessionDirId",
		"originalRunId",
	];
	const membershipMatches =
		Object.hasOwn(value, "membershipId") === Object.hasOwn(unit, "membershipId") &&
		value.membershipId === unit.membershipId &&
		(!Object.hasOwn(value, "membershipId") || isSafeCleanupId(value.membershipId));
	if (
		value.version !== 1 ||
		!isSafeCleanupId(value.leaseId) ||
		!isSafeCleanupId(value.childId) ||
		!isSafeCleanupId(value.sessionId) ||
		!isSafeCleanupId(value.teamId) ||
		!isSafeCleanupId(value.sessionDirId) ||
		!isSafeCleanupId(value.originalRunId) ||
		value.leaseId !== unit.leaseId ||
		value.childId !== unit.childId ||
		value.sessionId !== unit.sessionId ||
		value.teamId !== unit.teamId ||
		value.sessionDirId !== unit.sessionDirId ||
		!membershipMatches ||
		unit.runIds[0] !== value.originalRunId
	)
		return false;
	if (value.state === "open") return exactKeys(value, identityKeys, ["membershipId"]);
	if (value.state === "complete")
		return (
			exactKeys(value, [...identityKeys, "runIds", "closedAt"], ["membershipId", "producerProof"]) &&
			(!Object.hasOwn(value, "producerProof") ||
				value.producerProof === "child-quiesced-v1" ||
				(value.producerProof === "never-launched-v1" && Array.isArray(value.runIds) && value.runIds.length === 1)) &&
			canonicalRunIds(value.runIds) &&
			value.runIds.includes(value.originalRunId) &&
			validRunIndexClosedAt(value.closedAt) &&
			sameRunIdSet(value.runIds, unit.runIds)
		);
	if (value.state === "incomplete")
		return (
			exactKeys(value, [...identityKeys, "reason", "closedAt"], ["membershipId"]) &&
			["observation-failed", "overflow", "ambiguous-association", "run-id-capacity", "launch-observation-gap"].includes(
				String(value.reason),
			) &&
			validRunIndexClosedAt(value.closedAt)
		);
	return false;
}

export function hasCompleteCleanupRunIndexReceipt(unit: CleanupRuntimeUnitV1): boolean {
	return unit.runIndexReceipt?.state === "complete" && validRunIndexReceipt(unit.runIndexReceipt, unit);
}

/** Native collection additionally requires current protocol provenance; legacy COMPLETE is not upgraded. */
export function hasCompleteNativeCleanupRunIndexReceipt(unit: CleanupRuntimeUnitV1): boolean {
	if (!hasCompleteCleanupRunIndexReceipt(unit) || unit.runIndexReceipt?.state !== "complete") return false;
	return (
		unit.runIndexReceipt.producerProof === "child-quiesced-v1" ||
		(unit.runIndexReceipt.producerProof === "never-launched-v1" && unit.runIndexReceipt.runIds.length === 1)
	);
}

function validPin(value: unknown, sessionDirId: string): value is CleanupArtifactPinV1 {
	return (
		record(value) &&
		exactKeys(value, ["pinId", "path", "owner", "createdAt", "expiresAt"]) &&
		isSafeCleanupId(value.pinId) &&
		isSafeCleanupRelativePath(value.path) &&
		value.path.startsWith(`${sessionDirPath(sessionDirId)}/`) &&
		typeof value.owner === "string" &&
		value.owner.length > 0 &&
		value.owner.length <= 256 &&
		safeNumber(value.createdAt) &&
		safeNumber(value.expiresAt) &&
		value.expiresAt > value.createdAt &&
		value.expiresAt - value.createdAt <= PROJECT_CLEANUP_MAX_PIN_AGE_MS
	);
}

function validUnit(value: unknown): value is CleanupRuntimeUnitV1 {
	if (!record(value)) return false;
	const required = [
		"childId",
		"leaseId",
		"sessionId",
		"teamId",
		"sessionDirId",
		"runIds",
		"phase",
		"runDirRemoved",
		"sessionDirRemoved",
		"pins",
		"updatedAt",
	];
	const optional = [
		"membershipId",
		"runDirIdentity",
		"sessionDirIdentity",
		"debugRetentionUntil",
		"disposalReceipt",
		"neverLaunchedReceipt",
		"runIndexReceipt",
	];
	if (!exactKeys(value, required, optional)) return false;
	if (
		!isSafeCleanupId(value.childId) ||
		!isSafeCleanupId(value.leaseId) ||
		!isSafeCleanupId(value.sessionId) ||
		!isSafeCleanupId(value.teamId) ||
		!isSafeCleanupId(value.sessionDirId) ||
		(value.membershipId !== undefined && !isSafeCleanupId(value.membershipId)) ||
		!Array.isArray(value.runIds) ||
		value.runIds.length > PROJECT_CLEANUP_MAX_RUN_IDS ||
		!value.runIds.every(isSafeCleanupId) ||
		new Set(value.runIds).size !== value.runIds.length ||
		!(
			[
				"provisioning",
				"active",
				"disposed_retained",
				"shutdown_ready",
				"private_collected",
				"collecting",
				"recovery",
			] as unknown[]
		).includes(value.phase) ||
		typeof value.runDirRemoved !== "boolean" ||
		typeof value.sessionDirRemoved !== "boolean" ||
		(value.runDirIdentity !== undefined && !validFileIdentity(value.runDirIdentity)) ||
		(value.sessionDirIdentity !== undefined && !validFileIdentity(value.sessionDirIdentity)) ||
		(value.debugRetentionUntil !== undefined && !safeNumber(value.debugRetentionUntil)) ||
		(Object.hasOwn(value, "disposalReceipt") && !isCleanupDisposalReceipt(value.disposalReceipt)) ||
		(Object.hasOwn(value, "neverLaunchedReceipt") && !isCleanupNeverLaunchedReceipt(value.neverLaunchedReceipt)) ||
		(Object.hasOwn(value, "runIndexReceipt") &&
			!validRunIndexReceipt(value.runIndexReceipt, value as unknown as CleanupRuntimeUnitV1)) ||
		(Object.hasOwn(value, "disposalReceipt") && Object.hasOwn(value, "neverLaunchedReceipt")) ||
		!Array.isArray(value.pins) ||
		value.pins.length > PROJECT_CLEANUP_MAX_PINS_PER_UNIT ||
		!value.pins.every((pin) => validPin(pin, value.sessionDirId as string)) ||
		new Set(value.pins.map((pin) => (pin as CleanupArtifactPinV1).pinId)).size !== value.pins.length ||
		!safeNumber(value.updatedAt)
	)
		return false;
	return true;
}

function validAction(value: unknown): value is CleanupCollectionActionV1 {
	return (
		record(value) &&
		exactKeys(value, ["actionId", "kind", "path", "unitIds", "expectedIdentity", "trashName", "state"]) &&
		isSafeCleanupId(value.actionId) &&
		(value.kind === "runDir" || value.kind === "sessionDir") &&
		isSafeCleanupRelativePath(value.path) &&
		Array.isArray(value.unitIds) &&
		value.unitIds.length > 0 &&
		value.unitIds.length <= PROJECT_CLEANUP_MAX_CANDIDATES &&
		value.unitIds.every(isSafeCleanupId) &&
		new Set(value.unitIds).size === value.unitIds.length &&
		validFileIdentity(value.expectedIdentity) &&
		isSafeCleanupId(value.trashName) &&
		(value.state === "pending" || value.state === "quarantined" || value.state === "removed")
	);
}

function validTarget(value: unknown): value is CleanupTarget {
	if (!record(value)) return false;
	const optional = ["leaseId", "teamId", "sessionId", "membershipId", "childIds"];
	if (!Object.keys(value).every((key) => optional.includes(key))) return false;
	if (
		(value.leaseId !== undefined && !isSafeCleanupId(value.leaseId)) ||
		(value.teamId !== undefined && !isSafeCleanupId(value.teamId)) ||
		(value.sessionId !== undefined && !isSafeCleanupId(value.sessionId)) ||
		(value.membershipId !== undefined && !isSafeCleanupId(value.membershipId)) ||
		(value.childIds !== undefined &&
			(!Array.isArray(value.childIds) ||
				value.childIds.length === 0 ||
				value.childIds.length > PROJECT_CLEANUP_MAX_CANDIDATES ||
				!value.childIds.every(isSafeCleanupId) ||
				new Set(value.childIds).size !== value.childIds.length))
	) {
		return false;
	}
	return optional.some((key) => Object.hasOwn(value, key));
}

function validTransaction(value: unknown): value is CleanupTransactionV1 {
	if (
		!record(value) ||
		!exactKeys(value, ["transactionId", "planId", "trigger", "createdAt", "state", "actions"], ["target"]) ||
		!isSafeCleanupId(value.transactionId) ||
		typeof value.planId !== "string" ||
		!/^[a-f0-9]{64}$/.test(value.planId) ||
		!["teammate_shutdown", "session_end", "project_start", "manual"].includes(String(value.trigger)) ||
		(value.target !== undefined && !validTarget(value.target)) ||
		(value.trigger === "teammate_shutdown" &&
			(!value.target || !("leaseId" in value.target) || !value.target.membershipId)) ||
		(value.trigger === "session_end" && (!value.target || !("leaseId" in value.target))) ||
		!safeNumber(value.createdAt) ||
		(value.state !== "collecting" && value.state !== "recovery") ||
		!Array.isArray(value.actions) ||
		value.actions.length === 0 ||
		value.actions.length > PROJECT_CLEANUP_MAX_DELETIONS ||
		!value.actions.every(validAction)
	)
		return false;
	const actions = value.actions as CleanupCollectionActionV1[];
	return (
		new Set(actions.map((action) => action.actionId)).size === actions.length &&
		new Set(actions.map((action) => action.path)).size === actions.length &&
		new Set(actions.map((action) => action.trashName)).size === actions.length
	);
}

function isCanonicalPathFenceArray(value: unknown): value is string[] {
	return (
		Array.isArray(value) &&
		value.length <= PROJECT_CLEANUP_MAX_PATH_FENCES &&
		value.every((path) => typeof path === "string" && /^sessions\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(path)) &&
		value.every((path, index) => index === 0 || value[index - 1] < path) &&
		Buffer.byteLength(JSON.stringify(value), "utf8") <= PROJECT_CLEANUP_MAX_PATH_FENCE_BYTES
	);
}

function isCatalogSchema(
	value: unknown,
	legacy: boolean,
): value is ProjectCleanupCatalogV1 | LegacyProjectCleanupCatalogV1 {
	if (!record(value)) return false;
	const keysValid = legacy
		? exactKeys(
				value,
				["version", "rootId", "generation", "sessions", "units", "transactions"],
				["lastAutomaticSweepAt"],
			)
		: exactKeys(
				value,
				[
					"version",
					"rootId",
					"generation",
					"sessions",
					"units",
					"transactions",
					"pathFences",
					"pathFenceHistoryComplete",
				],
				["lastAutomaticSweepAt"],
			);
	if (
		!keysValid ||
		value.version !== (legacy ? 1 : PROJECT_CLEANUP_VERSION) ||
		(!legacy &&
			(!isCanonicalPathFenceArray(value.pathFences) || typeof value.pathFenceHistoryComplete !== "boolean")) ||
		!isSafeCleanupId(value.rootId) ||
		!Number.isSafeInteger(value.generation) ||
		(value.generation as number) < 0 ||
		!Array.isArray(value.sessions) ||
		value.sessions.length > PROJECT_CLEANUP_MAX_SESSIONS ||
		!value.sessions.every(validLease) ||
		new Set(value.sessions.map((lease) => lease.leaseId)).size !== value.sessions.length ||
		!Array.isArray(value.units) ||
		value.units.length > PROJECT_CLEANUP_MAX_UNITS ||
		!value.units.every(validUnit) ||
		new Set(value.units.map((unit) => unit.childId)).size !== value.units.length ||
		!Array.isArray(value.transactions) ||
		value.transactions.length > PROJECT_CLEANUP_MAX_TRANSACTIONS ||
		!value.transactions.every(validTransaction) ||
		new Set(value.transactions.map((transaction) => transaction.transactionId)).size !== value.transactions.length ||
		(value.lastAutomaticSweepAt !== undefined && !safeNumber(value.lastAutomaticSweepAt))
	)
		return false;

	const leases = new Map((value.sessions as CleanupSessionLeaseV1[]).map((lease) => [lease.leaseId, lease]));
	const runOwners = new Map<string, { childId: string; count: number }>();
	for (const unit of value.units as CleanupRuntimeUnitV1[]) {
		const lease = leases.get(unit.leaseId);
		if (!lease || lease.sessionId !== unit.sessionId || lease.teamId !== unit.teamId) return false;
		for (const runId of unit.runIds) {
			const owner = runOwners.get(runId);
			if (owner) owner.count++;
			else runOwners.set(runId, { childId: unit.childId, count: 1 });
		}
	}
	for (const unit of value.units as CleanupRuntimeUnitV1[]) {
		if (
			unit.runIndexReceipt?.state === "complete" &&
			unit.runIndexReceipt.runIds.some(
				(runId) => runOwners.get(runId)?.childId !== unit.childId || runOwners.get(runId)?.count !== 1,
			)
		)
			return false;
		const receipt = unit.disposalReceipt;
		if (
			receipt &&
			(receipt.membershipId !== unit.membershipId ||
				!unit.runIds.includes(receipt.runId) ||
				runOwners.get(receipt.runId)?.childId !== unit.childId ||
				runOwners.get(receipt.runId)?.count !== 1)
		)
			return false;
		const neverLaunchedReceipt = unit.neverLaunchedReceipt;
		if (
			neverLaunchedReceipt &&
			(neverLaunchedReceipt.membershipId !== unit.membershipId ||
				unit.runIds.length !== 1 ||
				unit.runIds[0] !== neverLaunchedReceipt.runId ||
				runOwners.get(neverLaunchedReceipt.runId)?.childId !== unit.childId ||
				runOwners.get(neverLaunchedReceipt.runId)?.count !== 1)
		)
			return false;
	}
	const fencedUnits = new Map<string, string>();
	for (const transaction of value.transactions as CleanupTransactionV1[]) {
		for (const action of transaction.actions) {
			const units = action.unitIds.map((id) =>
				(value.units as CleanupRuntimeUnitV1[]).find((unit) => unit.childId === id),
			);
			if (units.some((unit) => unit === undefined)) return false;
			if (action.kind === "runDir" && (units.length !== 1 || action.path !== runDirPath(units[0]?.childId ?? "")))
				return false;
			if (
				action.kind === "sessionDir" &&
				(!units.some((unit) => action.path === sessionDirPath(unit?.sessionDirId ?? "")) ||
					units.some(
						(unit) =>
							action.path !== sessionDirPath(unit?.sessionDirId ?? "") &&
							action.path !== runDirPath(unit?.childId ?? ""),
					))
			)
				return false;
			for (const unit of units) {
				if (!unit) return false;
				if (fencedUnits.has(unit.childId) && fencedUnits.get(unit.childId) !== transaction.transactionId) return false;
				if (
					unit.phase !== (transaction.state === "collecting" ? "collecting" : "recovery") ||
					(!(action.path === runDirPath(unit.childId) && !unit.runDirRemoved) &&
						!(action.path === sessionDirPath(unit.sessionDirId) && !unit.sessionDirRemoved))
				)
					return false;
				fencedUnits.set(unit.childId, transaction.transactionId);
			}
		}
	}
	if (
		(value.units as CleanupRuntimeUnitV1[]).some(
			(unit) => (unit.phase === "collecting" || unit.phase === "recovery") !== fencedUnits.has(unit.childId),
		)
	)
		return false;
	return true;
}

export function isProjectCleanupCatalog(value: unknown): value is ProjectCleanupCatalogV1 {
	return isCatalogSchema(value, false);
}

export function isLegacyProjectCleanupCatalogV1(value: unknown): value is LegacyProjectCleanupCatalogV1 {
	return isCatalogSchema(value, true);
}

export function parseProjectCleanupCatalog(value: unknown): ProjectCleanupCatalogV1 {
	if (isProjectCleanupCatalog(value)) return value;
	if (!isLegacyProjectCleanupCatalogV1(value)) {
		const version = record(value) && typeof value.version === "number" ? value.version : "unknown";
		throw new ProjectCleanupMetadataError(`Invalid or unsupported project cleanup catalog (version ${version}).`);
	}
	const pathFences = new Set<string>();
	for (const unit of value.units) {
		if (unit.runDirRemoved) pathFences.add(runDirPath(unit.childId));
		if (unit.sessionDirRemoved) pathFences.add(sessionDirPath(unit.sessionDirId));
	}
	for (const transaction of value.transactions) {
		for (const action of transaction.actions) if (action.state === "removed") pathFences.add(action.path);
	}
	return {
		...value,
		version: PROJECT_CLEANUP_VERSION,
		pathFences: [...pathFences].sort(),
		pathFenceHistoryComplete: false,
	};
}

export function assertProjectCleanupCatalog(value: unknown): asserts value is ProjectCleanupCatalogV1 {
	if (!isProjectCleanupCatalog(value)) {
		const version = record(value) && typeof value.version === "number" ? value.version : "unknown";
		throw new ProjectCleanupMetadataError(`Invalid or unsupported project cleanup catalog (version ${version}).`);
	}
}

/** Pure model/test constructor; a host discovering an existing root must pass false. */
export function emptyProjectCleanupCatalog(rootId: string, pathFenceHistoryComplete = true): ProjectCleanupCatalogV1 {
	if (!isSafeCleanupId(rootId)) throw new ProjectCleanupMetadataError("Invalid project cleanup root identity.");
	return {
		version: PROJECT_CLEANUP_VERSION,
		rootId,
		generation: 0,
		sessions: [],
		units: [],
		transactions: [],
		pathFences: [],
		pathFenceHistoryComplete,
	};
}
