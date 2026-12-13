import type { AgentManager } from "../app/agent-manager.js";
import { PROJECT_CLEANUP_SCAN_THROTTLE_MS } from "../app/project-cleanup-service.js";
import type { SubagentRunStore } from "../app/run-registry.js";
import type { TaskBoardPublicationPort, TaskBoardService } from "../app/task-board-service.js";
import type { CleanupReportV1, CleanupRequest } from "../domain/project-cleanup.js";
import type { CleanupOwnershipAdapter } from "./cleanup-ownership.js";
import { createNativeProjectCleanup } from "./native-project-cleanup.js";
import type { createProjectSessionController } from "./project-session-controller.js";
import type { WorkflowArtifactHost } from "./workflow-artifact-host.js";

// Automatic diagnostics are bounded per native process; destructive core sweeps
// retain their independent durable catalog throttle. This never enables apply.
const startupAudits = new Map<string, number>();
export interface NativeCleanupSession {
	readonly sessionId: string;
	readonly leaseId: string;
	collect(request: CleanupRequest): Promise<CleanupReportV1>;
	auditStartup(): Promise<CleanupReportV1 | undefined>;
	stopObserving(): void;
}

/** Compose only actual native sources; no model-provided capability flags. */
export function createNativeCleanupSession(options: {
	sessionId: string;
	controller: ReturnType<typeof createProjectSessionController>;
	ownership: CleanupOwnershipAdapter;
	manager: AgentManager;
	board: TaskBoardService;
	publication: TaskBoardPublicationPort;
	runStore: SubagentRunStore;
	workflow: WorkflowArtifactHost;
}): NativeCleanupSession {
	const { sessionId, controller, manager, board, publication, runStore, workflow } = options;
	const authority = controller.captureCleanupAuthority(sessionId);
	const traceAuthority = controller.captureTraceAuthority(sessionId);
	const assertInstalled = board.assertPublicationInstalled;
	const assertCoverage = (): void => {
		authority.assertCurrent();
		assertInstalled.call(board, publication);
	};
	assertCoverage();
	const snapshot = runStore.readReferenceSnapshot;
	const readSync = workflow.readSync;
	if (typeof snapshot !== "function" || typeof readSync !== "function")
		throw new Error("Native cleanup requires concrete raw-store and immutable-output readers.");
	const inventory = manager.capturePrivateCleanupInventory();
	const service = createNativeProjectCleanup({
		cleanupAuthority: authority,
		traceAuthority,
		ownership: options.ownership,
		readRunStoreSnapshot: { callback: snapshot, receiver: runStore },
		readRuntimeInventory: { callback: inventory, receiver: undefined },
		readWorkflowSync: { callback: readSync, receiver: workflow },
		assertNativePublisherCoverage: { callback: assertCoverage, receiver: undefined },
		// No settings, command, environment or caller data may enable native apply.
		applyCollection: false,
	});
	const collect = service.collect.bind(service);
	const prepare = service.prepareShutdownReady.bind(service);
	const seal = service.seal.bind(service);
	const final = service.finalSessionEnd.bind(service);
	controller.registerCleanupMaintenance(authority, { seal, finalSessionEnd: () => final() });
	const stopObserving = manager.registerTeammateShutdownObserver((observation) => {
		if (!observation.membershipId) return;
		const target = { leaseId: authority.leaseId, membershipId: observation.membershipId };
		// prepare registers its original in-flight work synchronously. If closing
		// seals before the follow-up audit, rejection simply retains the ready data.
		void prepare(target)
			.then(() => collect({ trigger: "teammate_shutdown", mode: "dry-run", target }))
			.catch(() => console.warn("[pi-teams] Targeted cleanup deferred; data remains protected."));
	});
	return Object.freeze({
		sessionId,
		leaseId: authority.leaseId,
		collect,
		stopObserving,
		auditStartup() {
			authority.assertCurrent();
			const rootId = authority.readCatalog().rootId;
			const now = performance.now();
			const previous = startupAudits.get(rootId);
			if (previous !== undefined && now - previous < PROJECT_CLEANUP_SCAN_THROTTLE_MS)
				return Promise.resolve(undefined);
			if (!startupAudits.has(rootId) && startupAudits.size >= 32) {
				const oldest = startupAudits.keys().next().value;
				if (oldest !== undefined) startupAudits.delete(oldest);
			}
			startupAudits.set(rootId, now);
			return collect({ trigger: "project_start", mode: "dry-run" });
		},
	});
}
