import type { CausalTraceEventInput } from "./causal-trace.js";
import type { ProcessResourceLifecycle } from "./runtime-resource.js";
// Execution backend abstraction for independently hosted child processes.
//
// Every specialist runs in a separate OS process and is controlled through
// the process backend; terminal launchers only create, attach, or terminate.

import type { IsolationPolicy, PromptMode, ThinkingLevel } from "./agent-definition.js";
import type { UsageSummary } from "./agent-run.js";
import type { ChildControlCommand, ChildSessionUsage, ChildState } from "./child-protocol.js";
import type { TranscriptSnapshot } from "./transcript.js";
import type { WorktreeInfo } from "./worktree.js";

export interface TeamBootstrapContext {
	teamDir: string;
	teamKey: string;
	teammateName: string;
	membershipId?: string;
	teammateColor?: string;
}

/** Input for launching a specialist agent in a child process. */
export interface AgentLaunchInput {
	runId: string;
	type: string;
	description: string;
	prompt: string;
	systemPrompt: string;
	promptMode: PromptMode;
	instructions?: string;
	model?: string;
	modelFallback?: string;
	/**
	 * Strict re-check of the admitted model before child resources are created;
	 * set only when the invocation model was selected without fallback.
	 */
	strict?: boolean;
	thinking?: ThinkingLevel;
	/** Built-in tool allowlist; undefined = default toolset. */
	tools?: readonly string[];
	/** Turn limit; 0/undefined = unlimited. */
	maxTurns?: number;
	/** Grace turns allowed after the soft-limit steer; default 0. From settings.graceTurns. */
	graceTurns?: number;
	cwd: string;
	configCwd: string;
	background: boolean;
	/** Requested isolation policy, with an optional prepared checkout. */
	isolation?: IsolationPolicy;
	worktree?: WorktreeInfo;
	/** Authenticated team bootstrap context for named teammates only. */
	team?: TeamBootstrapContext;
}

/** Opaque process-backend handle. */
export interface AgentBackendHandle {
	kind: "process";
	handle: string;
}

/** Failed launch with allocated resources whose cleanup could not be verified.
 * The handle remains owned and serializable; callers must retain admission until verified cleanup.
 */
export class AgentLaunchCleanupPendingError extends AggregateError {
	constructor(
		errors: unknown[],
		message: string,
		readonly handle: AgentBackendHandle,
	) {
		super(errors, message);
		this.name = "AgentLaunchCleanupPendingError";
	}
}

/** Native execution observation or verified child loss; launcher liveness never means completion. */
export interface BackendStatus {
	state: "starting" | "running" | "completed" | "failed" | "stopped" | "timeout" | "disconnected";
	model?: string;
	modelFallback?: string;
	detail?: string;
	result?: string;
	/** Absolute path of the child's full-result artifact, when one was written. */
	resultFile?: string;
	resultTruncated?: boolean;
	resultOriginalLength?: number;
	error?: string;
	/** Verified child loss without a recovered RPC outcome; must not replace a persisted terminal outcome. */
	outcomeUnavailable?: true;
	/** Verified worker exit without claiming that every owned presentation/resource was disposed. */
	processExited?: true;
	/** Verified owned-child resource disposal, including presentation; permits receipt retirement. */
	childExited?: true;
	/** Persisted session path, once available for future cold resume. */
	sessionFile?: string;
	usage?: UsageSummary;
	turns?: number;
	toolUses?: number;
}

/** Input for cold-resuming a persisted session as a new child run. */
export interface AgentResumeInput {
	runId: string;
	sessionFile: string;
	prompt: string;
	cwd: string;
	background: boolean;
	model?: string;
	modelFallback?: string;
	/** Current owning team's context; never recovered from a previous team's bootstrap. */
	team?: TeamBootstrapContext;
}

/** Model/auth admission must finish before allocating a run or child resource. */
export interface ModelAdmissionInput {
	model?: string;
	/** Caller model ignored by a definition pin can still serve as a fallback. */
	fallbackModel?: string;
	/** Cold resume prefers its saved bootstrap model when no model is supplied. */
	sessionFile?: string;
	/**
	 * An explicitly requested `model` must resolve unambiguously or admission
	 * fails instead of degrading to another model. Auth-based fallback is
	 * unaffected: a resolvable model without usable auth still falls back.
	 * Default false (fall back, and report the reason).
	 */
	strict?: boolean;
}

export interface ModelAdmission {
	model: string;
	/** Human-readable reason and requested model when admission selected a fallback. */
	fallback?: string;
}

/** Admission gate immediately before a worker prompt is sent to its native child. */
export interface WorkerPromptPolicyInput {
	readonly childId: string;
	readonly runId: string;
	readonly usage?: Readonly<ChildSessionUsage>;
}

export interface WorkerPromptPolicy extends WorkerPromptPolicyObserver {
	/** Usage caps disable unobservable SDK background warming without changing user settings. */
	readonly disableCacheWarming?: boolean;
	admit(input: WorkerPromptPolicyInput): Promise<void>;
}

/** Optional native accounting hooks; inputs contain only identity and copied usage metadata. */
export interface WorkerPromptPolicyObserver {
	observe?(input: WorkerPromptPolicyInput): Promise<void>;
	producerClosed?(input: WorkerPromptPolicyInput & { readonly finalUsageVerified: boolean }): Promise<void>;
}

export interface AgentExecutionBackend {
	setCausalTrace?(emit: ((input: CausalTraceEventInput) => void) | undefined): void;
	/** Bind future native allocations to the captured project controller; existing children retain their callback. */
	setResourceLifecycle?(lifecycle?: ProcessResourceLifecycle): void;
	/** Select the admission policy captured by future child allocations. */
	setWorkerPromptPolicy?(policy?: WorkerPromptPolicy): void;
	kind: "process";
	available(): Promise<boolean>;
	prepareModel(input: ModelAdmissionInput): Promise<ModelAdmission>;
	/** On unverified allocation cleanup, throws AgentLaunchCleanupPendingError with a recoverable owned handle. */
	launch(input: AgentLaunchInput): Promise<AgentBackendHandle>;
	status(handle: AgentBackendHandle): Promise<BackendStatus>;
	steer(handle: AgentBackendHandle, message: string): Promise<boolean>;
	stop(handle: AgentBackendHandle): Promise<boolean>;
	resume(input: AgentResumeInput): Promise<AgentBackendHandle>;
	readTranscript(handle: AgentBackendHandle): Promise<TranscriptSnapshot>;
	subscribe(handle: AgentBackendHandle, listener: (status: BackendStatus) => void): () => void;
	readFocusState?(handle: AgentBackendHandle): Promise<ChildState | undefined>;
	controlFocus?(handle: AgentBackendHandle, command: ChildControlCommand): Promise<ChildState>;
	subscribeFocus?(handle: AgentBackendHandle, listener: (state: ChildState) => void): () => void;
	subscribeAssignments?(handle: AgentBackendHandle, listener: (assignment: { runId: string }) => void): () => void;
	admitAssignment?(handle: AgentBackendHandle): Promise<void>;
	assign?(
		handle: AgentBackendHandle,
		input: { runId: string; prompt: string; maxTurns?: number; graceTurns?: number },
	): Promise<AgentBackendHandle>;
	attach?(handle: AgentBackendHandle): Promise<boolean>;
	/** True only when a separate owned presentation viewer currently exists. */
	hasViewer?(handle: AgentBackendHandle): boolean;
	/** Notify when this run's optional viewer opens or closes. */
	subscribePresentation?(handle: AgentBackendHandle, listener: (available: boolean) => void): () => void;
	/** Suppress viewer recreation while the owning session is tearing down. */
	setPresentationActive?(active: boolean): void;
	dispose(handle: AgentBackendHandle): Promise<void>;
	/** Retire only disposed history after required output handoff; never deletes files or unresolved receipts. */
	forgetRuns?(runIds: readonly string[]): number;
	detach(handle: AgentBackendHandle): void;
	/**
	 * Hard time-budget/session-teardown enforcement: verified termination of an
	 * OWNED child that ignored the cooperative abort. Ordinary user stop
	 * semantics never call this. Pending launch cleanup may return verified
	 * child loss with outcomeUnavailable, never a recovered native outcome.
	 * Implementation must verify the
	 * cached/authenticated child identity and launcher ownership without RPC
	 * (a frozen child cannot answer), terminate the owned process group,
	 * escalate to a forced kill when the group survives the graceful signal,
	 * and resolve with the final authoritative status (partial session/usage
	 * preserved) only after the exit is verified. Identity refusal, unsupported
	 * transport, or unverifiable termination must THROW — a visible failure
	 * with a retained receipt — never a fabricated outcome.
	 */
	enforceTerminate?(handle: AgentBackendHandle, graceMs: number): Promise<BackendStatus>;
}
