import { isAbsolute } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { createAgentFocusPort } from "../app/focus-service.js";
import { createPiSubagentsApp } from "../app/index.js";
import { SessionCausalTrace } from "../app/session-causal-trace.js";
import { SessionResourceBudget } from "../app/session-resource-budget.js";
import { TaskAutomationService } from "../app/task-automation-service.js";
import { TaskBoardService } from "../app/task-board-service.js";
import { TaskExecutionService } from "../app/task-execution-service.js";
import { WorktreeService } from "../app/worktree-service.js";
import { DEFAULT_SUBAGENTS_SETTINGS } from "../domain/config.js";
import { deriveTeamId } from "../domain/team.js";
import { loadAgentMarkdownFiles, resolveAgentSourceDirs } from "./agent-files.js";
import { installAgentMentionAutocomplete, installTeammateMentionRouting } from "./agent-mention-autocomplete.js";
import { shouldSkipExtensionInChildSession } from "./child-guard.js";
import { childSessionMetadata, nativeSessionUsageSourceId } from "./child-session-stats.js";
import { registerCleanupCommand } from "./cleanup-command.js";
import { createCleanupOwnership } from "./cleanup-ownership.js";
import { DISABLE_PI_TEAMS_FLAG, isDisabledByCli } from "./cli-flag.js";
import { registerAgentsCommand, registerBackendCommand } from "./commands.js";
import { loadSubagentsSettings } from "./config-host.js";
import { createPiDeliveryHost, installLeadMailbox } from "./delivery-host.js";
import { registerModelTools } from "./model-tools.js";
import { createNativeCleanupSession, type NativeCleanupSession } from "./native-cleanup-session.js";
import { createNativeSessionLifetime } from "./native-session-lifetime.js";
import { createNativeTaskPublication } from "./native-task-publication.js";
import { createNativeTraceProjectLock } from "./native-trace-lock.js";
import { PeerRuntimeCleanupPendingError, type PeerRuntimeHandle, startPeerRuntime } from "./peer-runtime.js";
import { registerPeerTools, reviewHeldMessages } from "./peer-tools.js";
import { ProcessAgentExecutionBackend, resolveLauncherHint, resolveSessionLauncherHint } from "./process-backend.js";
import { createProjectSessionController } from "./project-session-controller.js";
import { createSubagentRunStore, teamsArtifactDir } from "./registry-host.js";
import { createNativeResourceBudgetHost } from "./resource-budget-host.js";
import { type SubagentsRpcWiring, wireSubagentsRpc } from "./rpc.js";
import { registerSettingsCommand } from "./settings-command.js";
import { createTaskArtifactHost } from "./task-artifact-host.js";
import { registerTaskRecoveryCommand } from "./task-recovery-command.js";
import { summarizeRelevantTasks, TaskReminderCadence } from "./task-reminders.js";
import { createTasksTools } from "./tasks-tools.js";
import { eligibleTeammateNames, isTeammateMessageAvailable } from "./teammate-routing.js";
import { createPiTeamStore } from "./teams-host.js";
import { registerLeadSendMessageTool, registerSubagentTools } from "./tools.js";
import { createOwnedCausalTraceSink } from "./trace-owned-host.js";
import { createPiTranscriptSource } from "./transcript-host.js";
import { installSubagentsUi, type SubagentsUiHandle, type TasksUiPort } from "./ui-host.js";
import { createWorkflowArtifactHost } from "./workflow-artifact-host.js";
import { createGitRunner, worktreeTmpRoot } from "./worktree-host.js";

/** Parent extension. Children load only specialist tools and allowlisted presentation extensions. */
export default function (pi: ExtensionAPI): void {
	pi.registerFlag(DISABLE_PI_TEAMS_FLAG, {
		type: "boolean",
		default: false,
		description: "Disable pi-teams tools, commands, UI, and lifecycle hooks for this process",
	});
	if (shouldSkipExtensionInChildSession() || isDisabledByCli()) return;
	const configCwd = process.cwd();
	const agentDir = getAgentDir();
	let latestCtx: ExtensionContext | undefined;
	let peerRuntime: PeerRuntimeHandle | undefined;
	let currentTaskReminders = false;
	registerPeerTools(pi, () => peerRuntime);
	pi.registerCommand("peer-inbox", {
		description: "Review held independent-peer messages",
		handler: async (_args, ctx) => {
			if (!peerRuntime) {
				ctx.ui.notify("Peer capability is disabled or unavailable.", "error");
				return;
			}
			try {
				await reviewHeldMessages(ctx, peerRuntime.messaging);
			} catch (error) {
				ctx.ui.notify(`Peer inbox failed: ${error instanceof Error ? error.message : String(error)}`, "error");
			}
		},
	});
	const backend = new ProcessAgentExecutionBackend({
		launcherHint: resolveLauncherHint(),
		getParentExtensionPaths: () => [
			...new Set(
				pi
					.getCommands()
					.filter((command) => command.source === "extension" && isAbsolute(command.sourceInfo.path))
					.map((command) => command.sourceInfo.path),
			),
		],
		getParentModel: () => {
			const model = latestCtx?.model;
			return model ? `${model.provider}/${model.id}` : undefined;
		},
	});
	// Reference retirement requires full handoff; it does not authorize physical collection.
	const nativeOwnership = createCleanupOwnership();
	const sessionController = createProjectSessionController({
		configCwd,
		runStore: () => runStore,
		ownership: nativeOwnership,
	});
	const runStore = createSubagentRunStore(configCwd, {
		getHostId: () => sessionController.hostId,
		assertWritable: (writerId) => sessionController.assertWritable(writerId),
		assertReferencePublication: (input) => sessionController.assertReferencePublication(input),
	});
	let tracingSettings = { ...DEFAULT_SUBAGENTS_SETTINGS.tracing };
	let noteBudgetLeadResponse: ((message: unknown) => void) | undefined;
	let workflowHost: ReturnType<typeof createWorkflowArtifactHost> | undefined;
	const app = createPiSubagentsApp({
		sources: resolveAgentSourceDirs(configCwd, agentDir),
		loader: loadAgentMarkdownFiles,
		settings: { ...DEFAULT_SUBAGENTS_SETTINGS },
		backends: [backend],
		cwd: configCwd,
		configCwd,
		getSessionId: () => latestCtx?.sessionManager.getSessionId() ?? "unknown-session",
		sessionController,
		createCausalTrace: (sessionId, assertWritable) => {
			const settings = { ...tracingSettings };
			if (!settings.enabled) return undefined;
			const ctx = latestCtx;
			if (!ctx || !assertWritable) throw new Error("Native trace requires captured session authority.");
			const sourceId = nativeSessionUsageSourceId(sessionId, ctx.sessionManager.getSessionFile());
			if (!sourceId) throw new Error("Native trace requires a captured SDK source identity.");
			const guard = () => {
				assertWritable();
				if (
					ctx.sessionManager.getSessionId() !== sessionId ||
					nativeSessionUsageSourceId(sessionId, ctx.sessionManager.getSessionFile()) !== sourceId
				)
					throw new Error("Native trace session changed.");
			};
			const traceLock = createNativeTraceProjectLock({
				teamsRoot: teamsArtifactDir(configCwd),
				assertWritable: guard,
				ownership: nativeOwnership,
			});
			return new SessionCausalTrace({
				sessionId,
				maxBytesPerSession: settings.maxBytes,
				maxRecordsPerSession: settings.maxRecords,
				sink: createOwnedCausalTraceSink({
					teamsRoot: teamsArtifactDir(configCwd),
					sessionId,
					sourceId,
					assertWritable: guard,
					maxProjectBytes: settings.maxProjectBytes,
					retentionSeconds: settings.retentionSeconds,
					authority: sessionController.captureTraceAuthority(sessionId),
					ownership: nativeOwnership,
					lock: traceLock,
					applyCollection: false,
				}),
			});
		},
		createResourceBudget: (sessionId, assertWritable, onStop) => {
			const ctx = latestCtx;
			if (!ctx || !assertWritable) throw new Error("Native budget requires captured session authority.");
			const guard = () => {
				assertWritable();
				if (ctx.sessionManager.getSessionId() !== sessionId) throw new Error("Native budget session changed.");
			};
			let pending: { offset: number; timestamp: unknown; model: unknown; provider: unknown } | undefined;
			noteBudgetLeadResponse = (message) => {
				guard();
				if (!message || typeof message !== "object" || !("role" in message) || message.role !== "assistant") return;
				const record = message as unknown as Record<string, unknown>;
				pending = {
					offset: ctx.sessionManager.getEntries().length,
					timestamp: record.timestamp,
					model: record.model,
					provider: record.provider,
				};
			};
			const hostId = sessionController.hostId;
			return new SessionResourceBudget({
				limits: app.manager.currentSettings.limits,
				store: createNativeResourceBudgetHost({
					configCwd,
					sessionId,
					teamId: deriveTeamId(sessionId),
					assertWritable,
					getHostId: () => hostId,
				}),
				assertWritable,
				onStop,
				getLeadUsage: async () => {
					// message_end precedes SDK persistence; never gate workers against that old prefix.
					for (let attempt = 0; attempt < 50; attempt++) {
						guard();
						const entries = ctx.sessionManager.getEntries();
						const marker = pending;
						if (
							marker &&
							!entries
								.slice(marker.offset)
								.some(
									(entry) =>
										entry.type === "message" &&
										entry.message.role === "assistant" &&
										entry.message.timestamp === marker.timestamp &&
										entry.message.model === marker.model &&
										entry.message.provider === marker.provider,
								)
						) {
							await new Promise<void>((resolve) => setTimeout(resolve, 10));
							continue;
						}
						pending = undefined;
						return childSessionMetadata(entries, sessionId, ctx.sessionManager.getSessionFile())?.sessionUsage;
					}
					throw new Error("Native lead billing has not been persisted; budget admission is unavailable.");
				},
			});
		},
		createWorkflowArtifacts: (assertWritable) => {
			const host = createWorkflowArtifactHost({
				root: teamsArtifactDir(configCwd),
				...(assertWritable ? { assertWritable } : {}),
			});
			workflowHost = host;
			return host;
		},
		worktreeService: new WorktreeService({
			runGit: createGitRunner(),
			tmpRoot: worktreeTmpRoot(configCwd),
			settings: { ...DEFAULT_SUBAGENTS_SETTINGS },
		}),
		runStore,
		deliveryHost: createPiDeliveryHost(pi, () => latestCtx),
		// turn_end joins slow parallel Agent calls; a long safety fallback avoids
		// trapping completions if a turn is aborted before its boundary fires.
		deliveryOptions: { batchWindowMs: 60_000 },
		createTeamStore: (sessionId, assertWritable) =>
			createPiTeamStore(configCwd, sessionId, {
				...(assertWritable ? { assertWritable } : {}),
			}),
	});
	const transcripts = createPiTranscriptSource({ backends: [backend] });
	let uiHandle: SubagentsUiHandle | undefined;
	let board: TaskBoardService | undefined;
	let taskExecution: TaskExecutionService | undefined;
	let cleanupSession: NativeCleanupSession | undefined;
	let taskAutomation: TaskAutomationService | undefined;
	let reminderCadence = new TaskReminderCadence();
	let closeLeadMailbox: (() => void) | undefined;
	let stopMentionRouting: (() => void) | undefined;
	let rpc: SubagentsRpcWiring | undefined;
	let sessionLifecycleGeneration = 0;
	// Failed cleanup fences startup until an explicit later shutdown attempt succeeds.
	let pendingSessionTeardown: Promise<void> | undefined;
	const pendingPeerCleanups = new Map<Pick<PeerRuntimeHandle, "dispose">, Promise<void> | undefined>();
	const disposePeer = (peer: Pick<PeerRuntimeHandle, "dispose"> | undefined): Promise<void> => {
		if (!peer) return Promise.resolve();
		const pending = pendingPeerCleanups.get(peer);
		if (pending) return pending;
		const operation = (async () => {
			await peer.dispose();
		})();
		pendingPeerCleanups.set(peer, operation);
		void operation.then(
			() => {
				if (pendingPeerCleanups.get(peer) === operation) pendingPeerCleanups.delete(peer);
			},
			() => {
				if (pendingPeerCleanups.get(peer) === operation) pendingPeerCleanups.set(peer, undefined);
			},
		);
		return operation;
	};
	const retryPeerCleanups = async (): Promise<void> => {
		while (pendingPeerCleanups.size > 0)
			await Promise.all([...pendingPeerCleanups.keys()].map((peer) => disposePeer(peer)));
	};
	const detachSessionResources = () => {
		// Stop future observations/UI access; the original controller still owns
		// captured in-flight cleanup and its seal/final callbacks until lease end.
		cleanupSession?.stopObserving();
		cleanupSession = undefined;
		const resources = {
			peerRuntime,
			taskReminders: taskAutomation,
			taskExecution,
			board,
			ui: uiHandle,
			closeMailbox: closeLeadMailbox,
			stopMentionRouting,
			rpc,
		};
		peerRuntime = undefined;
		taskAutomation = undefined;
		taskExecution = undefined;
		board = undefined;
		uiHandle = undefined;
		closeLeadMailbox = undefined;
		stopMentionRouting = undefined;
		rpc = undefined;
		currentTaskReminders = false;
		return resources;
	};
	const pendingTaskResources = new Map<
		TaskExecutionService | TaskBoardService,
		{
			execution: TaskExecutionService | undefined;
			board: TaskBoardService | undefined;
		}
	>();
	const holdTaskResources = (resources: {
		taskExecution: TaskExecutionService | undefined;
		board: TaskBoardService | undefined;
	}): void => {
		const key = resources.taskExecution ?? resources.board;
		if (key) pendingTaskResources.set(key, { execution: resources.taskExecution, board: resources.board });
	};
	const disposeSettledTaskResources = (): void => {
		for (const [key, resources] of pendingTaskResources) {
			resources.execution?.dispose();
			resources.board?.dispose();
			pendingTaskResources.delete(key);
		}
	};
	const getAvailableTeammateNames = () =>
		eligibleTeammateNames(app.teams?.current?.members ?? [], (name) => app.manager.teammateStatus(name));
	/** Roster identity colors, shared by the Task Hub UI and the default task
	 *  tool renderers so both name the same teammate in the same color. */
	const getTeammateColors = () =>
		app.teams?.current?.members.map((member) => ({
			name: member.name,
			...(member.color ? { color: member.color } : {}),
		})) ?? [];
	// No message renderer is registered: the teammate-notification customType
	// plus its structured plain-text content IS the renderer contract exported
	// for pi-style companions (docs/INTEGRATION.md); hosts without a renderer
	// display the content verbatim.
	registerAgentsCommand(pi, {
		manager: app.manager,
		openHub: () => uiHandle?.openAgents(),
		setInlineAgentsVisible: (visible) => uiHandle?.setInlineAgentsVisible(visible),
	});
	registerBackendCommand(pi, { backend });
	registerSettingsCommand(pi, {
		configCwd,
		agentDir,
		settings: () => app.manager.currentSettings,
		// Keys that bind at session start (peers, cascade, launcher) report that in
		// the UI; everything else is read from the manager on each use.
		apply: async () => {
			const next = await loadSubagentsSettings(configCwd, { agentDir });
			currentTaskReminders = next.tasks.reminders;
			app.updateSettings(next);
			uiHandle?.refresh();
			return app.manager.currentSettings;
		},
	});
	registerSubagentTools(pi, app.manager, app.registry, app.delivery);
	registerModelTools(pi);
	pi.on("turn_end", () => app.delivery?.finishSpawnBatch());
	pi.on("turn_start", () => {
		if (currentTaskReminders) reminderCadence.turnStart();
	});
	pi.on("tool_result", (event) => {
		if (event.toolName.startsWith("tasks_")) reminderCadence.taskToolUsed();
	});
	pi.on("turn_end", () => {
		if (!currentTaskReminders || !reminderCadence.consume()) return;
		const summary = board ? summarizeRelevantTasks(board) : undefined;
		if (!summary) return;
		// Persist at the safe turn boundary: a request-only context message would
		// disappear on replay and invalidate thinking signatures bound to it.
		pi.sendMessage({ customType: "task-reminder", content: summary, display: false }, { triggerTurn: false });
	});
	registerLeadSendMessageTool(
		pi,
		() => app.mailbox,
		getAvailableTeammateNames,
		(name) => app.manager.teammateStatus(name),
	);
	for (const tool of createTasksTools(
		() => board,
		() => taskExecution,
		getTeammateColors,
	))
		pi.registerTool(tool);
	registerTaskRecoveryCommand(pi, { getBoard: () => board, openTasks: () => uiHandle?.openTasks() });
	registerCleanupCommand(pi, (sessionId) => {
		const captured = cleanupSession;
		return captured?.sessionId === sessionId ? captured : undefined;
	});

	pi.on("cache_warming_decision", () => {
		const budget = app.resourceBudget;
		if (!budget?.enabled) return;
		const status = budget.status();
		if (status.limits.maxTokens > 0 || status.limits.maxCost > 0 || status.blockedBy.includes("max_wall_seconds"))
			return { action: "stop" };
	});
	pi.on("message_end", (event) => {
		const budget = app.resourceBudget;
		if (!budget?.enabled) return;
		const limits = budget.status().limits;
		if (limits.maxTokens === 0 && limits.maxCost === 0) return;
		try {
			noteBudgetLeadResponse?.(event.message);
		} catch {
			/* Old captured scope cannot observe a replacement. */
		}
	});
	const observeLeadBudget = async () => {
		const budget = app.resourceBudget;
		if (!budget?.enabled) return;
		try {
			await budget.observeLead();
		} catch {
			/* The scope latches accounting failure and fences worker admission. */
		}
	};
	pi.on("turn_end", observeLeadBudget);
	pi.on("agent_settled", observeLeadBudget);
	pi.on("session_compact", observeLeadBudget);
	pi.on("session_tree", observeLeadBudget);

	const nativeLifetime = createNativeSessionLifetime(teamsArtifactDir(configCwd), shutdownSession);
	pi.on("session_start", async (_event, ctx) => {
		const sessionId = ctx.sessionManager.getSessionId();
		const generation = ++sessionLifecycleGeneration;
		const isCurrentStart = () => generation === sessionLifecycleGeneration;
		const previous = detachSessionResources();
		latestCtx = ctx;
		previous.taskReminders?.dispose();
		previous.taskExecution?.freezeAdmissions();
		holdTaskResources(previous);
		previous.rpc?.dispose();
		previous.ui?.dispose();
		previous.closeMailbox?.();
		previous.stopMentionRouting?.();
		try {
			await disposePeer(previous.peerRuntime);
			if (!isCurrentStart()) return;
			await pendingSessionTeardown;
			await retryPeerCleanups();
			if (pendingTaskResources.size > 0) {
				await app.sessionShutdown();
				disposeSettledTaskResources();
			}
		} catch (error) {
			if (isCurrentStart() && latestCtx === ctx) latestCtx = undefined;
			throw error;
		}
		if (!isCurrentStart()) return;
		const settings = await loadSubagentsSettings(configCwd);
		if (!isCurrentStart()) return;
		currentTaskReminders = settings.tasks.reminders;
		let createdPeerRuntime: PeerRuntimeHandle | undefined;
		try {
			createdPeerRuntime = await startPeerRuntime({
				pi,
				ctx,
				root: agentDir,
				enabled: settings.peers.enabled,
				scope: settings.peers.scope,
				policy: settings.peers.policy,
				onError: (error) =>
					console.warn(
						`[pi-teams] peer runtime unavailable: ${error instanceof Error ? error.message : String(error)}`,
					),
			});
		} catch (error) {
			if (error instanceof PeerRuntimeCleanupPendingError) pendingPeerCleanups.set(error.cleanup, undefined);
			if (isCurrentStart() && latestCtx === ctx) latestCtx = undefined;
			throw error;
		}
		if (!isCurrentStart()) {
			await disposePeer(createdPeerRuntime);
			return;
		}
		peerRuntime = createdPeerRuntime;
		app.updateSettings(settings);
		tracingSettings = { ...settings.tracing };
		// Env override (four launchers) wins over the settings key (auto|headless).
		backend.setLauncherHint(resolveSessionLauncherHint(process.env, settings.backend));
		try {
			await nativeLifetime.start(sessionId, _event.reason, isCurrentStart);
			if (!isCurrentStart()) {
				await disposePeer(createdPeerRuntime);
				return;
			}
			await app.sessionStart(sessionId);
		} catch (error) {
			if (!isCurrentStart()) return;
			// A failed claim owns no lease; a later startup failure may still own
			// the original capability and must keep its reload teardown registered.
			let ownsController = false;
			try {
				ownsController = app.sessionWriteGuard?.() !== undefined;
			} catch {
				// No controller was acquired.
			}
			if (!ownsController) nativeLifetime.end();
			if (peerRuntime === createdPeerRuntime) peerRuntime = undefined;
			try {
				await disposePeer(createdPeerRuntime);
			} catch (cleanupError) {
				throw new AggregateError([error, cleanupError], "Session startup and peer cleanup failed");
			} finally {
				if (isCurrentStart() && latestCtx === ctx) latestCtx = undefined;
			}
			throw error;
		}
		if (!isCurrentStart()) return;
		reminderCadence = new TaskReminderCadence();
		rpc = wireSubagentsRpc({ events: pi.events, manager: app.manager });
		const team = app.teams;
		const assertSessionWritable = app.sessionWriteGuard?.();
		const publication = team
			? createNativeTaskPublication({
					configCwd,
					teamDir: team.teamDir,
					...(team.current?.teamId ? { teamId: team.current.teamId } : {}),
					...(assertSessionWritable ? { assertWritable: assertSessionWritable } : {}),
				})
			: undefined;
		board = team
			? new TaskBoardService({
					teamDir: team.teamDir,
					self: "lead",
					...(assertSessionWritable ? { assertWritable: assertSessionWritable } : {}),
					...(publication ? { publication } : {}),
				})
			: undefined;
		if (board) app.causalTrace?.attachBoard(board);
		taskExecution = board
			? new TaskExecutionService({
					board,
					manager: app.manager,
					artifactRoot: teamsArtifactDir(configCwd),
					...(team?.current?.teamId
						? {
								artifactHandoff: createTaskArtifactHost({
									root: teamsArtifactDir(configCwd),
									teamId: team.current.teamId,
									...(assertSessionWritable ? { assertWritable: assertSessionWritable } : {}),
								}),
							}
						: {}),
				})
			: undefined;
		if (board && publication && workflowHost) {
			try {
				const captured = createNativeCleanupSession({
					sessionId,
					controller: sessionController,
					ownership: nativeOwnership,
					manager: app.manager,
					board,
					publication,
					runStore,
					workflow: workflowHost,
				});
				cleanupSession = captured;
				void captured
					.auditStartup()
					.catch(() => console.warn("[pi-teams] Startup cleanup audit deferred; data remains protected."));
			} catch {
				cleanupSession?.stopObserving();
				cleanupSession = undefined;
				console.warn("[pi-teams] Native cleanup evidence unavailable; data remains protected.");
			}
		}

		taskAutomation =
			board && taskExecution ? new TaskAutomationService(board, taskExecution, settings.tasks.autoCascade) : undefined;
		const sessionMailbox = app.mailbox;
		const sessionBoard = board;
		const sessionTaskExecution = taskExecution;
		const sessionGetTeammateColors = () =>
			team?.current?.members.map((member) => ({
				name: member.name,
				...(member.color ? { color: member.color } : {}),
			})) ?? [];
		if (sessionMailbox)
			closeLeadMailbox = installLeadMailbox(
				pi,
				sessionMailbox,
				(name) => team?.current?.members.find((member) => member.name === name)?.color,
			);
		const tasks: TasksUiPort = {
			snapshot: () => sessionBoard?.list() ?? [],
			subscribe: (listener) => {
				const activeBoard = sessionBoard;
				if (!activeBoard) return () => {};
				const unsubscribe = activeBoard.subscribe(() => listener());
				const unwatch = activeBoard.watch(listener);
				return () => {
					unsubscribe();
					unwatch();
				};
			},
			create: (input) => {
				if (!sessionBoard) throw new Error("No active team");
				return sessionBoard.create(input);
			},
			update: (input) => {
				if (!sessionBoard) throw new Error("No active team");
				return sessionBoard.update(input);
			},
			cancel: (id) => {
				if (!sessionBoard) throw new Error("No active team");
				return sessionBoard.cancel({ id });
			},
			execute: (id, type) => {
				if (!sessionTaskExecution) throw new Error("Task execution unavailable");
				return sessionTaskExecution.execute(id, { actor: { name: "lead", coordinator: true }, type });
			},
			output: (id, wait) => {
				if (!sessionTaskExecution) throw new Error("Task execution unavailable");
				return sessionTaskExecution.output(id, {
					actor: { name: "lead", coordinator: true },
					...(wait !== undefined ? { wait } : {}),
				});
			},
			stop: (id) => {
				if (!sessionTaskExecution) throw new Error("Task execution unavailable");
				return sessionTaskExecution.stop(id, { actor: { name: "lead", coordinator: true } });
			},
			executionTypes: () => app.registry.availableTypes,
			colors: sessionGetTeammateColors,
		};
		uiHandle = installSubagentsUi(ctx, {
			manager: app.manager,
			focus: createAgentFocusPort({ manager: app.manager, transcripts }),
			settings: () => app.manager.currentSettings,
			transcripts,
			tasks,
		});
		if (ctx.mode === "tui") {
			const routing = {
				names: () => eligibleTeammateNames(team?.current?.members ?? [], (name) => app.manager.teammateStatus(name)),
				isMainEditorFocused: () => uiHandle?.isMainEditorFocused() ?? false,
				send: (target: string, text: string) => {
					const status = app.manager.teammateStatus(target);
					if (!isTeammateMessageAvailable(status))
						return {
							delivered: false as const,
							error: status?.recoveryError ?? `Teammate @${target} is ${status?.state ?? "unavailable"}.`,
						};
					return (
						sessionMailbox?.send(target, text, status?.membershipId) ?? {
							delivered: false as const,
							error: "No active team",
						}
					);
				},
			};
			installAgentMentionAutocomplete(ctx, app.registry, routing);
			stopMentionRouting = installTeammateMentionRouting(ctx, routing);
		}
		rpc.announceReady();
	});
	pi.on("session_before_switch", async () => {
		sessionLifecycleGeneration++;
		const resources = detachSessionResources();
		const peerDisposal = disposePeer(resources.peerRuntime);
		resources.closeMailbox?.();
		resources.stopMentionRouting?.();
		resources.rpc?.dispose();
		resources.ui?.dispose();
		app.delivery?.handleSessionSwitch();
		resources.taskReminders?.dispose();
		// Session-bound lifetime (ADR 0007 §1): switching sessions ends the
		// owning session's team — tear its children down before the next
		// session_start re-arms the manager.
		try {
			resources.taskExecution?.freezeAdmissions();
			holdTaskResources(resources);
			const managerTeardown = (async () => {
				await app.sessionShutdown();
				disposeSettledTaskResources();
			})();
			pendingSessionTeardown = Promise.all([
				pendingSessionTeardown?.catch(() => undefined),
				managerTeardown,
				peerDisposal,
				retryPeerCleanups(),
			]).then(() => {});
			await pendingSessionTeardown;
			nativeLifetime.end();
		} catch (error) {
			console.warn(`[pi-teams] session teardown failed: ${error instanceof Error ? error.message : String(error)}`);
			throw error;
		}
	});
	pi.on("session_shutdown", shutdownSession);
	async function shutdownSession(): Promise<void> {
		const generation = ++sessionLifecycleGeneration;
		const resources = detachSessionResources();
		const teardownCtx = latestCtx;
		const peerDisposal = disposePeer(resources.peerRuntime);
		resources.closeMailbox?.();
		resources.stopMentionRouting?.();
		resources.rpc?.dispose();
		resources.ui?.dispose();
		resources.taskReminders?.dispose();
		try {
			resources.taskExecution?.freezeAdmissions();
			holdTaskResources(resources);
			const managerTeardown = (async () => {
				try {
					await app.sessionShutdown();
					disposeSettledTaskResources();
				} finally {
					if (sessionLifecycleGeneration === generation && latestCtx === teardownCtx) latestCtx = undefined;
				}
			})();
			pendingSessionTeardown = Promise.all([
				pendingSessionTeardown?.catch(() => undefined),
				managerTeardown,
				peerDisposal,
				retryPeerCleanups(),
			]).then(() => {});
			await pendingSessionTeardown;
			nativeLifetime.end();
		} finally {
			// Preserve the original context-clearing guarantee even if freezing
			// admissions or invoking app teardown fails synchronously.
			if (sessionLifecycleGeneration === generation && latestCtx === teardownCtx) latestCtx = undefined;
		}
	}
}
