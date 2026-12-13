import type { NativeSessionController, NativeSessionLease } from "../domain/runtime-resource.js";
import type { WorkflowArtifactHandoffPort } from "../domain/workflow-artifact.js";
import type { SessionCausalTrace } from "./session-causal-trace.js";
import type { SessionResourceBudget } from "./session-resource-budget.js";
// Application composition root for the pi-teams runtime (ARCHITECTURE.md §4).
//
// Host-injectable by contract: concrete adapters (agent-file loader, backend
// instances, session id source and durable registry store) are passed in by pi/index.ts.
// This module never imports from pi/ (ARCH-004).

import type { AgentExecutionBackend } from "../domain/backend.js";
import type { SubagentsSettings } from "../domain/config.js";
import { isConversationOwner } from "../domain/delivery.js";
import type { AgentLifecycleEvent } from "../domain/integration-protocol.js";
import type { AgentManagerOptions } from "./agent-manager.js";
import { AgentManager } from "./agent-manager.js";
import { AgentRegistry, type RawAgentLoader } from "./agent-registry.js";
import { type DeliveryHost, DeliveryService, type DeliveryServiceOptions } from "./delivery-service.js";
import { MailboxService } from "./mailbox-service.js";
import { archiveRegistryRuns, partitionOwnedEntries } from "./registry-archive.js";
import {
	type AgentRegistryEntry,
	hasVerifiedCleanupProof,
	isIncompatibleRegistryEntry,
	type SubagentRunStore,
} from "./run-registry.js";
import { TeamService, type TeamStore } from "./team-service.js";
import type { WorktreeService } from "./worktree-service.js";

export interface PiSubagentsAppOptions {
	/** Agent source directories, ascending precedence (pi/ resolves them). */
	sources: string[];
	/** Filesystem loader adapter (pi/agent-files.ts). */
	loader: RawAgentLoader;
	/** Sanitized operational settings as read by the host. */
	settings: SubagentsSettings;
	/** Registered execution backends (concrete instances built in pi/). */
	backends: readonly AgentExecutionBackend[];
	cwd: string;
	configCwd: string;
	/** Session id provider for default conversation ownership. */
	getSessionId?: () => string;
	/** Native hosts acquire exclusive project ownership before any recovery or writes. */
	sessionController?: NativeSessionController;
	createCausalTrace?: (sessionId: string, assertWritable: (() => void) | undefined) => SessionCausalTrace | undefined;
	createResourceBudget?: (
		sessionId: string,
		assertWritable: (() => void) | undefined,
		onStop: (ids: readonly string[]) => void,
	) => SessionResourceBudget;
	createWorkflowArtifacts?: (assertWritable?: () => void) => WorkflowArtifactHandoffPort;
	/** Durable registry/history store; when omitted run persistence is in-memory only. */
	runStore?: SubagentRunStore;
	/** Extra manager knobs for deterministic tests. */
	managerOverrides?: Partial<Pick<AgentManagerOptions, "idFactory" | "now">>;
	/**
	 * Conversation-delivery host adapter (pi/delivery-host.ts). When omitted,
	 * no conversation notifications are sent — lifecycle events still flow to
	 * subscribers (pi.events) so extension consumers keep working.
	 */
	deliveryHost?: DeliveryHost;
	/** Conversation completion hold/join timing; useful for deterministic host tests. */
	deliveryOptions?: DeliveryServiceOptions;
	/** Managed worktree service. Checkouts remain until explicit release. */
	worktreeService?: WorktreeService;
	/**
	 * Team roster store factory (pi/teams-host.ts); receives the live session
	 * id at each session_start (one team per session, ADR 0007 §2). When
	 * omitted no roster is kept.
	 */
	createTeamStore?: (sessionId: string, assertWritable?: () => void) => TeamStore;
}

export interface PiSubagentsApp {
	sessionStart(sessionId?: string): Promise<void>;
	sessionShutdown(): Promise<void>;
	/** Captures this session's authority for filesystem-backed consumers. */
	sessionWriteGuard(): (() => void) | undefined;
	/**
	 * Replace operational settings and propagate them to every consumer
	 * (registry, manager, worktree service). Called by the host at each
	 * session_start after re-reading global/project settings files so edits
	 * apply without a process restart. The manager applies them immediately;
	 * the registry applies them to subsequent loads/resolutions.
	 */
	updateSettings(settings: SubagentsSettings): void;
	readonly registry: AgentRegistry;
	readonly manager: AgentManager;
	/** Owner-aware conversation delivery; present only with a deliveryHost. */
	readonly delivery?: DeliveryService;
	/** Session's team service (roster); present only with a team store factory. */
	readonly teams: TeamService | undefined;
	/** Current session mailbox service, when a team is active. */
	readonly mailbox: MailboxService | undefined;
	readonly causalTrace: SessionCausalTrace | undefined;
	readonly resourceBudget: SessionResourceBudget | undefined;
	/**
	 * Subscribe to owner-aware lifecycle events (AgentLifecycleEvent payloads).
	 * The pi host forwards these onto pi.events channels `subagents:<name>`;
	 * the RPC layer reuses the same stream.
	 */
	subscribe(listener: (event: AgentLifecycleEvent) => void): () => void;
}

export function createPiSubagentsApp(options: PiSubagentsAppOptions): PiSubagentsApp {
	const registry = new AgentRegistry({
		sources: options.sources,
		loader: options.loader,
		settings: options.settings,
	});
	let controllerLease: NativeSessionLease | undefined;
	let resourceBudget: SessionResourceBudget | undefined;
	let causalTrace: SessionCausalTrace | undefined;
	let pendingControllerAcquire: Promise<void> | undefined;
	let sessionReady = false;
	let managerSessionOwned = false;
	const managerOptions: AgentManagerOptions = {
		registry,
		settings: options.settings,
		backends: options.backends,
		cwd: options.cwd,
		configCwd: options.configCwd,
	};
	if (options.worktreeService !== undefined) managerOptions.worktreeService = options.worktreeService;
	if (options.getSessionId !== undefined) managerOptions.getSessionId = options.getSessionId;
	if (options.runStore !== undefined) managerOptions.registryStore = options.runStore;
	Object.assign(managerOptions, options.managerOverrides ?? {});
	if (options.sessionController)
		managerOptions.assertAdmission = () => {
			if (!sessionReady || !controllerLease) throw new Error("Native session startup/reconciliation is incomplete.");
			controllerLease.assertWritable();
		};
	const manager = new AgentManager(managerOptions);

	// One team per session (ADR 0007 §2): the roster records every admitted
	// assignment under a teammate name. Rebuilt at each session_start from the
	// live session id; when no store factory is provided no roster is kept.
	let teams: TeamService | undefined;
	let mailbox: MailboxService | undefined;
	let sessionStartGeneration = 0;
	let registryLoad: Promise<unknown> = Promise.resolve();
	manager.subscribe((event) => {
		if (event.event !== "started" || event.teammateName === undefined) return;
		teams?.recordAssignment({
			name: event.teammateName,
			type: event.type,
			runId: event.agentId,
			...(event.teammateColor !== undefined ? { color: event.teammateColor } : {}),
		});
	});

	// Owner-aware completion delivery. Subscribes to the same
	// lifecycle event stream the pi host forwards onto pi.events.
	const delivery = options.deliveryHost
		? new DeliveryService(manager, options.deliveryHost, options.deliveryOptions)
		: undefined;

	return {
		registry,
		manager,
		...(delivery !== undefined ? { delivery } : {}),
		sessionWriteGuard() {
			const lease = controllerLease;
			if (!options.sessionController) return undefined;
			if (!lease) throw new Error("No native session controller is held.");
			return () => lease.assertWritable();
		},
		get causalTrace() {
			return causalTrace;
		},
		get resourceBudget() {
			return resourceBudget;
		},
		get teams() {
			return teams;
		},
		get mailbox() {
			return mailbox;
		},

		updateSettings(settings) {
			options.settings = settings;
			registry.updateSettings(settings);
			manager.updateSettings(settings);
			options.worktreeService?.updateSettings(settings);
		},

		async sessionStart(suppliedSessionId?: string) {
			const generation = ++sessionStartGeneration;
			const sessionId = suppliedSessionId ?? options.getSessionId?.() ?? "unknown-session";
			const isCurrentStart = () => generation === sessionStartGeneration;
			sessionReady = false;
			let lease: NativeSessionLease | undefined;
			if (options.sessionController) {
				await pendingControllerAcquire?.catch(() => undefined);
				if (!isCurrentStart()) return;
				if (controllerLease) throw new Error("Previous native session controller still requires teardown.");
				const controller = options.sessionController;
				const acquiring = (async () => {
					const acquired = await controller.acquire(sessionId);
					// Retain the exact capability even if closing a superseded claim fails.
					controllerLease = acquired;
					managerSessionOwned = false;
					if (!isCurrentStart()) {
						await acquired.close();
						if (controllerLease === acquired) controllerLease = undefined;
					}
				})();
				pendingControllerAcquire = acquiring;
				try {
					await acquiring;
				} finally {
					if (pendingControllerAcquire === acquiring) pendingControllerAcquire = undefined;
				}
				if (!isCurrentStart()) return;
				lease = controllerLease;
			}

			await (async () => {
				if (lease) await lease.reconcile();
				if (!isCurrentStart()) return;
				if (lease?.resourceLifecycle)
					for (const backend of options.backends) backend.setResourceLifecycle?.(lease.resourceLifecycle);
				manager.setRuntimeRetirement(lease?.retirement);
				if (options.createWorkflowArtifacts)
					manager.setWorkflowArtifacts(
						options.createWorkflowArtifacts(lease ? () => lease.assertWritable() : undefined),
					);
				// Load/reload agent definitions; active runs keep their snapshots.
				const managerSessionGeneration = manager.beginSession(sessionId);
				managerSessionOwned = true;
				if (causalTrace) throw new Error("Previous causal trace still requires session teardown.");
				causalTrace = options.createCausalTrace?.(sessionId, lease ? () => lease.assertWritable() : undefined);
				manager.setCausalTrace(causalTrace);
				const sessionTrace = causalTrace;
				for (const backend of options.backends)
					backend.setCausalTrace?.(sessionTrace ? (input) => sessionTrace.metadata(input) : undefined);
				let budget: SessionResourceBudget | undefined;
				budget = options.createResourceBudget?.(sessionId, lease ? () => lease.assertWritable() : undefined, (ids) => {
					if (budget) manager.requestResourceBudgetStops(ids, budget);
				});
				resourceBudget = budget;
				manager.setResourceBudget(budget?.enabled ? budget : undefined);
				for (const backend of options.backends)
					backend.setWorkerPromptPolicy?.(budget?.enabled ? budget.workerPromptPolicy : undefined);
				await budget?.observeLead();
				if (!isCurrentStart()) return;
				// Serialize startup loads: an older loader must not overwrite a newer
				// definition map after its caller's generation guard has returned.
				const loading = registryLoad.then(() => (isCurrentStart() ? registry.load() : undefined));
				registryLoad = loading.catch(() => undefined);
				await loading;
				if (!isCurrentStart()) return;
				manager.updateSettings(options.settings);
				let sessionTeams: TeamService | undefined;
				let sessionMailbox: MailboxService | undefined;
				if (options.createTeamStore !== undefined) {
					sessionTeams = new TeamService({
						sessionId,
						...(causalTrace ? { causalTrace } : {}),
						store: options.createTeamStore(sessionId, lease ? () => lease.assertWritable() : undefined),
						discardPending: (name, reason) => sessionMailbox?.discardPending(name, reason),
					});
					const roster = sessionTeams.sessionStart();
					sessionMailbox = new MailboxService({
						teamDir: sessionTeams.teamDir,
						teamKey: roster.teamKey,
						self: "lead",
						...(causalTrace ? { causalTrace } : {}),
						...(lease ? { assertWritable: () => lease.assertWritable() } : {}),
					});
				}
				if (!isCurrentStart()) return;
				teams = sessionTeams;
				mailbox = sessionMailbox;
				manager.setTeamService(sessionTeams);

				const store = options.runStore;
				if (!store) return;

				const entries = store.readRegistry();
				const nativeMode = store.writeOwnedRegistry !== undefined;
				// Logical owner and parent routing cannot identify a native emitter.
				// Extension-owned and markerless native receipts stay unadopted.
				const { owned, incompatible, foreign } = partitionOwnedEntries(entries, (entry) => {
					const owner = entry.owner;
					return (
						isConversationOwner(owner) &&
						(nativeMode
							? entry.nativeWriterId === sessionId
							: entry.nativeWriterId === undefined && owner.sessionId === sessionId)
					);
				});
				const idCounts = new Map<string, number>();
				if (nativeMode)
					for (const entry of entries) {
						const raw = isIncompatibleRegistryEntry(entry) ? entry.raw : entry;
						if (typeof raw === "object" && raw !== null && "id" in raw && typeof raw.id === "string")
							idCounts.set(raw.id, (idCounts.get(raw.id) ?? 0) + 1);
					}
				const ambiguousIds = new Set([...idCounts].filter(([, count]) => count > 1).map(([id]) => id));
				manager.setForeignRegistryEntries(foreign, managerSessionGeneration);
				const members = sessionTeams?.current?.members ?? [];
				// An exact ID belongs to that identity even if the optional/name field is
				// missing or contradictory. Keep contradictory rows intact and unresolved.
				const conflictingReceipts = owned
					.filter(
						(entry) =>
							ambiguousIds.has(entry.id) ||
							(entry.membershipId !== undefined &&
								members.some(
									(member) => member.membershipId === entry.membershipId && entry.teammateName !== member.name,
								)),
					)
					.map((entry) => ({
						...entry,
						recoveryError:
							entry.recoveryError ??
							(ambiguousIds.has(entry.id)
								? "Registry receipt run ID is ambiguous; ownership remains unresolved."
								: "Registry receipt membership ID/name conflict; ownership remains unresolved."),
					}));
				const conflictIds = new Set(conflictingReceipts.map((entry) => entry.id));
				const recoverable = owned.filter((entry) => !conflictIds.has(entry.id));
				const verified = new Map(recoverable.filter(hasVerifiedCleanupProof).map((entry) => [entry.id, entry]));
				const isVerified = (entry: Pick<AgentRegistryEntry, "id" | "owner" | "nativeWriterId">) => {
					const grant = verified.get(entry.id);
					return (
						grant !== undefined &&
						entry.nativeWriterId === sessionId &&
						isConversationOwner(entry.owner) &&
						isConversationOwner(grant.owner) &&
						entry.owner.sessionId === grant.owner.sessionId
					);
				};
				const archiveResult = await archiveRegistryRuns([...incompatible, ...recoverable], {
					dispose: async (entry) => {
						if (!isCurrentStart()) return false;
						const grant = { ...entry, owner: { ...entry.owner } };
						const disposed = await manager.attemptStaleDisposal(entry);
						if (disposed) verified.set(grant.id, grant);
						return disposed;
					},
					recordCompleted: (entry) => {
						if (isCurrentStart() && (!nativeMode || isVerified(entry))) store.recordCompleted(entry);
					},
					persist: (kept) => {
						if (!isCurrentStart()) return;
						const preserved = [...kept, ...conflictingReceipts];
						if (store.writeOwnedRegistry)
							store.writeOwnedRegistry(
								sessionId,
								preserved.filter((entry) => !isIncompatibleRegistryEntry(entry) && isVerified(entry)),
								[...verified.values()].map((entry) => ({ id: entry.id, owner: { ...entry.owner } })),
							);
						else {
							// Legacy custom stores keep their former single-owner snapshot behavior;
							// this fallback does not provide atomic multiwriter guarantees.
							store.writeRegistry([...preserved, ...foreign]);
						}
						manager.setPreservedRegistryEntries(preserved, managerSessionGeneration);
					},
					rememberAgents: options.settings.rememberAgents,
					warn: (message) => console.warn(`[pi-teams] ${message}`),
					now: () => Date.now(),
				});
				if (!isCurrentStart()) return;
				if (sessionTeams) {
					const teamService = sessionTeams;
					const unresolved = [...archiveResult.unresolved, ...conflictingReceipts];
					const hasOpaqueUnresolved = unresolved.some(isIncompatibleRegistryEntry);
					const requireFence = (
						member: (typeof members)[number],
						fence: NonNullable<(typeof members)[number]["recoveryFence"]>,
						reason: string,
					) => {
						if (!member.membershipId) return;
						if (teamService.setRecoveryFence(member.name, member.membershipId, fence, reason)) return;
						const error = `Could not persist cleanup fence for @${member.name}; session startup and admissions are disabled.`;
						manager.blockAdmissions(error);
						throw new Error(error);
					};
					for (const entry of unresolved) {
						if (isIncompatibleRegistryEntry(entry)) {
							for (const member of members)
								requireFence(
									member,
									"registry-receipt-unresolved",
									"An incompatible persisted run receipt prevents verified teammate cleanup.",
								);
							continue;
						}
						const candidates = entry.membershipId
							? members.filter((member) => member.membershipId === entry.membershipId)
							: entry.teammateName
								? members.filter((member) => member.name === entry.teammateName)
								: [];
						for (const member of candidates)
							requireFence(
								member,
								"registry-receipt-unresolved",
								entry.recoveryError ??
									"A persisted run receipt remains unresolved or cannot be correlated to an incarnation.",
							);
					}
					if (!hasOpaqueUnresolved) {
						for (const member of members) {
							if (member.recoveryFence !== "legacy-retired-unverified" || !member.membershipId) continue;
							const matching = owned.filter(
								(entry) =>
									entry.membershipId === member.membershipId ||
									(entry.membershipId === undefined && entry.teammateName === member.name),
							);
							if (
								matching.length > 0 &&
								matching.every((entry) => archiveResult.verifiedDisposed.some((disposed) => disposed.id === entry.id))
							)
								teamService.archiveVerifiedLegacyMember(member.name, member.membershipId);
						}
					}
				}
			})();
			if (isCurrentStart()) sessionReady = true;
		},

		async sessionShutdown() {
			sessionStartGeneration += 1;
			sessionReady = false;
			// A pending claim owns teardown work even before it has returned a lease.
			await pendingControllerAcquire?.catch(() => undefined);
			const lease = controllerLease;
			if (options.sessionController && !lease) return;
			// Session-bound lifetime (ADR 0007): teardown every child. Delivery
			// stays subscribed for the app lifetime — /new, /resume and /fork
			// reuse this app and its host reads the latest context dynamically.
			try {
				resourceBudget?.freezeAdmissions();
				if (!options.sessionController || managerSessionOwned) {
					await manager.shutdownSession();
					managerSessionOwned = false;
				}
				await resourceBudget?.flushAndClose();
				if (causalTrace) {
					const trace = causalTrace;
					let timer: ReturnType<typeof setTimeout> | undefined;
					try {
						const timedOut = await Promise.race([
							trace.dispose().then(() => false),
							new Promise<boolean>((resolve) => {
								timer = setTimeout(() => resolve(true), 5_000);
							}),
						]);
						if (timedOut) trace.markDisposalTimeout();
					} finally {
						if (timer) clearTimeout(timer);
					}
					const status = trace.snapshot();
					if (
						status.pending ||
						status.disposalTimedOut ||
						status.flushFailures ||
						status.disposeFailures ||
						status.sourceLimitDrops ||
						Object.values(status.dropped).some((count) => count > 0)
					)
						console.warn(
							"[pi-teams] Causal trace is incomplete (bounded queue/storage, unavailable sink, or teardown deadline); retained files stay protected.",
						);
					causalTrace = undefined;
					manager.setCausalTrace(undefined);
				}
				if (lease) {
					await lease.close();
					if (controllerLease === lease) {
						controllerLease = undefined;
						for (const backend of options.backends) {
							backend.setResourceLifecycle?.(undefined);
							backend.setCausalTrace?.(undefined);
							backend.setWorkerPromptPolicy?.(undefined);
						}
					}
				}
			} finally {
				// Shutdown itself can settle children; never carry those queued
				// conversation messages into a replacement session.
				delivery?.clearPending();
			}
		},

		subscribe(listener) {
			return manager.subscribe(listener);
		},
	};
}
