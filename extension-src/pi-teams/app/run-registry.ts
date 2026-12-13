// Process-only durable run registry/history file I/O.
//
// Registry rows retain process identity while work is active or terminal cleanup
// remains pending. History rows retain outcomes and session paths for cold resume.
// Parsed legacy or malformed rows remain opaque and are never adopted.

import type { AgentRun, AgentRunStatus, UsageSummary } from "../domain/agent-run.js";
import type { AgentBackendHandle } from "../domain/backend.js";
import type { AgentOwner, DeliveryPolicy, ParentSessionRef } from "../domain/delivery.js";
import type { LauncherHandle } from "../domain/process-launcher.js";
import type { ProcessResourceLifecycleContext, ProcessResourceObservation } from "../domain/runtime-resource.js";
import type { WorktreeResult } from "../domain/worktree.js";

/** Durable identity used for active-run persistence and identity-checked disposal. */
export interface SerializableBackendHandle {
	kind: "process";
	childId: string;
	socketPath: string;
	token: string;
	runDir: string;
	launcher: LauncherHandle;
	/** Recovery metadata only; cold disposal must not infer control-flow/OS proof from it. */
	preChild?: {
		version: 1;
		context: ProcessResourceLifecycleContext;
		launchInvoked: boolean;
		observationRequired: boolean;
		observation?: Exclude<ProcessResourceObservation, { kind: "run-index" | "run-index-closed" }>;
	};
	/** Separate presentation pane; never the execution authority. */
	viewer?: LauncherHandle;
	sessionFile?: string;
}

/** Durable worktree metadata needed to retain or explicitly release a checkout. */
export interface SerializableWorktreeInfo {
	baseRepo: string;
	path: string;
	checkoutRoot?: string;
	baseSha?: string;
	branch?: string;
}

/** One process-backed run persisted independently from its child process. */
export interface AgentRegistryEntry {
	id: string;
	type: string;
	description: string;
	/** Teammate address this run was spawned under (ADR 0007 §2). */
	teammateName?: string;
	/** Exact membership incarnation; legacy records may omit it. */
	membershipId?: string;
	/**
	 * Frozen native emitter identity. A valid marker is a nonempty exact string
	 * of at most 256 characters with no edge whitespace or control characters;
	 * absent or malformed legacy values grant no native write authority.
	 */
	nativeWriterId?: string;
	/** Effective teammate identity color, normalized to lowercase #RRGGBB. */
	teammateColor?: string;
	status: AgentRunStatus;
	backend: "process";
	handle?: SerializableBackendHandle;
	model?: string;
	modelFallback?: string;
	sessionFile?: string;
	/** Absolute path of the run's full-result artifact (result.md). */
	resultFile?: string;
	/** Inline result copy; preview-bounded when resultTruncated is true. */
	result?: string;
	resultTruncated?: boolean;
	resultOriginalLength?: number;
	error?: string;
	recoveryError?: string;
	/** Durable proof that the concrete serialized process handle was disposed. */
	cleanupProof?: {
		kind: "verified-process-disposal";
		runId: string;
		membershipId?: string;
		verifiedAt: number;
	};
	cwd: string;
	configCwd: string;
	owner: AgentOwner;
	delivery: DeliveryPolicy;
	startedAt: number;
	completedAt?: number;
	parentSession?: ParentSessionRef;
	toolUses?: number;
	turns?: number;
	usage?: UsageSummary;
	isBackground?: boolean;
	resultConsumed?: boolean;
	worktreeReleased?: boolean;
	worktree?: SerializableWorktreeInfo;
	worktreeResult?: WorktreeResult;
	/** Effective wall budget (seconds) frozen at admission; 0 = unlimited. */
	budgetTimeout?: number;
	/** Effective idle budget (seconds) frozen at admission; 0 = unlimited. */
	budgetIdleTimeout?: number;
	/** Epoch ms the frozen budgets began counting (immediately before launch/resume). */
	budgetStartedAt?: number;
	/** Epoch ms of the last counted child output. */
	budgetLastOutputAt?: number;
	/** Budget whose expiry stopped the run. */
	budgetExhausted?: "timeout" | "idle_timeout";
	/** Seconds of the exhausted budget. */
	budgetSeconds?: number;
}

/** Incompatible historical rows are retained byte-for-value without adoption. */
export interface IncompatibleRegistryEntry {
	kind: "incompatible";
	raw: unknown;
	reason: string;
}

export type PersistedRegistryEntry = AgentRegistryEntry | IncompatibleRegistryEntry;

/** Completed process-backed run/session history row. */
export interface CompletedRunHistoryEntry extends Omit<AgentRegistryEntry, "handle"> {
	completedAt: number;
}

export type TerminalRunPruneSource = "registry" | "history";

/** Snapshot rows must still match exactly when a terminal prune is attempted. */
export interface TerminalRunPruneExpectations {
	registry: readonly AgentRegistryEntry[];
	history: readonly CompletedRunHistoryEntry[];
}

/** External cleanup/handoff proof; this callback must be synchronous and read-only. */
export type TerminalRunPruneVerifier = (entry: AgentRegistryEntry, source: TerminalRunPruneSource) => boolean;

export interface TerminalRunPruneResult {
	registry: string[];
	history: string[];
}

/** Exact id+owner identity for one row emitted by the current manager. */
export interface ManagedRegistryRowIdentity {
	id: string;
	owner: AgentOwner;
}

/** Durable state adapter; registry writers preserve incompatible raw rows. */
export interface SubagentRunStore {
	readRegistry(): PersistedRegistryEntry[];
	writeRegistry(entries: readonly PersistedRegistryEntry[]): void;
	/**
	 * Persist a registry snapshot. With `managedRows` omitted, the filesystem
	 * adapter retains legacy conversation-owner scope for unmarked rows only;
	 * this compatibility mode is not native writer authority. With the third
	 * argument present (including `[]`), it is strict native mode: `sessionId`
	 * is the writer ID, and each incoming/removable row must have that exact
	 * nativeWriterId plus an exact granted id+owner identity. Both modes merge
	 * latest disk state and preserve native-marked rows from legacy writes.
	 * Optional for legacy adapters without cross-process atomic guarantees.
	 */
	writeOwnedRegistry?(
		sessionId: string,
		entries: readonly PersistedRegistryEntry[],
		managedRows?: readonly ManagedRegistryRowIdentity[],
	): void;
	readHistory(): CompletedRunHistoryEntry[];
	recordCompleted(entry: CompletedRunHistoryEntry): void;
	/** A durable retirement fence is not a historical/resumable outcome. */
	isRetiredRun?(runId: string): boolean;
	/** Raw reference inventory for cleanup; unlike public history, this must preserve opaque/retired leftovers. */
	readReferenceSnapshot?(): { registry: readonly PersistedRegistryEntry[]; history: readonly PersistedRegistryEntry[] };
	/** Requires separate positive disposal/handoff/reference authority, never only owner or writer stamp. */
	retirePrivateReferences?(
		writerId: string,
		identities: readonly ManagedRegistryRowIdentity[],
		expected: TerminalRunPruneExpectations,
		verify: (identity: ManagedRegistryRowIdentity) => boolean,
	): readonly string[];
	/** Prune exact, verified terminal rows by ID only; never accepts filesystem paths. */
	pruneVerifiedTerminalRuns?(
		sessionId: string,
		allowedRunIds: readonly string[],
		expected: TerminalRunPruneExpectations,
		verify: TerminalRunPruneVerifier,
	): TerminalRunPruneResult;
}

/** Process backend handle serialization and guarded stale-receipt disposal. */
export interface PersistedExecutionBackend {
	serializeHandle?(handle: AgentBackendHandle, sessionFile?: string): SerializableBackendHandle | undefined;
	disposePersisted?(serialized: SerializableBackendHandle): Promise<boolean>;
}

export type HandleProjector = (
	handle: AgentBackendHandle,
	sessionFile: string | undefined,
) => SerializableBackendHandle | undefined;

export function isIncompatibleRegistryEntry(entry: PersistedRegistryEntry): entry is IncompatibleRegistryEntry {
	return "kind" in entry && entry.kind === "incompatible";
}

/** True only for a well-formed proof bound to this exact handle-less run row. */
export function hasVerifiedCleanupProof(entry: AgentRegistryEntry): boolean {
	const proof = entry.cleanupProof;
	return (
		entry.handle === undefined &&
		(entry.status === "completed" ||
			entry.status === "stopped" ||
			entry.status === "aborted" ||
			entry.status === "error") &&
		proof?.kind === "verified-process-disposal" &&
		proof.runId === entry.id &&
		proof.membershipId === entry.membershipId &&
		Number.isFinite(proof.verifiedAt) &&
		proof.verifiedAt >= 0
	);
}

/** Project an in-memory run into its process-only durable representation. */
export function toRegistryEntry(
	record: AgentRun,
	cwd: string,
	configCwd: string,
	project?: HandleProjector,
): AgentRegistryEntry {
	const entry: AgentRegistryEntry = {
		id: record.id,
		type: record.type,
		description: record.description,
		status: record.status,
		backend: "process",
		cwd,
		configCwd,
		owner: { ...record.owner },
		delivery: record.delivery,
		startedAt: record.startedAt,
		toolUses: record.toolUses,
		turns: record.turns,
		usage: { ...record.usage },
		isBackground: record.isBackground === true,
	};
	if (record.teammateName !== undefined) entry.teammateName = record.teammateName;
	if (record.membershipId !== undefined) entry.membershipId = record.membershipId;
	if (record.teammateColor !== undefined) entry.teammateColor = record.teammateColor;
	if (record.handle !== undefined) {
		const serialized = project?.(record.handle, record.sessionFile);
		if (serialized !== undefined) entry.handle = serialized;
	}
	if (record.model !== undefined) entry.model = record.model;
	if (record.modelFallback !== undefined) entry.modelFallback = record.modelFallback;
	if (record.sessionFile !== undefined) entry.sessionFile = record.sessionFile;
	if (record.resultFile !== undefined) entry.resultFile = record.resultFile;
	if (record.result !== undefined) entry.result = record.result;
	if (record.resultTruncated !== undefined) entry.resultTruncated = record.resultTruncated;
	if (record.resultOriginalLength !== undefined) entry.resultOriginalLength = record.resultOriginalLength;
	if (record.error !== undefined) entry.error = record.error;
	if (record.recoveryError !== undefined) entry.recoveryError = record.recoveryError;
	if (record.completedAt !== undefined) entry.completedAt = record.completedAt;
	if (record.parentSession !== undefined) entry.parentSession = { ...record.parentSession };
	if (record.resultConsumed !== undefined) entry.resultConsumed = record.resultConsumed;
	if (record.worktreeReleased !== undefined) entry.worktreeReleased = record.worktreeReleased;
	if (record.worktreeResult !== undefined) {
		entry.worktreeResult = { ...record.worktreeResult, commits: [...record.worktreeResult.commits] };
	}
	if (record.worktree !== undefined) {
		entry.worktree = {
			baseRepo: record.worktree.baseRepo,
			path: record.worktree.path,
			...(record.worktree.checkoutRoot !== undefined ? { checkoutRoot: record.worktree.checkoutRoot } : {}),
			...(record.worktree.baseSha !== undefined ? { baseSha: record.worktree.baseSha } : {}),
			...(record.worktree.branch !== undefined ? { branch: record.worktree.branch } : {}),
		};
	}
	if (record.budgetTimeout !== undefined) entry.budgetTimeout = record.budgetTimeout;
	if (record.budgetIdleTimeout !== undefined) entry.budgetIdleTimeout = record.budgetIdleTimeout;
	if (record.budgetStartedAt !== undefined) entry.budgetStartedAt = record.budgetStartedAt;
	if (record.budgetLastOutputAt !== undefined) entry.budgetLastOutputAt = record.budgetLastOutputAt;
	if (record.budgetExhausted !== undefined) entry.budgetExhausted = record.budgetExhausted;
	if (record.budgetSeconds !== undefined) entry.budgetSeconds = record.budgetSeconds;
	return entry;
}

/** History row for a settled process-backed run. */
export function toHistoryEntry(
	record: AgentRun,
	cwd: string,
	configCwd: string,
	completedAt: number,
): CompletedRunHistoryEntry {
	return {
		...toRegistryEntry(record, cwd, configCwd),
		completedAt,
	};
}

/** True for the bounded, exact native writer marker accepted by the registry format. */
export function isValidNativeWriterId(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		value.length <= 256 &&
		value.trim() === value &&
		!/\p{Cc}/u.test(value)
	);
}

/** Convert a parsed row to a process entry or a raw, non-adoptable record. */
export function coerceRegistryEntry(raw: unknown): PersistedRegistryEntry {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
		return { kind: "incompatible", raw, reason: "registry row is not an object" };
	}
	const candidate = raw as Record<string, unknown>;
	// Current rows are unversioned. Never adopt an explicitly different schema.
	if (Object.hasOwn(candidate, "schemaVersion") || Object.hasOwn(candidate, "version"))
		return { kind: "incompatible", raw, reason: "registry row has an unsupported explicit version" };
	if (Object.hasOwn(candidate, "nativeWriterId") && !isValidNativeWriterId(candidate.nativeWriterId))
		return { kind: "incompatible", raw, reason: "registry row has an invalid native writer marker" };
	if (
		candidate.backend !== "process" ||
		typeof candidate.id !== "string" ||
		candidate.id.length === 0 ||
		typeof candidate.type !== "string" ||
		typeof candidate.description !== "string" ||
		typeof candidate.cwd !== "string" ||
		typeof candidate.configCwd !== "string" ||
		typeof candidate.owner !== "object" ||
		candidate.owner === null ||
		typeof candidate.startedAt !== "number" ||
		typeof candidate.delivery !== "string"
	) {
		return {
			kind: "incompatible",
			raw,
			reason: "registry row is not a valid process-backed entry",
		};
	}
	const statuses: readonly string[] = ["queued", "starting", "running", "completed", "aborted", "stopped", "error"];
	if (!statuses.includes(candidate.status as string)) {
		return { kind: "incompatible", raw, reason: "registry row has an unknown run status" };
	}
	if (candidate.handle !== undefined && !isSerializableBackendHandle(candidate.handle)) {
		return { kind: "incompatible", raw, reason: "registry row has no valid process control identity" };
	}
	const entry = candidate as unknown as AgentRegistryEntry;
	if (candidate.cleanupProof !== undefined && !hasVerifiedCleanupProof(entry))
		return { kind: "incompatible", raw, reason: "registry row has an invalid verified-cleanup proof" };
	return entry;
}

export function isSerializableBackendHandle(raw: unknown): raw is SerializableBackendHandle {
	if (typeof raw !== "object" || raw === null) return false;
	const handle = raw as Record<string, unknown>;
	const launcher =
		typeof handle.launcher === "object" && handle.launcher !== null
			? (handle.launcher as Record<string, unknown>)
			: undefined;
	const viewer =
		typeof handle.viewer === "object" && handle.viewer !== null
			? (handle.viewer as Record<string, unknown>)
			: undefined;
	const validLauncher = launcher !== undefined && ["herdr", "tmux", "headless"].includes(launcher.kind as string);
	const validViewer =
		handle.viewer === undefined ||
		(viewer !== undefined &&
			["herdr", "tmux"].includes(viewer.kind as string) &&
			viewer.childId === `${handle.childId}-viewer`);
	return (
		handle.kind === "process" &&
		typeof handle.childId === "string" &&
		handle.childId.length > 0 &&
		typeof handle.socketPath === "string" &&
		typeof handle.token === "string" &&
		handle.token.length > 0 &&
		typeof handle.runDir === "string" &&
		validLauncher &&
		launcher?.childId === handle.childId &&
		validViewer
	);
}
