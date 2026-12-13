import type { AgentOwner } from "./delivery.js";
import type { CleanupRunIndexClosure } from "./project-cleanup.js";
import type { WorkflowArtifactManifestV1 } from "./workflow-artifact.js";
/** Allowlisted identity for provisioning one private process child resource. */
export interface ProcessResourceLifecycleContext {
	readonly childId: string;
	readonly runId: string;
	readonly runDir: string;
	readonly sessionDir: string;
	readonly membershipId?: string;
}

/** Backend-origin facts; never native completion, handoff or collection authority. */
export type ProcessResourceObservation =
	| { readonly kind: "run-index"; readonly runId: string; readonly source: "retained-assign" | "mailbox" }
	| {
			readonly kind: "run-index-closed";
			readonly closure: CleanupRunIndexClosure;
			readonly producerProof?: "child-quiesced-v1" | "never-launched-v1";
	  }
	| {
			readonly kind: "process-exited";
			readonly proof: "launcher-terminate" | "force-kill" | "cleanup-exited";
			readonly verifiedAt: number;
	  }
	| { readonly kind: "never-launched"; readonly proof: "launcher-not-invoked"; readonly observedAt: number };

/** Optional host port for registering a child resource before allocation and activating it before launch. */
export interface ProcessResourceLifecycle {
	/** Throw to refuse provisioning. */
	prepare(context: ProcessResourceLifecycleContext): Promise<void>;
	/** Throw to refuse activation. */
	activate(context: ProcessResourceLifecycleContext): Promise<void>;
	/** Persist an allowlisted fact; rejection must remain pending, never become cleanup proof. */
	observe?(context: ProcessResourceLifecycleContext, event: ProcessResourceObservation): Promise<void>;
}

/** Captured exclusive writer lifetime; it grants no filesystem collection authority. */
export interface NativeSessionLease {
	readonly resourceLifecycle?: ProcessResourceLifecycle;
	readonly retirement?: RuntimeRetirementPort;
	assertWritable(): void;
	/** Unknown prior runtime ownership keeps admission closed. */
	reconcile(): Promise<void>;
	/** Called only after the manager has verified teardown and joined its writers. */
	close(): Promise<void>;
}

export interface NativeSessionController {
	acquire(sessionId: string): Promise<NativeSessionLease>;
	assertWritable(writerId?: string): void;
}

/** Positive handoff evidence for an already-disposed run, not permission to delete paths. */
export interface RuntimeRunRetirement {
	readonly runId: string;
	readonly owner: AgentOwner;
	readonly membershipId?: string;
	readonly output?: WorkflowArtifactManifestV1;
	readonly worktreeProtected: boolean;
}
export interface RuntimeRetirementPort {
	retire(
		requests: readonly RuntimeRunRetirement[],
		taskScopeKnown: boolean,
		commit: (runIds: readonly string[]) => void,
	): Promise<{
		retired: readonly string[];
		protected: readonly { runId: string; reason: string }[];
	}>;
}
