import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import type { SerializableBackendHandle } from "../app/run-registry.js";
import {
	type AgentBackendHandle,
	type AgentExecutionBackend,
	AgentLaunchCleanupPendingError,
	type AgentLaunchInput,
	type AgentResumeInput,
	type BackendStatus,
	type ModelAdmission,
	type ModelAdmissionInput,
	type WorkerPromptPolicy,
} from "../domain/backend.js";
import type { CausalTraceEventInput } from "../domain/causal-trace.js";
import {
	type ChildBootstrap,
	type ChildControlCommand,
	type ChildEvent,
	ChildProtocolError,
	type ChildRunIndexFinality,
	type ChildState,
	parseChildRunIndexFinality,
} from "../domain/child-protocol.js";
import type { BackendMode, BackendSelector } from "../domain/config.js";
import type { LauncherHandle, LauncherKind, ProcessLauncher } from "../domain/process-launcher.js";
import { ProcessLaunchCleanupPendingError } from "../domain/process-launcher.js";
import {
	type CleanupRunIndexFailureReason,
	isSafeCleanupId,
	PROJECT_CLEANUP_MAX_RUN_IDS,
} from "../domain/project-cleanup.js";
import type {
	ProcessResourceLifecycle,
	ProcessResourceLifecycleContext,
	ProcessResourceObservation,
} from "../domain/runtime-resource.js";
import type { TranscriptSnapshot } from "../domain/transcript.js";
import { cleanupControlEndpointPath, createControlEndpoints, currentPlatform } from "./child-endpoint.js";
import { deriveViewerToken } from "./child-rpc-auth.js";
import { ChildRpcClient } from "./child-rpc-client.js";
import { createModelAdmission } from "./model-admission.js";
import { createProcessLaunchers } from "./process-launchers.js";
import { teamsArtifactDir } from "./registry-host.js";
import { readTranscriptFileItems } from "./session-jsonl.js";
import { TEAM_TASK_TOOL_NAMES } from "./team-task-tools.js";

const TEAM_COORDINATION_TOOLS: readonly string[] = ["send_message", ...TEAM_TASK_TOOL_NAMES];
const CLOSED_TRANSCRIPT_CACHE_LIMIT = 4;
const MAX_PENDING_RESOURCE_OBSERVATIONS = 4096;

/**
 * Honest per-kind availability requirements for diagnostics. available() is a
 * boolean probe by contract, so failed selection reports these static reasons
 * instead of a bare hint; the headless entry is platform-dependent by design.
 */
const LAUNCHER_REQUIREMENTS: Readonly<Record<LauncherKind, string>> = {
	herdr: "requires the HerdR terminal environment",
	tmux: "requires a tmux server socket",
	headless: "requires a platform with a supported headless process launcher",
};

interface ChildConnection {
	causalTrace?: (input: CausalTraceEventInput) => void;
	bootstrap: ChildBootstrap;
	runDir: string;
	launcher: ProcessLauncher;
	launcherHandle: LauncherHandle;
	presentationLauncher?: ProcessLauncher;
	viewerHandle?: LauncherHandle;
	/** A failed presentation is not a live viewer or permission to signal its receipt. */
	pendingViewer?: { handle: LauncherHandle; verified?: true };
	presentationFailureReported?: true;
	processExited?: true;
	viewerBootstrapFile?: string;
	modelFallback?: string;
	client: ChildRpcClient;
	snapshot?: ChildState;
	connected: boolean;
	detached: boolean;
	presentationListeners: Set<(available: boolean) => void>;
	closed: boolean;
	launchCleanupPending?: true;
	identityFailure?: ChildProtocolError;
	refreshing: boolean;
	refreshAgain: boolean;
	quiesceReceiver?: ChildRpcClient;
	quiesceRunIndex?: ChildRpcClient["quiesceRunIndex"];
	reconnectTimer?: NodeJS.Timeout;
	unlisten: (() => void)[];
	focusListeners: Set<(state: ChildState) => void>;
	assignmentListeners: Set<(assignment: { runId: string }) => void>;
	pendingAssignments: { runId: string }[];
	resourceObservations?: ChildResourceObservationState;
	workerPromptPolicy?: WorkerPromptPolicy;
	workerPromptPolicyRunId?: string;
	workerPromptPolicyFailure?: Error;
}
interface PendingResourceRunIndex {
	runId: string;
	source: "retained-assign" | "mailbox";
	notifyParent?: true;
	completion?: {
		promise: Promise<void>;
		resolve(): void;
		reject(error: Error): void;
		settled: boolean;
	};
}
interface PendingProcessExitObservation {
	event: Extract<ProcessResourceObservation, { kind: "process-exited" }>;
	acknowledged: boolean;
	acknowledgment?: Promise<void>;
}
interface PendingRunIndexClosure {
	event: Extract<ProcessResourceObservation, { kind: "run-index-closed" }>;
	acknowledged: boolean;
	acknowledgment?: Promise<void>;
}
interface ChildResourceObservationState {
	childId: string;
	context: ProcessResourceLifecycleContext;
	observerReceiver: ProcessResourceLifecycle;
	observe: NonNullable<ProcessResourceLifecycle["observe"]>;
	lifecyclePrepared: boolean;
	launchInvoked: boolean;
	childObservationEstablished: boolean;
	lastObservedSeq: number;
	expectedRunIds: Set<string>;
	indexFault?: CleanupRunIndexFailureReason;
	finalIndex?: PendingRunIndexClosure;
	pending: PendingResourceRunIndex[];
	pendingByRunId: Map<string, PendingResourceRunIndex>;
	pendingNotifications: Set<string>;
	indexedRunIds: Set<string>;
	overflowed: boolean;
	producerFenced: boolean;
	snapshotReadsInFlight: number;
	originalAuthenticatedPid?: number;
	childFinality?: ChildRunIndexFinality;
	childFinalityVerified?: true;
	finalityAttempted?: true;
	finalityPromise?: Promise<void>;
	processExit?: PendingProcessExitObservation;
	drain?: Promise<void>;
	lastFailure?: string;
	completenessFence?: string;
	closed: boolean;
}
interface PendingPreChildCleanup {
	receipt: SerializableBackendHandle;
	launcher: ProcessLauncher;
	nativeHandle?: LauncherHandle;
	recoveryHandle?: LauncherHandle;
	observations?: ChildResourceObservationState;
	cleanupControl?: () => void;
	acknowledged: boolean;
	cleanup?: Promise<void>;
}
interface ClosedChildHistory {
	transcriptKey: string;
	sessionFile?: string;
	cursor: number;
	transcriptTruncated: boolean;
	nativeFile?: { dev: number; ino: number; bytes: number };
	focusState?: Omit<ChildState, "transcript">;
}
interface RunConnection {
	runId: string;
	child?: ChildConnection;
	history?: ClosedChildHistory;
	status: BackendStatus;
	listeners: Set<(status: BackendStatus) => void>;
	admissionUncertain?: boolean;
	admissionError?: string;
}
export interface ProcessBackendOptions {
	launcherHint?: BackendSelector;
	launchers?: readonly ProcessLauncher[];
	connectTimeoutMs?: number;
	/** Built runtime entrypoints; overridable for independently launched integration fixtures. */
	entryPaths?: { headless: string; terminalClient: string; moduleLoader?: string };
	agentDir?: string;
	getParentModel?: () => string | undefined;
	/** Optional private-resource provisioning callbacks for later host/controller wiring. */
	resourceLifecycle?: ProcessResourceLifecycle;
	/** Public loaded Main resource paths, including temporary CLI extensions. */
	getParentExtensionPaths?: () => readonly string[];
}

export function resolveLauncherHint(env: NodeJS.ProcessEnv = process.env): BackendSelector {
	const value = env.PI_TEAMS_BACKEND?.trim() ?? "auto";
	if (value !== "auto" && value !== "herdr" && value !== "tmux" && value !== "headless") {
		throw new Error(`Unsupported PI_TEAMS_BACKEND "${value}"; use auto, herdr, tmux or headless.`);
	}
	return value;
}

/**
 * Effective launcher hint at session start: an explicit `PI_TEAMS_BACKEND`
 * (full four-launcher selection) overrides the `backend` settings key
 * (auto/headless only); without either, launchers auto-detect.
 */
export function resolveSessionLauncherHint(env: NodeJS.ProcessEnv, settingsBackend: BackendMode): BackendSelector {
	const raw = env.PI_TEAMS_BACKEND?.trim();
	if (raw !== undefined && raw.length > 0) return resolveLauncherHint(env);
	return settingsBackend;
}

function entryPaths(): { headless: string; terminalClient: string; moduleLoader: string } {
	const adjacent = {
		headless: fileURLToPath(new URL("./headless-child.js", import.meta.url)),
		terminalClient: fileURLToPath(new URL("./terminal-client.js", import.meta.url)),
		moduleLoader: fileURLToPath(new URL("./child-module-loader.js", import.meta.url)),
	};
	if (Object.values(adjacent).every((path) => existsSync(path))) return adjacent;
	const built = {
		headless: fileURLToPath(new URL("../../../dist/extensions/headless-child.js", import.meta.url)),
		terminalClient: fileURLToPath(new URL("../../../dist/extensions/terminal-client.js", import.meta.url)),
		moduleLoader: fileURLToPath(new URL("../../../dist/extensions/child-module-loader.js", import.meta.url)),
	};
	if (!Object.values(built).every((path) => existsSync(path)))
		throw new Error("Child runtime is not built. Run npm run build before launching subagents.");
	return built;
}

/** Use the actual CLI installation, not the extension's npm tree (which has no host peers). */
function hostModuleEntry(): string {
	let directory = dirname(realpathSync(process.argv[1] ?? process.execPath));
	while (true) {
		const manifest = join(directory, "package.json");
		if (existsSync(manifest)) {
			try {
				if (JSON.parse(readFileSync(manifest, "utf8")).name === "@earendil-works/pi-coding-agent") {
					const entry = join(directory, "dist/index.js");
					if (existsSync(entry)) return entry;
				}
			} catch {
				// Keep looking for the package that owns the CLI.
			}
		}
		const parent = dirname(directory);
		if (parent === directory) break;
		directory = parent;
	}
	// Vitest and local SDK consumers aren't started through the Pi CLI.
	const entry = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
	if (!existsSync(entry)) throw new Error("Cannot locate the Pi SDK used by the parent process");
	return entry;
}
export class ProcessAgentExecutionBackend implements AgentExecutionBackend {
	readonly kind = "process" as const;
	private readonly launchers: readonly ProcessLauncher[];
	private readonly runs = new Map<string, RunConnection>();
	/** Reconciliation visits attached resources, not every historical assignment. */
	private readonly attachedRuns = new Set<RunConnection>();
	/** A small recent cache preserves exact RPC projections; older closed runs reload JSONL lazily. */
	private readonly closedTranscripts = new Map<string, TranscriptSnapshot>();
	/** Recovery-only receipts: never adopt a failed launch as an admitted assignment. */
	private readonly pendingLaunches = new Map<string, SerializableBackendHandle>();
	private readonly preChildCleanups = new Map<string, PendingPreChildCleanup>();
	/** Reserve identities before asynchronous launch/admission or durable index writes. */
	private readonly launchingRunIds = new Set<string>();
	private readonly assigningRunIds = new Map<string, ChildConnection>();
	private readonly children = new Map<string, ChildConnection>();
	/** Only captured allowlisted context and bounded observation/notification metadata survive child compaction. */
	private readonly resourceObservationStates = new Map<string, ChildResourceObservationState>();
	private readonly options: ProcessBackendOptions;
	private readonly admitModel: (input: ModelAdmissionInput) => Promise<ModelAdmission>;
	private launcherHint: BackendSelector;
	private readonly pendingChildren = new Set<string>();
	private resourceLifecycle: ProcessResourceLifecycle | undefined;
	private resourceLifecycleRevision = 0;
	private workerPromptPolicy: WorkerPromptPolicy | undefined;
	private causalTrace: ((input: CausalTraceEventInput) => void) | undefined;
	setCausalTrace(emit: ((input: CausalTraceEventInput) => void) | undefined): void {
		this.causalTrace = emit;
	}
	private presentationQueue: Promise<void> = Promise.resolve();
	private presentationActive = true;

	constructor(options: ProcessBackendOptions = {}) {
		this.options = options;
		this.resourceLifecycle = options.resourceLifecycle;
		this.launchers = options.launchers ?? createProcessLaunchers();
		this.launcherHint = options.launcherHint ?? "auto";
		this.admitModel = createModelAdmission({
			...(options.agentDir !== undefined ? { agentDir: options.agentDir } : {}),
			...(options.getParentModel !== undefined ? { getParentModel: options.getParentModel } : {}),
		});
	}
	/** Current launcher selection hint; `auto` means multiplexer auto-detection. */
	getLauncherHint(): BackendSelector {
		return this.launcherHint;
	}
	/** Replace the launcher hint for future launches; started children keep theirs. */
	setLauncherHint(hint: BackendSelector): void {
		this.launcherHint = hint;
	}
	setPresentationActive(active: boolean): void {
		this.presentationActive = active;
	}
	/** Replace/remove host provisioning callbacks and fence launches using the previous context. */
	setResourceLifecycle(lifecycle?: ProcessResourceLifecycle): void {
		this.resourceLifecycle = lifecycle;
		this.resourceLifecycleRevision += 1;
	}
	/** Select the policy captured by future child allocations; existing children keep their original policy. */
	setWorkerPromptPolicy(policy?: WorkerPromptPolicy): void {
		this.workerPromptPolicy = policy;
	}
	/** Launcher kind the current hint resolves to; rejects when none is available. */
	async detectLauncherKind(): Promise<ProcessLauncher["kind"]> {
		return (await this.chooseLauncher()).kind;
	}
	async available(): Promise<boolean> {
		try {
			await this.chooseLauncher();
			return true;
		} catch {
			return false;
		}
	}
	prepareModel(input: ModelAdmissionInput): Promise<ModelAdmission> {
		return this.admitModel(input);
	}
	private async chooseLauncher(): Promise<ProcessLauncher> {
		const hint = this.launcherHint;
		const unavailable: LauncherKind[] = [];
		for (const launcher of this.launchers) {
			if (hint !== "auto" && launcher.kind !== hint) continue;
			if (await launcher.available()) return launcher;
			unavailable.push(launcher.kind);
		}
		if (unavailable.length === 0) throw new Error(`No process launcher for "${hint}" is registered.`);
		throw new Error(
			`No available process launcher for "${hint}": ${unavailable
				.map((kind) => `${kind} ${LAUNCHER_REQUIREMENTS[kind]}`)
				.join("; ")}.`,
		);
	}
	private async withPresentationLock<T>(operation: () => Promise<T>): Promise<T> {
		const previous = this.presentationQueue;
		let release!: () => void;
		this.presentationQueue = new Promise<void>((resolve) => {
			release = resolve;
		});
		await previous;
		try {
			return await operation();
		} finally {
			release();
		}
	}

	private livingChildCount(): number {
		let count = this.pendingChildren.size;
		for (const [id, child] of this.children) if (!child.closed && !this.pendingChildren.has(id)) count += 1;
		return count;
	}

	private async openViewer(child: ChildConnection): Promise<void> {
		if (child.closed || child.processExited || child.viewerHandle || child.pendingViewer || !child.presentationLauncher)
			return;
		const paths = { ...entryPaths(), ...this.options.entryPaths };
		if (!child.bootstrap.terminalSocketPath) throw new Error("Native child terminal transport is unavailable.");
		const viewerBootstrapFile = join(child.runDir, "terminal-bootstrap.json");
		writeFileSync(
			viewerBootstrapFile,
			JSON.stringify({
				childId: child.bootstrap.childId,
				token: deriveViewerToken(child.bootstrap.childId, child.bootstrap.token),
				socketPath: child.bootstrap.terminalSocketPath,
			}),
			{ mode: 0o600 },
		);
		const viewerId = `${child.bootstrap.childId}-viewer`;
		try {
			child.viewerHandle = await child.presentationLauncher.launch({
				childId: viewerId,
				runDir: child.runDir,
				cwd: child.bootstrap.cwd,
				env: { PI_TEAMS_TERMINAL_BOOTSTRAP: viewerBootstrapFile, PI_TEAMS_HOST_MODULE: hostModuleEntry() },
				interactiveArgv: [process.execPath, "--import", pathToFileURL(paths.moduleLoader).href, paths.terminalClient],
				headlessCommand: process.execPath,
				headlessArgv: [],
			});
			child.viewerBootstrapFile = viewerBootstrapFile;
			this.notifyPresentation(child, true);
		} catch (error) {
			if (error instanceof ProcessLaunchCleanupPendingError && error.handle?.childId === viewerId) {
				child.pendingViewer = { handle: error.handle };
				child.viewerBootstrapFile = viewerBootstrapFile;
			} else {
				rmSync(viewerBootstrapFile, { force: true });
			}
			throw error;
		}
	}

	private notifyPresentation(child: ChildConnection, available: boolean): void {
		for (const listener of [...child.presentationListeners]) {
			try {
				listener(available);
			} catch {
				/* Presentation observers cannot change resource ownership or delivered work. */
			}
		}
	}

	private reportPresentationFailure(child: ChildConnection): void {
		if (child.presentationFailureReported) return;
		child.presentationFailureReported = true;
		const handle = child.pendingViewer?.handle ?? child.viewerHandle;
		console.error("Native child presentation unavailable; unresolved receipts remain protected.", {
			launcher: child.presentationLauncher?.kind,
			cleanupPending: Boolean(handle),
			pidRecorded: Boolean(handle?.pid),
			startTimeRecorded: Boolean(handle?.identity?.startTime),
			processGroupRecorded: Boolean(handle?.identity?.foregroundProcessGroupId),
		});
	}

	private async closeViewer(child: ChildConnection): Promise<void> {
		await this.withPresentationLock(() => this.closeViewerLocked(child));
	}

	private async closeViewerLocked(child: ChildConnection): Promise<void> {
		const receipt = child.viewerHandle ?? child.pendingViewer?.handle;
		const launcher = child.presentationLauncher;
		if (!receipt || !launcher) return;
		let handle = child.viewerHandle ?? (child.pendingViewer?.verified ? receipt : undefined);
		try {
			if (!handle) {
				const recovered = await launcher.recoverForCleanup?.(receipt).catch(() => undefined);
				if (recovered?.kind === launcher.kind && recovered.childId === `${child.bootstrap.childId}-viewer`)
					handle = recovered;
			}
			if (handle) {
				try {
					await launcher.terminate(handle);
				} catch (error) {
					if (!(await launcher.cleanupExited(handle).catch(() => false))) throw error;
				}
			} else if (!(await launcher.cleanupExited(receipt).catch(() => false))) {
				throw new Error("Viewer cleanup remains unverified; presentation receipt retained.");
			}
		} catch (error) {
			if (child.viewerHandle) child.pendingViewer = { handle: receipt, verified: true };
			delete child.viewerHandle;
			this.notifyPresentation(child, false);
			throw error;
		}
		delete child.viewerHandle;
		delete child.pendingViewer;
		if (child.viewerBootstrapFile) rmSync(child.viewerBootstrapFile, { force: true });
		delete child.viewerBootstrapFile;
		delete child.presentationFailureReported;
		this.notifyPresentation(child, false);
	}

	private async reconcilePresentationLocked(): Promise<void> {
		const withinThreshold = this.livingChildCount() <= 6;
		for (const child of this.children.values()) {
			if (child.closed || child.launchCleanupPending || !child.presentationLauncher) continue;
			// Retry unresolved presentation ownership only during explicit cleanup, never on every RPC event.
			if (child.pendingViewer) continue;
			try {
				if (child.viewerHandle) {
					const exited = (await child.presentationLauncher.alive(child.viewerHandle).catch(() => undefined)) === false;
					if (exited && (await child.presentationLauncher.cleanupExited(child.viewerHandle).catch(() => false))) {
						delete child.viewerHandle;
						if (child.viewerBootstrapFile) rmSync(child.viewerBootstrapFile, { force: true });
						delete child.viewerBootstrapFile;
						this.notifyPresentation(child, false);
					}
				}
				if (
					child.processExited ||
					!this.presentationActive ||
					!withinThreshold ||
					child.snapshot?.execution !== "running"
				)
					await this.closeViewerLocked(child);
				else if (!child.viewerHandle) await this.openViewer(child);
			} catch {
				this.reportPresentationFailure(child);
			}
		}
	}

	private async reconcilePresentation(): Promise<void> {
		await this.withPresentationLock(() => this.reconcilePresentationLocked());
	}

	async launch(input: AgentLaunchInput): Promise<AgentBackendHandle> {
		return this.launchChild(input);
	}
	private async launchChild(input: AgentLaunchInput, sessionFile?: string): Promise<AgentBackendHandle> {
		if (
			this.runs.has(input.runId) ||
			this.pendingLaunches.has(input.runId) ||
			this.launchingRunIds.has(input.runId) ||
			this.assigningRunIds.has(input.runId) ||
			this.hasPendingResourceObservation(input.runId)
		)
			throw new ChildProtocolError("duplicate_run", "Run identity is already recorded by this backend.");
		this.launchingRunIds.add(input.runId);
		try {
			return await this.launchReservedChild(input, sessionFile);
		} finally {
			this.launchingRunIds.delete(input.runId);
		}
	}
	private async launchReservedChild(input: AgentLaunchInput, sessionFile?: string): Promise<AgentBackendHandle> {
		const workerPromptPolicy = this.workerPromptPolicy;
		const causalTrace = this.causalTrace;
		const resourceLifecycle = this.resourceLifecycle;
		const resourceObserve = resourceLifecycle?.observe;
		const resourceLifecycleRevision = this.resourceLifecycleRevision;
		const assertResourceLifecycleCurrent = (): void => {
			if (this.resourceLifecycleRevision !== resourceLifecycleRevision || this.resourceLifecycle !== resourceLifecycle)
				throw new Error("Process resource lifecycle changed during child launch.");
		};
		if (this.runs.has(input.runId) || this.pendingLaunches.has(input.runId))
			throw new ChildProtocolError("duplicate_run", "Run identity is already recorded by this backend.");
		// Recheck after queueing and before creating any filesystem/process/pane resource.
		const admission = await this.prepareModel({
			...(input.model !== undefined ? { model: input.model } : {}),
			...(input.strict === true ? { strict: true } : {}),
			...(sessionFile !== undefined ? { sessionFile } : {}),
		});
		assertResourceLifecycleCurrent();
		input = {
			...input,
			model: admission.model,
			...(admission.fallback !== undefined ? { modelFallback: admission.fallback } : {}),
		};
		const configuredLauncher = await this.chooseLauncher();
		assertResourceLifecycleCurrent();
		const launcher = this.launchers.find((candidate) => candidate.kind === "headless");
		if (!launcher) throw new Error("Native headless execution launcher is unavailable.");
		const paths = { ...entryPaths(), ...this.options.entryPaths };
		const childId = randomUUID();
		const presentationLauncher = configuredLauncher.kind !== "headless" ? configuredLauncher : undefined;
		const runDir = join(teamsArtifactDir(input.configCwd), "sessions", childId);
		const resourceContext: ProcessResourceLifecycleContext = Object.freeze({
			childId,
			runId: input.runId,
			runDir,
			sessionDir: sessionFile ? dirname(sessionFile) : runDir,
			...(input.team?.membershipId !== undefined ? { membershipId: input.team.membershipId } : {}),
		});
		const resourceObservations: ChildResourceObservationState | undefined = resourceObserve
			? {
					childId,
					context: resourceContext,
					observerReceiver: resourceLifecycle as ProcessResourceLifecycle,
					observe: resourceObserve,
					lifecyclePrepared: false,
					launchInvoked: false,
					childObservationEstablished: false,
					lastObservedSeq: 0,
					expectedRunIds: new Set([input.runId]),
					pending: [],
					pendingByRunId: new Map(),
					pendingNotifications: new Set(),
					indexedRunIds: new Set(),
					overflowed: false,
					producerFenced: false,
					snapshotReadsInFlight: 0,
					closed: false,
				}
			: undefined;
		const token = randomBytes(32).toString("hex");
		const configFile = join(runDir, "bootstrap.json");
		let control: ReturnType<typeof createControlEndpoints> | undefined;
		let bootstrap: ChildBootstrap | undefined;
		let handle: LauncherHandle | undefined;
		let child: ChildConnection | undefined;
		let client: ChildRpcClient | undefined;
		let launchInvoked = false;
		let promptAttempted = false;
		try {
			if (resourceLifecycle) await resourceLifecycle.prepare(resourceContext);
			if (resourceObservations) resourceObservations.lifecyclePrepared = true;
			assertResourceLifecycleCurrent();
			mkdirSync(runDir, { recursive: true, mode: 0o700 });
			chmodSync(runDir, 0o700);
			control = createControlEndpoints(childId, { terminal: presentationLauncher !== undefined });
			const tools = input.tools === undefined ? undefined : [...input.tools];
			if (input.team && tools) {
				for (const tool of TEAM_COORDINATION_TOOLS) {
					if (!tools.includes(tool)) tools.push(tool);
				}
			}
			bootstrap = {
				...(causalTrace ? { traceMetadata: true } : {}),
				...(workerPromptPolicy?.disableCacheWarming ? { disableCacheWarming: true } : {}),
				childId,
				token,
				socketPath: control.socketPath,
				...(presentationLauncher && control.terminalSocketPath !== undefined
					? { terminalSocketPath: control.terminalSocketPath }
					: {}),
				...(presentationLauncher && this.options.getParentExtensionPaths
					? { presentationExtensionPaths: [...this.options.getParentExtensionPaths()] }
					: {}),
				sessionDir: sessionFile ? dirname(sessionFile) : runDir,
				cwd: input.cwd,
				configCwd: input.configCwd,
				systemPrompt: input.systemPrompt,
				promptMode: input.promptMode,
				...(sessionFile ? { sessionFile } : {}),
				...(input.instructions !== undefined ? { instructions: input.instructions } : {}),
				...(input.model !== undefined ? { model: input.model } : {}),
				...(input.thinking !== undefined ? { thinking: input.thinking } : {}),
				...(tools !== undefined ? { tools } : {}),
				...(input.maxTurns !== undefined ? { maxTurns: input.maxTurns } : {}),
				...(input.graceTurns !== undefined ? { graceTurns: input.graceTurns } : {}),
				...(input.team !== undefined
					? {
							teamDir: input.team.teamDir,
							teamKey: input.team.teamKey,
							teammateName: input.team.teammateName,
							...(input.team.membershipId !== undefined ? { membershipId: input.team.membershipId } : {}),
							...(input.team.teammateColor !== undefined ? { teammateColor: input.team.teammateColor } : {}),
						}
					: {}),
			};
			writeFileSync(configFile, JSON.stringify(bootstrap), { mode: 0o600 });
			if (resourceLifecycle) await resourceLifecycle.activate(resourceContext);
			assertResourceLifecycleCurrent();
			await this.withPresentationLock(async () => {
				assertResourceLifecycleCurrent();
				this.pendingChildren.add(childId);
				await this.reconcilePresentationLocked();
			});
			assertResourceLifecycleCurrent();
			launchInvoked = true;
			if (resourceObservations) resourceObservations.launchInvoked = true;
			handle = await launcher.launch({
				childId,
				runDir,
				cwd: input.cwd,
				env: {
					PI_TEAMS_BOOTSTRAP: configFile,
					PI_TEAMS_CHILD: "1",
					PI_TEAMS_HOST_MODULE: hostModuleEntry(),
					...(this.options.agentDir !== undefined ? { PI_CODING_AGENT_DIR: this.options.agentDir } : {}),
				},
				interactiveArgv: [],
				headlessCommand: process.execPath,
				headlessArgv: ["--import", pathToFileURL(paths.moduleLoader).href, paths.headless],
			});
			assertResourceLifecycleCurrent();
			client = new ChildRpcClient({
				socketPath: bootstrap.socketPath,
				childId,
				token: bootstrap.token,
				connectTimeoutMs: this.options.connectTimeoutMs ?? 20_000,
			});
			const connectedClient = client;
			const connectingChild: ChildConnection = {
				bootstrap,
				runDir,
				launcher,
				launcherHandle: handle,
				...(presentationLauncher ? { presentationLauncher } : {}),
				...(input.modelFallback !== undefined ? { modelFallback: input.modelFallback } : {}),
				...(workerPromptPolicy ? { workerPromptPolicy, workerPromptPolicyRunId: input.runId } : {}),
				...(causalTrace ? { causalTrace } : {}),
				client: connectedClient,
				connected: false,
				detached: false,
				closed: false,
				refreshing: false,
				refreshAgain: false,
				quiesceReceiver: connectedClient,
				quiesceRunIndex: connectedClient.quiesceRunIndex,
				unlisten: [],
				focusListeners: new Set(),
				assignmentListeners: new Set(),
				presentationListeners: new Set(),
				pendingAssignments: [],
				...(resourceObservations ? { resourceObservations } : {}),
			};
			await this.acceptSnapshotRead(connectingChild, () => connectedClient.connect());
			assertResourceLifecycleCurrent();
			child = connectingChild;
			if (workerPromptPolicy) {
				const pendingChild = child;
				child.unlisten.push(
					client.subscribeConnection((connected) => {
						pendingChild.connected = connected;
						if (!connected) void this.observeWorkerPolicy(pendingChild);
					}),
				);
				await this.admitWorkerPrompt(child, input.runId);
				assertResourceLifecycleCurrent();
				this.requireControl(child);
				if (
					!this.launchingRunIds.has(input.runId) ||
					this.runs.has(input.runId) ||
					this.pendingLaunches.has(input.runId) ||
					this.assigningRunIds.has(input.runId) ||
					this.hasPendingResourceObservation(input.runId)
				)
					throw new ChildProtocolError("duplicate_run", "Run identity is no longer reserved for child admission.");
			}
			const registeredChild = child;
			await this.withPresentationLock(async () => {
				this.children.set(childId, registeredChild);
				if (resourceObservations) this.resourceObservationStates.set(childId, resourceObservations);
				this.pendingChildren.delete(childId);
				await this.reconcilePresentationLocked();
			});
			assertResourceLifecycleCurrent();
			this.watchChild(child);
			if (resourceObservations) {
				// Listeners precede the snapshot: hello alone cannot inventory earlier allocations.
				await this.acceptSnapshotRead(child, () => connectedClient.state());
				resourceObservations.childObservationEstablished = true;
			}
			const run = this.createRun(input.runId, child);
			promptAttempted = true;
			await client.prompt(input.runId, input.prompt);
			assertResourceLifecycleCurrent();
			await this.refreshChild(child);
			assertResourceLifecycleCurrent();
			return { kind: "process", handle: run.runId };
		} catch (error) {
			// A connected client can exist before ChildConnection is published.
			if (!child) {
				client?.disconnect();
				const recoveryHandle =
					error instanceof ProcessLaunchCleanupPendingError &&
					error.handle?.childId === childId &&
					error.handle.kind === launcher.kind
						? error.handle
						: undefined;
				const receipt: SerializableBackendHandle = {
					kind: "process",
					childId,
					socketPath: bootstrap?.socketPath ?? control?.socketPath ?? "",
					token,
					runDir,
					launcher: handle ?? recoveryHandle ?? { kind: launcher.kind, childId },
					preChild: {
						version: 1,
						context: resourceContext,
						launchInvoked,
						observationRequired: resourceObservations !== undefined,
						...(!launchInvoked
							? {
									observation: Object.freeze({
										kind: "never-launched" as const,
										proof: "launcher-not-invoked" as const,
										observedAt: Date.now(),
									}),
								}
							: {}),
					},
				};
				const pending: PendingPreChildCleanup = {
					receipt,
					launcher,
					acknowledged: false,
					...(handle ? { nativeHandle: handle } : {}),
					...(recoveryHandle ? { recoveryHandle } : {}),
					...(resourceObservations ? { observations: resourceObservations } : {}),
					...(control ? { cleanupControl: () => control?.cleanup() } : {}),
				};
				this.pendingLaunches.set(input.runId, receipt);
				this.preChildCleanups.set(input.runId, pending);
				try {
					await this.disposePreChild(input.runId, pending);
				} catch (cleanupError) {
					throw new AgentLaunchCleanupPendingError(
						[error, cleanupError],
						"Pre-child launch cleanup remains unverified; recovery receipt retained.",
						{
							kind: "process",
							handle: input.runId,
						},
					);
				}
				throw error;
			}

			const failedChild = child;
			const retainOwnership = (errors: unknown[], message: string): never => {
				if (!handle) throw new AggregateError(errors, message);
				const viewer = child?.viewerHandle ?? child?.pendingViewer?.handle;
				this.pendingLaunches.set(input.runId, {
					kind: "process",
					childId,
					socketPath: failedChild.bootstrap.socketPath,
					token: failedChild.bootstrap.token,
					runDir,
					launcher: handle,
					...(viewer ? { viewer } : {}),
				});
				if (child) {
					this.children.set(childId, child);
					if (child.resourceObservations) this.resourceObservationStates.set(childId, child.resourceObservations);
					child.launchCleanupPending = true;
					child.connected = false;
					child.detached = true;
					this.unwatch(child);
					child.client.disconnect();
				}
				throw new AgentLaunchCleanupPendingError(errors, message, { kind: "process", handle: input.runId });
			};
			if (
				error instanceof ProcessLaunchCleanupPendingError &&
				(error.handle?.childId === childId || (!error.handle && !handle))
			) {
				handle = error.handle ?? { kind: launcher.kind, childId };
				retainOwnership([error], `Child launcher cleanup remains unverified. Recovery bootstrap: ${configFile}`);
			}
			if (
				promptAttempted &&
				error instanceof ChildProtocolError &&
				error.code === "prompt_failed" &&
				child &&
				this.resourceLifecycleRevision === resourceLifecycleRevision &&
				this.resourceLifecycle === resourceLifecycle
			) {
				try {
					await this.acceptSnapshotRead(failedChild, () => failedChild.client.state());
				} catch (snapshotError) {
					if (child.identityFailure)
						retainOwnership(
							[error, snapshotError],
							`Child prompt failed and its authenticated outcome could not be reconciled. Recovery bootstrap: ${configFile}`,
						);
				}
				const run = this.runs.get(input.runId);
				if (run?.child === child) {
					this.publish(run, {
						state: "failed",
						...(child.snapshot?.sessionFile && existsSync(child.snapshot.sessionFile)
							? { sessionFile: child.snapshot.sessionFile }
							: {}),
						error: error.message,
					});
					return { kind: "process", handle: input.runId };
				}
			}
			const alive = handle ? await launcher.alive(handle).catch(() => undefined) : undefined;
			const failure =
				error instanceof ChildProtocolError && error.code === "connect_timeout"
					? new Error(
							`Child control startup deadline expired (launcher=${launcher.kind}, alive=${String(alive)}). ${launcher.kind === "headless" ? `Inspect ${join(runDir, "child.log")}.` : `Native pane: ${handle?.paneId ?? "unavailable"}.`} Bootstrap: ${configFile}`,
							{ cause: error },
						)
					: error;
			if (handle) {
				try {
					if (child) await this.prepareChildTermination(child, false);
					await launcher.terminate(handle);
					if (child) await this.observeVerifiedProcessExit(child, "launcher-terminate");
				} catch (cleanupError) {
					retainOwnership(
						[failure, cleanupError],
						`Child launch failed; cleanup failed. Recovery bootstrap: ${configFile}`,
					);
				}
			}
			if (child) {
				try {
					await this.closeViewer(child);
				} catch (cleanupError) {
					retainOwnership([failure, cleanupError], "Child launch failed and viewer cleanup was not verified.");
				}
				const allocated = this.runs.get(input.runId);
				const ownsRun = allocated?.child === child;
				this.releaseChild(child);
				this.compactClosedChild(child);
				if (allocated && ownsRun) {
					this.attachedRuns.delete(allocated);
					this.runs.delete(input.runId);
				}
			} else {
				control?.cleanup();
			}
			await this.withPresentationLock(async () => {
				this.pendingChildren.delete(childId);
				await this.reconcilePresentationLocked();
			});
			throw failure;
		}
	}
	private createRun(runId: string, child: ChildConnection): RunConnection {
		const reservation = this.assigningRunIds.get(runId);
		if (this.runs.has(runId) || (reservation && reservation !== child))
			throw new ChildProtocolError("duplicate_run", "Run identity is already recorded by this backend.");
		const run: RunConnection = {
			runId,
			child,
			status: {
				state: "starting",
				...(child.snapshot?.sessionFile && existsSync(child.snapshot.sessionFile)
					? { sessionFile: child.snapshot.sessionFile }
					: {}),
			},
			listeners: new Set(),
		};
		this.runs.set(runId, run);
		this.attachedRuns.add(run);
		this.updateRun(run);
		return run;
	}
	private verifyChildPid(handle: LauncherHandle, snapshot: ChildState): void {
		if (handle.kind !== "tmux" && handle.pid !== snapshot.pid) {
			throw new ChildProtocolError(
				"identity_mismatch",
				"Authenticated child PID does not match its owned launcher process",
			);
		}
	}

	/** Count the complete RPC-to-acceptSnapshot interval; decoding alone is not observation. */
	private async acceptSnapshotRead(
		child: ChildConnection,
		read: () => Promise<ChildState>,
		cleanupOnly = false,
	): Promise<ChildState> {
		const observations = child.resourceObservations;
		if (observations?.producerFenced) {
			// Cleanup can authenticate retained ownership, never reopen admission or a positive index.
			if (!cleanupOnly || observations.finalIndex !== undefined)
				throw new ChildProtocolError("disconnected", "Child snapshot reads are fenced during index finality.");
			this.setRunIndexFault(observations, "observation-failed");
		}
		if (observations) observations.snapshotReadsInFlight += 1;
		try {
			const snapshot = await read();
			this.acceptSnapshot(child, snapshot);
			if (observations && observations.originalAuthenticatedPid === undefined)
				observations.originalAuthenticatedPid = snapshot.pid;
			return snapshot;
		} catch (error) {
			if (observations)
				this.setRunIndexFault(
					observations,
					observations.childObservationEstablished ? "observation-failed" : "launch-observation-gap",
				);
			throw error;
		} finally {
			if (observations) observations.snapshotReadsInFlight -= 1;
		}
	}

	private establishChildRunIndexFinality(child: ChildConnection): Promise<void> {
		const observations = child.resourceObservations;
		if (!observations) return Promise.resolve();
		if (observations.finalityPromise) return observations.finalityPromise;
		if (observations.finalityAttempted) return Promise.resolve();
		observations.finalityAttempted = true;
		const finality = (async () => {
			const receiver = child.quiesceReceiver;
			const method = child.quiesceRunIndex;
			const originalPid = observations.originalAuthenticatedPid;
			if (!receiver || !method || originalPid === undefined)
				throw new ChildProtocolError("run_index_unavailable", "Original child finality capability is unavailable.");
			const reply = await method.call(receiver);
			const receipt = parseChildRunIndexFinality(reply, observations.childId);
			if (receipt.pid !== originalPid)
				throw new ChildProtocolError(
					"identity_mismatch",
					"Child finality PID differs from the original authenticated peer.",
				);
			observations.childFinality = receipt;
			if (receipt.state !== "complete") {
				this.setRunIndexFault(observations, "observation-failed");
				return;
			}
			if (observations.lastObservedSeq < receipt.finalSeq) {
				this.setRunIndexFault(observations, "observation-failed");
				return;
			}
			if (receipt.runIds.some((runId) => !observations.expectedRunIds.has(runId))) {
				this.setRunIndexFault(observations, "ambiguous-association");
				return;
			}
			observations.childFinalityVerified = true;
		})().catch((error: unknown) => {
			this.setRunIndexFault(observations, "observation-failed");
			console.error(`Child run-index finality failed for child ${observations.childId}:`, error);
		});
		observations.finalityPromise = finality;
		return finality;
	}

	/** Best-effort launch cleanup may proceed fail-closed; normal disposal requires a fresh idle snapshot. */
	private async prepareChildTermination(child: ChildConnection, requireIdle: boolean): Promise<void> {
		const observations = child.resourceObservations;
		if (observations?.producerFenced) return;
		if (!observations) {
			this.fenceResourceProducer(child);
			return;
		}
		try {
			if (child.identityFailure) throw child.identityFailure;
			await this.acceptSnapshotRead(child, () => (child.connected ? child.client.state() : child.client.connect()));
			if (child.unlisten.length > 0) observations.childObservationEstablished = true;
			if (!child.connected || child.snapshot?.execution !== "idle") {
				this.setRunIndexFault(observations, "observation-failed");
				this.fenceResourceProducer(child);
				if (requireIdle) throw new Error("Cannot dispose a child without a fresh authenticated idle snapshot.");
				return;
			}
			this.fenceResourceProducer(child);
			await this.establishChildRunIndexFinality(child);
		} catch (error) {
			if (requireIdle) throw error;
			this.setRunIndexFault(
				observations,
				observations.childObservationEstablished ? "observation-failed" : "launch-observation-gap",
			);
			this.fenceResourceProducer(child);
		}
	}

	private acceptSnapshot(child: ChildConnection, snapshot: ChildState): void {
		if (child.processExited) throw new ChildProtocolError("disconnected", "Child process has exited.");
		if (child.identityFailure) throw child.identityFailure;
		try {
			this.verifyChildPid(child.launcherHandle, snapshot);
		} catch (error) {
			if (error instanceof ChildProtocolError && error.code === "identity_mismatch") {
				child.identityFailure = error;
				child.connected = false;
				void this.observeWorkerPolicy(child);
				this.unwatch(child);
				child.client.disconnect();
				for (const run of this.attachedRuns)
					if (run.child === child && !isSettled(run.status))
						this.publish(run, { state: "disconnected", detail: error.message });
			}
			throw error;
		}
		const observations = child.resourceObservations;
		if (observations && snapshot.seq > observations.lastObservedSeq)
			this.setRunIndexFault(
				observations,
				observations.childObservationEstablished ? "observation-failed" : "launch-observation-gap",
			);
		const previous = child.snapshot;
		if (!previous || snapshot.seq >= previous.seq) child.snapshot = snapshot;
		child.connected = true;
		for (const run of this.attachedRuns) if (run.child === child) this.updateRun(run);
		const current = child.snapshot;
		// Focus observers may read state again; unchanged or stale RPC replies must not retrigger them.
		if (current && !isDeepStrictEqual(previous, current))
			for (const listener of [...child.focusListeners]) listener(current);
	}
	private watchChild(child: ChildConnection): void {
		child.unlisten.push(
			child.client.subscribe((event: ChildEvent) => {
				const observations = child.resourceObservations;
				if (observations) {
					if (event.seq !== observations.lastObservedSeq + 1)
						this.setRunIndexFault(
							observations,
							observations.childObservationEstablished ? "observation-failed" : "launch-observation-gap",
						);
					observations.lastObservedSeq = Math.max(observations.lastObservedSeq, event.seq);
				}
				if (
					event.event === "mailbox_trace" &&
					child.bootstrap.traceMetadata &&
					!child.closed &&
					!child.detached &&
					!child.identityFailure
				) {
					const { direction, messageId } = event.payload;
					if ((direction === "sent" || direction === "received") && typeof messageId === "string") {
						try {
							child.causalTrace?.({
								event: direction === "sent" ? "message.sent" : "message.received",
								messageId,
								...(child.bootstrap.teammateName && child.bootstrap.membershipId
									? { workerName: child.bootstrap.teammateName, membershipId: child.bootstrap.membershipId }
									: {}),
							});
						} catch {
							/* Trace observers cannot alter native outcome/disposal. */
						}
					}
				}
				if (
					event.event === "mailbox_assignment" &&
					child.resourceObservations &&
					(typeof event.payload.runId !== "string" || event.payload.runId.length === 0)
				)
					this.fenceResourceObservations(
						child.resourceObservations,
						"Mailbox assignment has no valid run ID.",
						"ambiguous-association",
					);
				if (
					event.event === "mailbox_assignment" &&
					typeof event.payload.runId === "string" &&
					event.payload.runId.length > 0
				) {
					const assignment = { runId: event.payload.runId };
					if (child.resourceObservations) this.recordMailboxAssignment(child, assignment);
					else {
						if (!this.runs.has(assignment.runId)) this.createRun(assignment.runId, child);
						if (child.assignmentListeners.size === 0) child.pendingAssignments.push(assignment);
						else for (const listener of [...child.assignmentListeners]) listener(assignment);
					}
				}
				void this.refreshChild(child).catch((error: unknown) => {
					console.error("Native child pane reconciliation failed:", error);
				});
			}),
		);
		child.unlisten.push(
			child.client.subscribeConnection((connected) => {
				child.connected = connected;
				if (connected) return; // The connect caller accepts its authenticated snapshot.
				const state = child.resourceObservations;
				if (state && !state.producerFenced) this.setRunIndexFault(state, "observation-failed");
				void this.observeWorkerPolicy(child);
				for (const run of this.attachedRuns) if (run.child === child) this.updateRun(run);
				this.scheduleReconnect(child);
			}),
		);
	}
	private recordMailboxAssignment(child: ChildConnection, assignment: { runId: string }): void {
		const state = child.resourceObservations;
		if (!state) return;
		if (state.producerFenced) {
			this.fenceResourceObservations(
				state,
				`Mailbox run ID ${assignment.runId} arrived after child producers were fenced.`,
				"ambiguous-association",
			);
			return;
		}
		if (!isSafeCleanupId(assignment.runId)) {
			this.fenceResourceObservations(
				state,
				"Mailbox assignment has an invalid run ID; index completeness is fenced.",
				"ambiguous-association",
			);
			return;
		}
		const existingRun = this.runs.get(assignment.runId);
		if (existingRun) {
			if (this.runBelongsToChild(existingRun, state.childId)) return;
			this.fenceResourceObservations(
				state,
				`Mailbox run ID ${assignment.runId} is already associated with a different child.`,
				"ambiguous-association",
			);
			return;
		}
		const reservation = this.assigningRunIds.get(assignment.runId);
		if (
			this.pendingLaunches.has(assignment.runId) ||
			this.launchingRunIds.has(assignment.runId) ||
			(reservation && reservation !== child) ||
			this.hasConflictingResourceObservation(assignment.runId, state.childId)
		) {
			this.fenceResourceObservations(
				state,
				`Mailbox run ID ${assignment.runId} is reserved by another admission.`,
				"ambiguous-association",
			);
			return;
		}

		if (!this.rememberExpectedRunId(state, assignment.runId)) return;
		this.createRun(assignment.runId, child);
		const pending = state.pendingByRunId.get(assignment.runId);
		if (pending) {
			pending.notifyParent = true;
			return;
		}
		if (state.indexedRunIds.delete(assignment.runId)) {
			this.completeMailboxNotification(state, assignment.runId);
			return;
		}
		if (!this.enqueueResourceObservation(state, assignment.runId, "mailbox")) return;
		void this.startResourceObservationDrain(state).catch(() => undefined);
	}

	private runBelongsToChild(run: RunConnection, childId: string): boolean {
		return run.child?.bootstrap.childId === childId || run.history?.transcriptKey === childId;
	}

	private rememberExpectedRunId(state: ChildResourceObservationState, runId: string): boolean {
		if (state.expectedRunIds.has(runId)) return true;
		if (state.expectedRunIds.size >= PROJECT_CLEANUP_MAX_RUN_IDS) {
			this.fenceResourceObservations(
				state,
				`Expected run-index set exceeded ${PROJECT_CLEANUP_MAX_RUN_IDS} IDs.`,
				"run-id-capacity",
			);
			return false;
		}
		state.expectedRunIds.add(runId);
		return true;
	}

	private setRunIndexFault(state: ChildResourceObservationState, reason: CleanupRunIndexFailureReason): void {
		state.indexFault ??= reason;
	}

	private enqueueResourceObservation(
		state: ChildResourceObservationState,
		runId: string,
		source: "retained-assign" | "mailbox",
	): PendingResourceRunIndex | undefined {
		const existing = state.pendingByRunId.get(runId);
		if (existing) return existing;
		if (this.pendingResourceObservationCount(state) >= MAX_PENDING_RESOURCE_OBSERVATIONS) {
			state.overflowed = true;
			this.fenceResourceObservations(
				state,
				`Pending run-index metadata exceeded ${MAX_PENDING_RESOURCE_OBSERVATIONS} entries; completeness is fenced.`,
				"overflow",
			);
			return undefined;
		}
		const entry: PendingResourceRunIndex = { runId, source };
		state.pending.push(entry);
		state.pendingByRunId.set(runId, entry);
		return entry;
	}

	private pendingResourceObservationCount(state: ChildResourceObservationState): number {
		return state.pending.length + state.pendingNotifications.size + state.indexedRunIds.size;
	}

	private fenceResourceObservations(
		state: ChildResourceObservationState,
		message: string,
		reason: CleanupRunIndexFailureReason,
	): void {
		this.setRunIndexFault(state, reason);
		if (state.completenessFence) return;
		state.completenessFence = message;
		console.error(`Process resource observations fenced for child ${state.childId}: ${message}`);
	}

	private observeRetainedRunIndex(child: ChildConnection, runId: string): Promise<void> {
		const state = child.resourceObservations;
		if (!state) return Promise.resolve();
		if (state.completenessFence || state.producerFenced)
			return Promise.reject(new Error(`Process run-index admission is fenced for child ${state.childId}.`));
		if (!isSafeCleanupId(runId)) {
			this.setRunIndexFault(state, "observation-failed");
			return Promise.reject(new Error(`Process run-index ID is invalid for child ${state.childId}.`));
		}
		if (!this.rememberExpectedRunId(state, runId))
			return Promise.reject(new Error(`Process run-index metadata overflowed for child ${state.childId}.`));
		if (state.indexedRunIds.has(runId)) return Promise.resolve();
		let entry = state.pendingByRunId.get(runId);
		if (!entry) entry = this.enqueueResourceObservation(state, runId, "retained-assign");
		if (!entry) return Promise.reject(new Error(`Process run-index capacity exceeded for child ${state.childId}.`));
		if (!entry.completion || entry.completion.settled) {
			let resolve!: () => void;
			let reject!: (error: Error) => void;
			const promise = new Promise<void>((resolvePromise, rejectPromise) => {
				resolve = resolvePromise;
				reject = rejectPromise;
			});
			entry.completion = { promise, resolve, reject, settled: false };
		}
		void this.startResourceObservationDrain(state).catch(() => undefined);
		return entry.completion.promise;
	}

	private startResourceObservationDrain(state: ChildResourceObservationState): Promise<void> {
		if (state.drain) return state.drain;
		const drain = this.drainResourceObservationQueue(state);
		state.drain = drain;
		void drain.then(
			() => {
				if (state.drain !== drain) return;
				delete state.drain;
				if (state.pending.length > 0) void this.startResourceObservationDrain(state).catch(() => undefined);
			},
			() => {
				if (state.drain === drain) delete state.drain;
			},
		);
		return drain;
	}

	private async drainResourceObservationQueue(state: ChildResourceObservationState): Promise<void> {
		while (state.pending.length > 0) {
			const entry = state.pending[0];
			if (!entry) break;
			const event: ProcessResourceObservation = Object.freeze({
				kind: "run-index",
				runId: entry.runId,
				source: entry.source,
			});
			try {
				await state.observe.call(state.observerReceiver, state.context, event);
			} catch (error) {
				const detail = error instanceof Error ? error.message : String(error);
				const failure = new Error(`Process run-index observation failed for run ${entry.runId}: ${detail}`, {
					cause: error,
				});
				state.lastFailure = failure.message;
				this.setRunIndexFault(state, "observation-failed");
				for (const pending of state.pending) this.settleResourceObservation(pending, failure);
				console.error(
					`Process run-index observation failed for child ${state.childId}, run ${entry.runId}; event remains pending:`,
					error,
				);
				throw failure;
			}

			state.pending.shift();
			if (state.pendingByRunId.get(entry.runId) === entry) state.pendingByRunId.delete(entry.runId);
			const run = this.runs.get(entry.runId);
			if (entry.source === "retained-assign" && !run) state.indexedRunIds.add(entry.runId);
			if (entry.source === "mailbox" || entry.notifyParent) this.completeMailboxNotification(state, entry.runId);
			this.settleResourceObservation(entry);
			delete state.lastFailure;
		}
		this.maybeDiscardResourceObservationState(state);
	}

	private fenceResourceProducer(child: ChildConnection): void {
		if (child.resourceObservations) child.resourceObservations.producerFenced = true;
	}

	/** Capture only after a positive native-process verification; this terminal slot is outside the 4096 index ceiling. */
	private captureProcessExit(
		child: ChildConnection,
		proof: Extract<ProcessResourceObservation, { kind: "process-exited" }>["proof"],
	): ChildResourceObservationState | undefined {
		child.processExited = true;
		this.unwatch(child);
		child.connected = false;
		child.client.disconnect();
		const state = child.resourceObservations;
		if (!state) return undefined;
		state.producerFenced = true;
		if (state.launchInvoked && !state.childFinalityVerified) this.setRunIndexFault(state, "observation-failed");
		if (state.snapshotReadsInFlight > 0) this.setRunIndexFault(state, "observation-failed");
		if (!state.processExit) {
			state.processExit = {
				event: Object.freeze({ kind: "process-exited", proof, verifiedAt: Date.now() }),
				acknowledged: false,
			};
			// Stop authenticated event production before draining the metadata already received.
			this.unwatch(child);
		}
		return state;
	}

	private async drainPendingResourceObservations(state: ChildResourceObservationState): Promise<void> {
		do {
			await this.startResourceObservationDrain(state);
		} while (state.pending.length > 0 || state.drain);
	}

	private async drainResourceObservations(state: ChildResourceObservationState): Promise<void> {
		await this.drainPendingResourceObservations(state);
		if (state.completenessFence)
			throw new Error(
				`Process resource observation completeness is fenced for child ${state.childId}: ${state.completenessFence}`,
			);
	}

	private captureRunIndexClosure(state: ChildResourceObservationState): PendingRunIndexClosure | undefined {
		if (!state.lifecyclePrepared) return undefined;
		if (!state.producerFenced || state.pending.length > 0 || state.drain)
			throw new Error(`Process run-index closure is not drained for child ${state.childId}.`);
		if (state.launchInvoked && !state.childObservationEstablished)
			this.setRunIndexFault(state, "launch-observation-gap");
		if (state.launchInvoked && !state.childFinalityVerified) this.setRunIndexFault(state, "observation-failed");
		if (state.snapshotReadsInFlight > 0) this.setRunIndexFault(state, "observation-failed");
		if (!state.finalIndex) {
			const canComplete =
				state.indexFault === undefined &&
				state.completenessFence === undefined &&
				state.expectedRunIds.size <= PROJECT_CLEANUP_MAX_RUN_IDS &&
				state.expectedRunIds.has(state.context.runId) &&
				(!state.launchInvoked || state.childFinalityVerified === true);
			const closedAt = Date.now();
			const closure = canComplete
				? {
						state: "complete" as const,
						runIds: Object.freeze([...state.expectedRunIds].sort()),
						closedAt,
					}
				: {
						state: "incomplete" as const,
						reason: state.indexFault ?? "observation-failed",
						closedAt,
					};
			const producerProof =
				closure.state !== "complete"
					? undefined
					: state.launchInvoked
						? "child-quiesced-v1"
						: state.lifecyclePrepared
							? "never-launched-v1"
							: undefined;
			state.finalIndex = {
				event: Object.freeze({
					kind: "run-index-closed",
					closure: Object.freeze(closure),
					...(producerProof !== undefined ? { producerProof } : {}),
				}),
				acknowledged: false,
			};
		}
		return state.finalIndex;
	}

	private async acknowledgeRunIndexClosure(state: ChildResourceObservationState): Promise<void> {
		const pending = this.captureRunIndexClosure(state);
		if (!pending || pending.acknowledged) return;
		if (pending.acknowledgment) return pending.acknowledgment;
		const acknowledgment = (async () => {
			try {
				await state.observe.call(state.observerReceiver, state.context, pending.event);
			} catch (error) {
				const detail = error instanceof Error ? error.message : String(error);
				const failure = new Error(`Process run-index closure failed for child ${state.childId}: ${detail}`, {
					cause: error,
				});
				state.lastFailure = failure.message;
				console.error(
					`Process run-index closure failed for child ${state.childId}; captured closure remains pending:`,
					error,
				);
				throw failure;
			}
			pending.acknowledged = true;
			delete state.lastFailure;
		})();
		pending.acknowledgment = acknowledgment;
		try {
			await acknowledgment;
		} finally {
			if (pending.acknowledgment === acknowledgment) delete pending.acknowledgment;
		}
	}

	private async acknowledgeProcessExit(state: ChildResourceObservationState): Promise<void> {
		const pending = state.processExit;
		if (!pending || pending.acknowledged) return;
		if (pending.acknowledgment) return pending.acknowledgment;
		const acknowledgment = (async () => {
			await this.drainPendingResourceObservations(state);
			await this.acknowledgeRunIndexClosure(state);
			try {
				await state.observe.call(state.observerReceiver, state.context, pending.event);
			} catch (error) {
				const detail = error instanceof Error ? error.message : String(error);
				const failure = new Error(`Process process-exited observation failed for child ${state.childId}: ${detail}`, {
					cause: error,
				});
				state.lastFailure = failure.message;
				console.error(
					`Process process-exited observation failed for child ${state.childId}; verified fact remains pending:`,
					error,
				);
				throw failure;
			}
			pending.acknowledged = true;
			delete state.lastFailure;
		})();
		pending.acknowledgment = acknowledgment;
		try {
			await acknowledgment;
		} finally {
			if (pending.acknowledgment === acknowledgment) delete pending.acknowledgment;
		}
	}

	private async observeVerifiedProcessExit(
		child: ChildConnection,
		proof: Extract<ProcessResourceObservation, { kind: "process-exited" }>["proof"],
	): Promise<void> {
		const state = this.captureProcessExit(child, proof);
		const policy = child.workerPromptPolicy;
		if (policy?.producerClosed) {
			const usage = child.snapshot?.focus?.sessionUsage;
			// The last RPC snapshot cannot establish that no later provider/cache-warm usage was lost.
			const finalUsageVerified = false;
			try {
				await policy.producerClosed({
					childId: child.bootstrap.childId,
					runId: child.workerPromptPolicyRunId ?? "unknown",
					...(usage ? { usage: Object.freeze({ ...usage }) } : {}),
					finalUsageVerified,
				});
			} catch (error) {
				child.workerPromptPolicyFailure = error instanceof Error ? error : new Error(String(error));
			}
		}
		// Accounting loss is independent of whether the exit receipt can be durably acknowledged.
		if (state) await this.acknowledgeProcessExit(state);
	}

	private settleResourceObservation(entry: PendingResourceRunIndex, error?: Error): void {
		const completion = entry.completion;
		if (!completion || completion.settled) return;
		completion.settled = true;
		if (error) completion.reject(error);
		else completion.resolve();
	}

	private completeMailboxNotification(state: ChildResourceObservationState, runId: string): void {
		if (state.completenessFence) return;
		const run = this.runs.get(runId);
		if (!run || !this.runBelongsToChild(run, state.childId)) {
			this.fenceResourceObservations(
				state,
				`Indexed mailbox run ID ${runId} has no matching child association.`,
				"ambiguous-association",
			);
			return;
		}
		const child = this.children.get(state.childId);
		if (!child || child.assignmentListeners.size === 0) {
			if (!state.pendingNotifications.has(runId)) state.pendingNotifications.add(runId);
			return;
		}
		state.pendingNotifications.add(runId);
		this.deliverPendingResourceNotifications(state, [...child.assignmentListeners]);
	}

	private deliverPendingResourceNotifications(
		state: ChildResourceObservationState,
		listeners: readonly ((assignment: { runId: string }) => void)[],
	): void {
		if (listeners.length === 0 || state.completenessFence) return;
		for (const runId of [...state.pendingNotifications]) {
			let delivered = true;
			for (const listener of listeners) {
				try {
					listener({ runId });
				} catch (error) {
					delivered = false;
					console.error(`Process mailbox assignment notification failed for run ${runId}:`, error);
				}
			}
			// Listeners reconcile by run ID: a retry may repeat a previously accepted notification.
			if (delivered) state.pendingNotifications.delete(runId);
		}
		this.maybeDiscardResourceObservationState(state);
	}

	private maybeDiscardResourceObservationState(state: ChildResourceObservationState): void {
		if (
			state.closed &&
			state.pending.length === 0 &&
			state.pendingNotifications.size === 0 &&
			state.indexedRunIds.size === 0 &&
			(!state.finalIndex || state.finalIndex.acknowledged) &&
			(!state.indexFault || state.finalIndex?.acknowledged) &&
			(!state.completenessFence || state.finalIndex?.acknowledged)
		)
			this.resourceObservationStates.delete(state.childId);
	}

	private hasConflictingResourceObservation(runId: string, childId: string): boolean {
		for (const state of this.resourceObservationStates.values()) {
			if (
				state.childId !== childId &&
				(state.pendingByRunId.has(runId) || state.pendingNotifications.has(runId) || state.indexedRunIds.has(runId))
			)
				return true;
		}
		return false;
	}

	private hasPendingResourceObservation(runId: string): boolean {
		for (const state of this.resourceObservationStates.values()) {
			if (state.pendingByRunId.has(runId) || state.pendingNotifications.has(runId) || state.indexedRunIds.has(runId))
				return true;
		}
		return false;
	}

	private unwatch(child: ChildConnection): void {
		const state = child.resourceObservations;
		if (state?.launchInvoked && !state.childFinalityVerified) this.setRunIndexFault(state, "observation-failed");
		else if (state && !state.producerFenced && child.unlisten.length > 0)
			this.setRunIndexFault(state, "observation-failed");
		for (const off of child.unlisten.splice(0)) off();
		clearTimeout(child.reconnectTimer);
		delete child.reconnectTimer;
	}
	private releaseChild(child: ChildConnection): void {
		if (child.viewerHandle || child.pendingViewer)
			throw new Error("Cannot release a child with unresolved presentation resources.");
		if (child.resourceObservations && !child.resourceObservations.processExit?.acknowledged)
			throw new Error("Cannot release a child before its verified process-exit observation is acknowledged.");
		this.unwatch(child);
		child.client.disconnect();
		cleanupControlEndpointPath(child.bootstrap.socketPath, currentPlatform());
		child.closed = true;
	}

	/** Drop the closed connection graph only after its process receipt is resolved. */
	private compactClosedChild(child: ChildConnection): void {
		const childId = child.bootstrap.childId;
		if (child.resourceObservations && !child.resourceObservations.processExit?.acknowledged) return;
		if (
			child.launchCleanupPending ||
			child.viewerHandle ||
			child.pendingViewer ||
			this.pendingChildren.has(childId) ||
			[...this.pendingLaunches.values()].some((receipt) => receipt.childId === childId)
		)
			return;

		const snapshot = child.snapshot;
		const transcript = snapshot?.transcript;
		if (transcript) {
			this.closedTranscripts.delete(childId);
			this.closedTranscripts.set(childId, transcript);
			while (this.closedTranscripts.size > CLOSED_TRANSCRIPT_CACHE_LIMIT) {
				const oldest = this.closedTranscripts.keys().next().value as string | undefined;
				if (oldest === undefined) break;
				this.closedTranscripts.delete(oldest);
			}
		}
		const { transcript: _transcript, ...focusState } = snapshot ?? ({} as ChildState);
		const sessionFile = snapshot?.sessionFile ?? child.bootstrap.sessionFile;
		let nativeFile: ClosedChildHistory["nativeFile"];
		try {
			if (sessionFile) {
				const stats = statSync(sessionFile);
				if (stats.isFile()) nativeFile = { dev: stats.dev, ino: stats.ino, bytes: stats.size };
			}
		} catch {
			// Without a verified native boundary, only the bounded RPC cache can serve history.
		}
		const history: ClosedChildHistory = {
			transcriptKey: childId,
			...((snapshot?.sessionFile ?? child.bootstrap.sessionFile)
				? { sessionFile: snapshot?.sessionFile ?? child.bootstrap.sessionFile }
				: {}),
			cursor: transcript?.cursor ?? 0,
			transcriptTruncated: Boolean(transcript?.truncated || (transcript?.offset ?? 0) > 0),
			...(nativeFile ? { nativeFile } : {}),
			...(snapshot ? { focusState } : {}),
		};
		for (const run of this.attachedRuns) {
			if (run.child !== child) continue;
			run.history = history;
			delete run.child;
			run.listeners.clear();
			this.attachedRuns.delete(run);
		}
		child.focusListeners.clear();
		child.assignmentListeners.clear();
		child.presentationListeners.clear();
		child.pendingAssignments.length = 0;
		delete child.snapshot;
		this.children.delete(childId);
		if (child.resourceObservations) {
			child.resourceObservations.closed = true;
			this.maybeDiscardResourceObservationState(child.resourceObservations);
		}
	}

	private requireChild(run: RunConnection): ChildConnection {
		if (!run.child) throw new ChildProtocolError("disconnected", "Child process resources were released.");
		return run.child;
	}

	private historicalFocusState(history: ClosedChildHistory): ChildState | undefined {
		if (!history.focusState) return undefined;
		return {
			...history.focusState,
			transcript: {
				items: [],
				cursor: 0,
				offset: 0,
				truncated: history.transcriptTruncated,
			},
		};
	}

	private async readClosedTranscript(history: ClosedChildHistory): Promise<TranscriptSnapshot> {
		const cached = this.closedTranscripts.get(history.transcriptKey);
		if (cached) {
			this.closedTranscripts.delete(history.transcriptKey);
			this.closedTranscripts.set(history.transcriptKey, cached);
			return { ...cached, items: [...cached.items] };
		}
		if (history.cursor === 0 && !history.sessionFile) return { items: [], cursor: 0 };
		if (!history.sessionFile || !existsSync(history.sessionFile)) {
			throw new Error("Historical process transcript is unavailable because its native session file was collected.");
		}
		const native = history.nativeFile;
		const current = statSync(history.sessionFile);
		if (!native || current.dev !== native.dev || current.ino !== native.ino || current.size < native.bytes)
			throw new Error("Historical process transcript is unavailable because its native file identity changed.");
		const persisted = readTranscriptFileItems(history.sessionFile, native.bytes).slice(0, history.cursor);
		const items = persisted.slice(-256);
		if (history.cursor > 0 && items.length === 0) {
			throw new Error("Historical process transcript is unavailable in its native session file.");
		}
		const offset = Math.max(0, history.cursor - items.length);
		return {
			items,
			cursor: history.cursor,
			offset,
			truncated: history.transcriptTruncated || offset > 0 || persisted.length > items.length,
		};
	}

	private scheduleReconnect(child: ChildConnection): void {
		if (
			child.processExited ||
			child.detached ||
			child.closed ||
			child.identityFailure ||
			child.resourceObservations?.producerFenced ||
			child.reconnectTimer
		)
			return;
		child.reconnectTimer = setTimeout(() => {
			delete child.reconnectTimer;
			if (child.processExited || child.resourceObservations?.producerFenced) return;
			void this.acceptSnapshotRead(child, () => child.client.connect())
				.then(async () => {
					await this.refreshChild(child);
				})
				.catch(async () => {
					if (child.identityFailure || child.resourceObservations?.producerFenced) return;
					// Verified disappearance is an execution failure, never a successful result.
					const exited = await child.launcher.cleanupExited(child.launcherHandle).catch(() => false);
					if (exited) {
						const disposed = await this.completeProcessExit(child, "cleanup-exited");
						const exitProof = disposed ? { childExited: true as const } : { processExited: true as const };
						for (const run of this.attachedRuns)
							if (run.child === child)
								this.publish(
									run,
									isSettled(run.status)
										? { ...run.status, ...exitProof }
										: {
												state: "failed",
												outcomeUnavailable: true,
												...exitProof,
												error: "Child process exited before an RPC outcome was recovered.",
												detail: "Child process exited before an RPC outcome was recovered.",
											},
								);
						if (disposed) {
							this.releaseChild(child);
							this.compactClosedChild(child);
						}
						await this.reconcilePresentation();
						return;
					}
					this.scheduleReconnect(child);
				});
		}, 500);
		child.reconnectTimer.unref?.();
	}
	private async refreshChild(child: ChildConnection): Promise<void> {
		if (
			child.closed ||
			child.processExited ||
			child.detached ||
			child.resourceObservations?.producerFenced ||
			!child.connected
		)
			return;
		if (child.refreshing) {
			child.refreshAgain = true;
			return;
		}
		child.refreshing = true;
		try {
			do {
				child.refreshAgain = false;
				await this.acceptSnapshotRead(child, () => child.client.state());
			} while (child.refreshAgain && child.connected && !child.detached && !child.resourceObservations?.producerFenced);
		} catch {
			if (child.identityFailure) {
				await this.observeWorkerPolicy(child);
				return;
			}
			if (child.resourceObservations) this.setRunIndexFault(child.resourceObservations, "observation-failed");
			child.connected = false;
			for (const run of this.attachedRuns) if (run.child === child) this.updateRun(run);
			if (!child.resourceObservations?.producerFenced) this.scheduleReconnect(child);
		} finally {
			child.refreshing = false;
		}
		await this.observeWorkerPolicy(child);
		if (
			child.presentationLauncher &&
			!child.closed &&
			!child.identityFailure &&
			Boolean(child.viewerHandle) !==
				(this.presentationActive && this.livingChildCount() <= 6 && child.snapshot?.execution === "running")
		)
			await this.reconcilePresentation();
	}
	private updateRun(run: RunConnection): void {
		if (isSettled(run.status) || !run.child) return;
		const snapshot = run.child.snapshot;
		if (!snapshot) {
			this.publish(run, { state: "disconnected", detail: "Awaiting an authenticated child snapshot." });
			return;
		}
		const outcome = snapshot.lastOutcome?.runId === run.runId ? snapshot.lastOutcome : undefined;
		const ownsSnapshot = outcome !== undefined || snapshot.currentRunId === run.runId;
		const meta = {
			// Pi assigns a filename before its first persisted entry; rejected preflight has no resumable JSONL.
			...(snapshot.sessionFile && existsSync(snapshot.sessionFile) ? { sessionFile: snapshot.sessionFile } : {}),
			...(ownsSnapshot && snapshot.usage ? { usage: snapshot.usage } : {}),
			...(ownsSnapshot && snapshot.turns !== undefined ? { turns: snapshot.turns } : {}),
			...(ownsSnapshot && snapshot.toolUses !== undefined ? { toolUses: snapshot.toolUses } : {}),
		};
		if (outcome) {
			this.publish(run, {
				state: outcome.status,
				...meta,
				...(outcome.result !== undefined ? { result: outcome.result } : {}),
				...(outcome.resultFile !== undefined ? { resultFile: outcome.resultFile } : {}),
				...(outcome.resultTruncated !== undefined ? { resultTruncated: outcome.resultTruncated } : {}),
				...(outcome.resultOriginalLength !== undefined ? { resultOriginalLength: outcome.resultOriginalLength } : {}),
				...(outcome.error !== undefined ? { error: outcome.error } : {}),
			});
		} else if (!run.child.connected)
			this.publish(run, { state: "disconnected", ...meta, detail: "Child control connection lost; reconnecting." });
		else if (run.admissionUncertain && snapshot.currentRunId !== run.runId) {
			this.publish(run, {
				state: "failed",
				...meta,
				error: run.admissionError ?? "Child snapshot confirms the prompt was not admitted.",
			});
		} else {
			if (snapshot.currentRunId === run.runId) run.admissionUncertain = false;
			this.publish(run, {
				state: snapshot.currentRunId === run.runId && snapshot.execution === "running" ? "running" : "starting",
				...meta,
			});
		}
	}
	private publish(run: RunConnection, status: BackendStatus): void {
		const child = run.child;
		const selected = child?.snapshot?.focus?.model ?? run.history?.focusState?.focus?.model;
		const model = child?.bootstrap.model;
		const modelFallback = child?.modelFallback;
		const next: BackendStatus = {
			...(selected ? { model: `${selected.provider}/${selected.id}` } : model !== undefined ? { model } : {}),
			...(modelFallback !== undefined ? { modelFallback } : {}),
			...status,
		};
		const previous = run.status;
		const usageMatches =
			previous.usage === next.usage ||
			(previous.usage !== undefined &&
				next.usage !== undefined &&
				previous.usage.inputTokens === next.usage.inputTokens &&
				previous.usage.outputTokens === next.usage.outputTokens &&
				previous.usage.cacheReadTokens === next.usage.cacheReadTokens &&
				previous.usage.cacheWriteTokens === next.usage.cacheWriteTokens &&
				previous.usage.totalTokens === next.usage.totalTokens);
		if (
			previous.state === next.state &&
			previous.model === next.model &&
			previous.modelFallback === next.modelFallback &&
			previous.detail === next.detail &&
			previous.result === next.result &&
			previous.error === next.error &&
			previous.outcomeUnavailable === next.outcomeUnavailable &&
			previous.childExited === next.childExited &&
			previous.processExited === next.processExited &&
			previous.sessionFile === next.sessionFile &&
			previous.turns === next.turns &&
			previous.toolUses === next.toolUses &&
			usageMatches
		)
			return;
		run.status = next;
		for (const listener of [...run.listeners]) {
			try {
				listener({ ...run.status });
			} catch {
				/* One observer cannot disrupt child reconciliation. */
			}
		}
	}
	private requireRun(handle: AgentBackendHandle): RunConnection {
		const run = this.runs.get(handle.handle);
		if (handle.kind !== "process" || !run) throw new Error("Unknown process run handle.");
		return run;
	}
	async status(handle: AgentBackendHandle): Promise<BackendStatus> {
		if (this.pendingLaunches.has(handle.handle))
			return { state: "disconnected", detail: "Launch cleanup remains unverified." };
		const run = this.requireRun(handle);
		const child = run.child;
		if (!child) return { ...run.status };
		if (child.identityFailure || child.processExited) return { ...run.status };
		if (child.detached) {
			this.publish(run, { state: "disconnected", detail: "Child control was released." });
			return { ...run.status };
		}
		if (!child.connected && !child.detached && !child.closed) {
			try {
				await this.acceptSnapshotRead(child, () => child.client.connect());
			} catch (error) {
				if (!isSettled(run.status))
					this.publish(run, {
						state: "disconnected",
						detail: `Child reconnect failed: ${error instanceof Error ? error.message : String(error)}`,
					});
				if (!child.resourceObservations?.producerFenced) this.scheduleReconnect(child);
				return { ...run.status };
			}
		}
		await this.refreshChild(child);
		return { ...run.status };
	}
	subscribe(handle: AgentBackendHandle, listener: (status: BackendStatus) => void): () => void {
		if (this.pendingLaunches.has(handle.handle)) return () => {};
		const run = this.requireRun(handle);
		if (!run.child) return () => {};
		run.listeners.add(listener);
		return () => run.listeners.delete(listener);
	}
	async readFocusState(handle: AgentBackendHandle): Promise<ChildState | undefined> {
		const run = this.requireRun(handle);
		if (!run.child) return run.history ? this.historicalFocusState(run.history) : undefined;
		if (run.child.identityFailure) throw run.child.identityFailure;
		if (run.child.closed) return run.child.snapshot;
		if (run.child.connected) await this.refreshChild(run.child);
		return run.child.snapshot;
	}

	async controlFocus(handle: AgentBackendHandle, command: ChildControlCommand): Promise<ChildState> {
		const run = this.requireRun(handle);
		const child = this.requireChild(run);
		if (!child.connected && !child.closed && !child.detached) await this.status(handle);
		this.requireControl(child);
		const state = await this.acceptSnapshotRead(child, () => child.client.control(command));
		return child.snapshot ?? state;
	}

	subscribeFocus(handle: AgentBackendHandle, listener: (state: ChildState) => void): () => void {
		const run = this.requireRun(handle);
		if (!run.child) {
			const state = run.history && this.historicalFocusState(run.history);
			if (state) listener(state);
			return () => {};
		}
		const child = run.child;
		child.focusListeners.add(listener);
		if (child.snapshot) listener(child.snapshot);
		return () => child.focusListeners.delete(listener);
	}

	subscribeAssignments(handle: AgentBackendHandle, listener: (assignment: { runId: string }) => void): () => void {
		const run = this.requireRun(handle);
		const child = run.child;
		if (!child) {
			const state = run.history && this.resourceObservationStates.get(run.history.transcriptKey);
			if (state) this.deliverPendingResourceNotifications(state, [listener]);
			return () => {};
		}
		child.assignmentListeners.add(listener);
		for (const assignment of child.pendingAssignments.splice(0)) listener(assignment);
		if (child.resourceObservations)
			this.deliverPendingResourceNotifications(child.resourceObservations, [...child.assignmentListeners]);
		return () => child.assignmentListeners.delete(listener);
	}

	/** Retry serialized run-index writes only; an empty queue is not proof of index completeness or readiness. */
	async flushResourceObservations(childId: string): Promise<void> {
		const state = this.resourceObservationStates.get(childId);
		if (!state) return;
		await this.drainResourceObservations(state);
		const child = this.children.get(childId);
		if (child) this.deliverPendingResourceNotifications(state, [...child.assignmentListeners]);
		await this.acknowledgeProcessExit(state);
	}

	async admitAssignment(handle: AgentBackendHandle): Promise<void> {
		const run = this.requireRun(handle);
		const child = this.requireChild(run);
		this.requireControl(child);
		if (child.workerPromptPolicy) {
			await this.acceptSnapshotRead(child, () => child.client.state());
			this.requireControl(child);
			await this.admitWorkerPrompt(child, run.runId);
			this.requireControl(child);
			if (this.runs.get(run.runId) !== run || run.child !== child)
				throw new ChildProtocolError("disconnected", "Mailbox assignment is no longer attached to its child.");
		}
		await child.client.admitAssignment(run.runId);
	}

	async assign(
		handle: AgentBackendHandle,
		input: { runId: string; prompt: string; maxTurns?: number; graceTurns?: number },
	): Promise<AgentBackendHandle> {
		if (
			this.runs.has(input.runId) ||
			this.pendingLaunches.has(input.runId) ||
			this.launchingRunIds.has(input.runId) ||
			this.assigningRunIds.has(input.runId)
		)
			throw new ChildProtocolError("duplicate_run", "Run identity is already recorded by this backend.");
		const child = this.requireChild(this.requireRun(handle));
		if (this.hasConflictingResourceObservation(input.runId, child.bootstrap.childId))
			throw new ChildProtocolError("duplicate_run", "Run identity has a pending index for another child.");
		this.assigningRunIds.set(input.runId, child);
		try {
			if (!child.connected && !child.closed && !child.detached) await this.status(handle);
			this.requireControl(child);
			if (child.workerPromptPolicy) {
				await this.acceptSnapshotRead(child, () => child.client.state());
				this.requireControl(child);
				await this.admitWorkerPrompt(child, input.runId);
				this.requireControl(child);
				if (
					this.assigningRunIds.get(input.runId) !== child ||
					this.runs.has(input.runId) ||
					this.pendingLaunches.has(input.runId) ||
					this.launchingRunIds.has(input.runId)
				)
					throw new ChildProtocolError("duplicate_run", "Run identity is no longer reserved for child admission.");
			}
			const resourceObservations = child.resourceObservations;
			if (resourceObservations) {
				await this.observeRetainedRunIndex(child, input.runId);
				this.requireControl(child);
			}
			let run: RunConnection;
			try {
				run = this.createRun(input.runId, child);
				resourceObservations?.indexedRunIds.delete(input.runId);
			} catch (error) {
				const existing = this.runs.get(input.runId);
				if (resourceObservations && existing && this.runBelongsToChild(existing, child.bootstrap.childId))
					resourceObservations.indexedRunIds.delete(input.runId);
				throw error;
			}
			try {
				await child.client.prompt(input.runId, input.prompt, {
					...(input.maxTurns !== undefined ? { maxTurns: input.maxTurns } : {}),
					...(input.graceTurns !== undefined ? { graceTurns: input.graceTurns } : {}),
				});
			} catch (error) {
				// Once sent, reconcile this assignment's handle against native state;
				// never expose the previous run's handle as its admission receipt.
				run.admissionUncertain = true;
				run.admissionError = error instanceof Error ? error.message : String(error);
			}
			await this.refreshChild(child);
			return { kind: "process", handle: input.runId };
		} finally {
			this.assigningRunIds.delete(input.runId);
		}
	}

	private async observeWorkerPolicy(child: ChildConnection): Promise<void> {
		const policy = child.workerPromptPolicy;
		if (!policy?.observe || child.workerPromptPolicyFailure) return;
		const usage =
			child.connected && !child.closed && !child.identityFailure ? child.snapshot?.focus?.sessionUsage : undefined;
		try {
			await policy.observe({
				childId: child.bootstrap.childId,
				runId: child.workerPromptPolicyRunId ?? "unknown",
				...(usage ? { usage: Object.freeze({ ...usage }) } : {}),
			});
		} catch (error) {
			child.workerPromptPolicyFailure = error instanceof Error ? error : new Error(String(error));
		}
	}

	private async admitWorkerPrompt(child: ChildConnection, runId: string): Promise<void> {
		const policy = child.workerPromptPolicy;
		if (!policy) return;
		if (child.workerPromptPolicyFailure)
			throw new Error(`Native worker accounting is fail-closed: ${child.workerPromptPolicyFailure.message}`);
		const input = Object.freeze({
			childId: child.bootstrap.childId,
			runId,
			...(child.snapshot?.focus?.sessionUsage
				? { usage: Object.freeze({ ...child.snapshot.focus.sessionUsage }) }
				: {}),
		});
		try {
			await policy.observe?.(input);
		} catch (error) {
			child.workerPromptPolicyFailure = error instanceof Error ? error : new Error(String(error));
			throw error;
		}
		// A rejected admission is not an accounting transport failure; no prompt was attempted.
		await policy.admit(input);
		child.workerPromptPolicyRunId = runId;
	}

	private requireControl(child: ChildConnection): void {
		if (child.processExited) throw new ChildProtocolError("disconnected", "Child process has exited.");
		if (child.identityFailure) throw child.identityFailure;
		if (child.resourceObservations?.producerFenced)
			throw new ChildProtocolError("disconnected", "Child control is fenced while process exit is being reconciled.");
		if (child.closed || child.detached || !child.connected)
			throw new ChildProtocolError("disconnected", "Child control requires an authenticated connection");
	}
	async steer(handle: AgentBackendHandle, message: string): Promise<boolean> {
		const run = this.requireRun(handle);
		const child = this.requireChild(run);
		this.requireControl(child);
		await child.client.steer(run.runId, message);
		return true;
	}
	async stop(handle: AgentBackendHandle): Promise<boolean> {
		const run = this.requireRun(handle);
		const child = this.requireChild(run);
		this.requireControl(child);
		await child.client.abort(run.runId);
		await this.refreshChild(child);
		return true;
	}
	/**
	 * Budget-only hard stop for a child that ignored the cooperative abort.
	 * Entirely RPC-free on the identity path: a frozen child cannot answer, so
	 * ownership is proven from the cached authenticated bootstrap (childId,
	 * token, socketPath), the last authenticated snapshot PID and the owned
	 * launcher handle. Graceful terminate first; SIGKILL escalation when the
	 * owned group survives. Resolves only after a verified group exit —
	 * identity refusal or unverifiable termination throws (visible failure,
	 * retained receipt), never a fabricated outcome.
	 */
	async enforceTerminate(handle: AgentBackendHandle, graceMs: number): Promise<BackendStatus> {
		if (this.pendingLaunches.has(handle.handle)) {
			const neverLaunched = this.pendingLaunches.get(handle.handle)?.preChild?.observation?.kind === "never-launched";
			await this.dispose(handle);
			return {
				state: "failed",
				outcomeUnavailable: true,
				...(!neverLaunched ? { childExited: true as const } : {}),
				error: "Failed launch resources were cleaned up without a recovered execution outcome.",
			};
		}
		const run = this.requireRun(handle);
		const child = run.child;
		if (!child) return { ...run.status, childExited: true };
		if (child.processExited) {
			const disposed = await this.completeProcessExit(child);
			return this.finishEnforcedTermination(run, child, child.snapshot, disposed);
		}
		if (child.closed) return { ...run.status, childExited: true };
		// Cached-identity ownership gate — no RPC, no reconnect, no reattach.
		// The run→child mapping was authenticated at launch (bootstrap childId,
		// token+socketPath); the launcher handle must belong to that child, and a cached
		// authenticated snapshot must keep matching its PID.
		if (child.identityFailure) throw child.identityFailure;
		if (child.bootstrap.childId !== child.launcherHandle.childId) {
			throw new Error("Budget enforcement refused: launcher handle does not belong to the owned child identity.");
		}
		if (child.snapshot !== undefined) this.verifyChildPid(child.launcherHandle, child.snapshot);
		if (graceMs > 0 && !isSettled(run.status)) {
			const deadline = Date.now() + graceMs;
			while (Date.now() < deadline && !isSettled(run.status)) {
				if (child.connected) {
					try {
						await this.refreshChild(child);
					} catch {
						// A frozen child cannot refresh; keep the bounded wait honest.
					}
				}
				if (isSettled(run.status)) break;
				await enforcementDelay(100);
			}
			if (isSettled(run.status)) return { ...run.status };
		}
		const snapshot = child.snapshot;
		this.fenceResourceProducer(child);
		let proof: "launcher-terminate" | "force-kill" = "launcher-terminate";
		try {
			await child.launcher.terminate(child.launcherHandle);
		} catch (terminateError) {
			if (!child.launcher.forceKill) {
				throw new Error(
					`Budget enforcement failed: graceful termination was not confirmed and this launcher has no forced kill: ${
						terminateError instanceof Error ? terminateError.message : String(terminateError)
					}`,
				);
			}
			// The group survived SIGTERM (e.g. SIGSTOP-frozen): escalate while the
			// identity is still the verified owned one.
			await child.launcher.forceKill(child.launcherHandle);
			proof = "force-kill";
		}
		const disposed = await this.completeProcessExit(child, proof);
		return this.finishEnforcedTermination(run, child, snapshot, disposed);
	}

	/** Physical exit is a fact even when the original acknowledgment or viewer cleanup remains pending. */
	private async completeProcessExit(
		child: ChildConnection,
		proof?: Extract<ProcessResourceObservation, { kind: "process-exited" }>["proof"],
	): Promise<boolean> {
		if (proof === undefined && !child.processExited)
			throw new Error("Process exit completion requires original verified exit proof.");
		let acknowledged = false;
		try {
			if (proof !== undefined) await this.observeVerifiedProcessExit(child, proof);
			else if (child.resourceObservations) await this.acknowledgeProcessExit(child.resourceObservations);
			acknowledged = true;
		} catch {
			console.error("Verified worker exit acknowledgment remains pending; original receipt retained.");
		}
		let viewerCleaned = false;
		try {
			await this.closeViewer(child);
			viewerCleaned = true;
		} catch {
			this.reportPresentationFailure(child);
		}
		return acknowledged && viewerCleaned;
	}

	private async finishEnforcedTermination(
		run: RunConnection,
		child: ChildConnection,
		snapshot: ChildState | undefined,
		disposed: boolean,
	): Promise<BackendStatus> {
		const exitProof = disposed ? { childExited: true as const } : { processExited: true as const };
		// The owned process group is gone: sibling runs sharing this child lost
		// their resource; publish the verified-loss outcome only after its receipt is acknowledged.
		for (const other of this.attachedRuns) {
			if (other !== run && other.child === child) {
				this.publish(
					other,
					isSettled(other.status)
						? { ...other.status, ...exitProof }
						: {
								state: "failed",
								outcomeUnavailable: true,
								...exitProof,
								error: "Owned child process group was terminated by budget enforcement.",
							},
				);
			}
		}
		const status: BackendStatus = isSettled(run.status)
			? { ...run.status, ...exitProof }
			: {
					state: "stopped",
					...exitProof,
					...(snapshot?.sessionFile && existsSync(snapshot.sessionFile) ? { sessionFile: snapshot.sessionFile } : {}),
					...(snapshot?.usage ? { usage: { ...snapshot.usage } } : {}),
					...(snapshot?.turns !== undefined ? { turns: snapshot.turns } : {}),
					...(snapshot?.toolUses !== undefined ? { toolUses: snapshot.toolUses } : {}),
					detail: "budget enforcement: owned child process group terminated after ignoring the cooperative abort",
				};
		if (!disposed) status.detail = "Owned worker exited; resource cleanup remains unverified.";
		this.publish(run, status);
		if (disposed) {
			this.releaseChild(child);
			this.compactClosedChild(child);
		}
		await this.reconcilePresentation();
		return status;
	}
	async resume(input: AgentResumeInput): Promise<AgentBackendHandle> {
		const bootstrapFile = join(dirname(input.sessionFile), "bootstrap.json");
		if (!existsSync(bootstrapFile))
			throw new Error("Cannot resume a child without its persisted invocation bootstrap.");
		const bootstrap = JSON.parse(readFileSync(bootstrapFile, "utf8")) as ChildBootstrap;
		return this.launchChild(
			{
				runId: input.runId,
				type: "resumed",
				description: "Resumed agent",
				prompt: input.prompt,
				cwd: input.cwd,
				configCwd: bootstrap.configCwd,
				systemPrompt: bootstrap.systemPrompt,
				promptMode: bootstrap.promptMode,
				background: input.background,
				...(bootstrap.instructions !== undefined ? { instructions: bootstrap.instructions } : {}),
				...(input.model !== undefined ? { model: input.model } : {}),
				...(input.modelFallback !== undefined ? { modelFallback: input.modelFallback } : {}),
				...(bootstrap.thinking !== undefined ? { thinking: bootstrap.thinking } : {}),
				...(bootstrap.tools !== undefined
					? {
							tools: input.team
								? bootstrap.tools
								: bootstrap.tools.filter((tool) => !TEAM_COORDINATION_TOOLS.includes(tool)),
						}
					: {}),
				...(bootstrap.maxTurns !== undefined ? { maxTurns: bootstrap.maxTurns } : {}),
				...(bootstrap.graceTurns !== undefined ? { graceTurns: bootstrap.graceTurns } : {}),
				...(input.team !== undefined ? { team: input.team } : {}),
			},
			input.sessionFile,
		);
	}
	async readTranscript(handle: AgentBackendHandle): Promise<TranscriptSnapshot> {
		const run = this.requireRun(handle);
		if (!run.child) {
			if (!run.history) throw new Error("Historical process transcript is unavailable.");
			return this.readClosedTranscript(run.history);
		}
		const transcript = run.child.snapshot?.transcript;
		return transcript ? { ...transcript, items: [...transcript.items] } : { items: [], cursor: 0 };
	}
	/** Forget disposed history only after its caller has handed off required output. No filesystem deletion. */
	forgetRuns(runIds: readonly string[]): number {
		const ids = new Set(runIds);
		for (const id of ids)
			if (this.pendingLaunches.has(id) || this.runs.get(id)?.child || this.hasPendingResourceObservation(id))
				throw new Error("Cannot forget attached or unresolved process resources.");
		let removed = 0;
		for (const id of ids) if (this.runs.delete(id)) removed++;
		const retainedKeys = new Set<string>();
		for (const run of this.runs.values()) if (run.history) retainedKeys.add(run.history.transcriptKey);
		for (const key of this.closedTranscripts.keys()) if (!retainedKeys.has(key)) this.closedTranscripts.delete(key);
		return removed;
	}

	hasViewer(handle: AgentBackendHandle): boolean {
		if (this.pendingLaunches.has(handle.handle)) return false;
		return Boolean(this.requireRun(handle).child?.viewerHandle);
	}
	subscribePresentation(handle: AgentBackendHandle, listener: (available: boolean) => void): () => void {
		const child = this.requireRun(handle).child;
		if (!child) {
			listener(false);
			return () => {};
		}
		child.presentationListeners.add(listener);
		listener(Boolean(child.viewerHandle));
		return () => child.presentationListeners.delete(listener);
	}
	async attach(handle: AgentBackendHandle): Promise<boolean> {
		if (this.pendingLaunches.has(handle.handle)) return false;
		const child = this.requireRun(handle).child;
		if (!child || child.closed) return false;
		if (child.identityFailure) throw child.identityFailure;
		if (!child.viewerHandle || !child.presentationLauncher?.attach) return false;
		await child.presentationLauncher.attach(child.viewerHandle);
		return true;
	}
	detach(handle: AgentBackendHandle): void {
		if (this.pendingLaunches.has(handle.handle)) return;
		const child = this.requireRun(handle).child;
		if (!child) return;
		child.detached = true;
		child.connected = false;
		this.unwatch(child);
		child.client.disconnect();
	}

	private async disposePreChild(runId: string, pending: PendingPreChildCleanup): Promise<void> {
		if (pending.cleanup) return pending.cleanup;
		const cleanup = (async () => {
			const metadata = pending.receipt.preChild;
			if (!metadata) throw new Error("Pre-child recovery metadata is missing.");
			if (!metadata.observation) {
				let proof: "launcher-terminate" | "cleanup-exited" = "launcher-terminate";
				if (!pending.nativeHandle && pending.recoveryHandle) {
					// Error receipts may be partial. Only the launcher's explicit recovery port upgrades them.
					const recovered = await pending.launcher.recoverForCleanup?.(pending.recoveryHandle).catch(() => undefined);
					if (recovered && recovered.childId === metadata.context.childId && recovered.kind === pending.launcher.kind) {
						pending.nativeHandle = recovered;
						pending.receipt.launcher = recovered;
					} else {
						if (!(await pending.launcher.cleanupExited(pending.recoveryHandle).catch(() => false)))
							throw new Error("Invoked launch has no verified native cleanup identity.");
						proof = "cleanup-exited";
					}
				}
				if (pending.nativeHandle) {
					try {
						await pending.launcher.terminate(pending.nativeHandle);
					} catch (error) {
						if (!(await pending.launcher.cleanupExited(pending.nativeHandle).catch(() => false))) throw error;
						proof = "cleanup-exited";
					}
				} else if (proof !== "cleanup-exited") {
					throw new Error("Invoked launch has no verified native cleanup identity.");
				}
				metadata.observation = Object.freeze({ kind: "process-exited", proof, verifiedAt: Date.now() });
			}

			const state = pending.observations;
			if (state) {
				state.producerFenced = true;
				await this.drainPendingResourceObservations(state);
				await this.acknowledgeRunIndexClosure(state);
			}
			if (!pending.acknowledged) {
				if (state) await state.observe.call(state.observerReceiver, state.context, metadata.observation);
				pending.acknowledged = true;
			}
			pending.cleanupControl?.();
			await this.withPresentationLock(async () => {
				this.pendingChildren.delete(metadata.context.childId);
				await this.reconcilePresentationLocked();
			});
			this.preChildCleanups.delete(runId);
			this.pendingLaunches.delete(runId);
		})();
		pending.cleanup = cleanup;
		try {
			await cleanup;
		} finally {
			if (pending.cleanup === cleanup) delete pending.cleanup;
		}
	}

	private async disposeLiveLaunchChild(child: ChildConnection): Promise<void> {
		const observations = child.resourceObservations;
		if (child.processExited) {
			if (observations) await this.acknowledgeProcessExit(observations);
			return;
		}
		if (!child.connected) {
			try {
				await this.acceptSnapshotRead(child, () => child.client.connect(), true);
			} catch (error) {
				if (child.identityFailure) throw child.identityFailure;
				if (!(await child.launcher.cleanupExited(child.launcherHandle).catch(() => false))) throw error;
				await this.observeVerifiedProcessExit(child, "cleanup-exited");
				return;
			}
		}
		await this.prepareChildTermination(child, false);
		try {
			await child.launcher.terminate(child.launcherHandle);
		} catch (error) {
			if (!(await child.launcher.cleanupExited(child.launcherHandle).catch(() => false))) throw error;
			await this.observeVerifiedProcessExit(child, "cleanup-exited");
			return;
		}
		await this.observeVerifiedProcessExit(child, "launcher-terminate");
	}
	async dispose(handle: AgentBackendHandle): Promise<void> {
		const preChild = this.preChildCleanups.get(handle.handle);
		if (preChild) return this.disposePreChild(handle.handle, preChild);
		const pending = this.pendingLaunches.get(handle.handle);
		if (pending) {
			const child = this.children.get(pending.childId);
			if (child) {
				await this.disposeLiveLaunchChild(child);
				await this.closeViewer(child);
			} else if (!(await this.disposePersisted(pending))) {
				throw new Error("Launch cleanup remains unverified; process receipt retained.");
			}
			this.pendingLaunches.delete(handle.handle);
			if (child) {
				delete child.launchCleanupPending;
				this.releaseChild(child);
				this.compactClosedChild(child);
			}
			this.children.delete(pending.childId);
			const run = this.runs.get(handle.handle);
			if (run) this.attachedRuns.delete(run);
			this.runs.delete(handle.handle);
			this.pendingChildren.delete(pending.childId);
			await this.reconcilePresentation();
			return;
		}
		const child = this.requireRun(handle).child;
		if (!child) return;
		if (child.processExited) {
			if (child.resourceObservations) await this.acknowledgeProcessExit(child.resourceObservations);
			await this.closeViewer(child);
			this.releaseChild(child);
			this.compactClosedChild(child);
			await this.reconcilePresentation();
			return;
		}
		if (child.closed) {
			this.compactClosedChild(child);
			return;
		}
		if (child.identityFailure) throw child.identityFailure;
		if (!child.connected) {
			try {
				await this.acceptSnapshotRead(child, () => child.client.connect(), true);
			} catch (error) {
				if (child.identityFailure) throw child.identityFailure;
				if (await child.launcher.cleanupExited(child.launcherHandle)) {
					await this.observeVerifiedProcessExit(child, "cleanup-exited");
					await this.closeViewer(child);
					this.releaseChild(child);
					this.compactClosedChild(child);
					await this.reconcilePresentation();
					return;
				}
				throw error;
			}
		}
		await this.refreshChild(child);
		if (!child.connected || !child.snapshot) {
			if (child.identityFailure) throw child.identityFailure;
			if (await child.launcher.cleanupExited(child.launcherHandle)) {
				await this.observeVerifiedProcessExit(child, "cleanup-exited");
				await this.closeViewer(child);
				this.releaseChild(child);
				this.compactClosedChild(child);
				await this.reconcilePresentation();
				return;
			}
			throw new Error("Cannot dispose a child without an authenticated current snapshot.");
		}
		if (child.snapshot.execution !== "idle")
			throw new Error("Cannot dispose a child while its native process is running another run.");
		// Fence admission only after a fresh idle snapshot; this barrier covers allocation, not active work.
		try {
			await this.prepareChildTermination(child, true);
		} catch (error) {
			if (child.identityFailure) throw child.identityFailure;
			if (!(await child.launcher.cleanupExited(child.launcherHandle).catch(() => false))) throw error;
			await this.observeVerifiedProcessExit(child, "cleanup-exited");
			await this.closeViewer(child);
			this.releaseChild(child);
			this.compactClosedChild(child);
			await this.reconcilePresentation();
			return;
		}
		await child.launcher.terminate(child.launcherHandle);
		await this.observeVerifiedProcessExit(child, "launcher-terminate");
		await this.closeViewer(child);
		this.releaseChild(child);
		this.compactClosedChild(child);
		await this.reconcilePresentation();
	}
	serializeHandle(handle: AgentBackendHandle, sessionFile?: string): SerializableBackendHandle | undefined {
		const pending = this.pendingLaunches.get(handle.handle);
		if (pending) {
			const preChild = this.preChildCleanups.get(handle.handle);
			// Preserve legacy cold OS cleanup when there is no observer to acknowledge and a real native receipt exists.
			if (preChild?.nativeHandle && !preChild.observations) {
				const serialized = structuredClone(pending);
				delete serialized.preChild;
				return serialized;
			}
			return pending.preChild ? structuredClone(pending) : pending;
		}
		const child = this.runs.get(handle.handle)?.child;
		if (!child || child.closed) return undefined;
		const viewer = child.viewerHandle ?? child.pendingViewer?.handle;
		return {
			kind: "process",
			childId: child.bootstrap.childId,
			socketPath: child.bootstrap.socketPath,
			token: child.bootstrap.token,
			runDir: child.runDir,
			launcher: child.launcherHandle,
			...(viewer ? { viewer } : {}),
			...(sessionFile ? { sessionFile } : {}),
		};
	}
	async disposePersisted(serialized: SerializableBackendHandle): Promise<boolean> {
		// JSON never establishes control-flow proof or reconstructs an original observer/lease.
		if (serialized.kind !== "process") return false;
		const preChild = serialized.preChild;
		if (
			preChild !== undefined &&
			(preChild?.version !== 1 || preChild.launchInvoked !== true || preChild.observationRequired !== false)
		)
			return false;
		const launcher = this.launchers.find((candidate) => candidate.kind === serialized.launcher.kind);
		if (!launcher) return false;
		const bootstrapFile = join(serialized.runDir, "bootstrap.json");
		if (!existsSync(bootstrapFile)) return false;
		const bootstrap = JSON.parse(readFileSync(bootstrapFile, "utf8")) as ChildBootstrap;
		if (
			serialized.launcher.childId !== serialized.childId ||
			bootstrap.childId !== serialized.childId ||
			bootstrap.token !== serialized.token ||
			bootstrap.socketPath !== serialized.socketPath ||
			(serialized.viewer !== undefined &&
				(serialized.viewer.childId !== `${serialized.childId}-viewer` ||
					(serialized.viewer.kind !== "herdr" && serialized.viewer.kind !== "tmux")))
		)
			return false;
		launcher.restore?.(serialized.launcher);
		const viewerLauncher = serialized.viewer
			? this.launchers.find((candidate) => candidate.kind === serialized.viewer?.kind)
			: undefined;
		if (serialized.viewer && !viewerLauncher) return false;
		if (serialized.viewer) viewerLauncher?.restore?.(serialized.viewer);
		// Recovery is read-only: undefined permits exit proof, never signaling.
		// A partial observer-free receipt permits fresh OS exit proof only, never cold signaling.
		const nativeHandle = preChild
			? undefined
			: launcher.recoverForCleanup
				? await launcher.recoverForCleanup(serialized.launcher).catch(() => undefined)
				: serialized.launcher;

		let viewerCleaned = serialized.viewer === undefined;
		const cleanupViewer = async (): Promise<boolean> => {
			if (viewerCleaned) return true;
			if (!serialized.viewer || !viewerLauncher) return false;
			// A cold receipt has no original live-handle provenance. Recovery is mandatory before signaling.
			const recovered = await viewerLauncher.recoverForCleanup?.(serialized.viewer).catch(() => undefined);
			const viewerHandle =
				recovered?.kind === viewerLauncher.kind && recovered.childId === `${serialized.childId}-viewer`
					? recovered
					: undefined;
			if (viewerHandle) {
				try {
					await viewerLauncher.terminate(viewerHandle);
					viewerCleaned = true;
					return true;
				} catch {
					// Retain the original receipt unless exit can independently be proven.
				}
			}
			viewerCleaned = await viewerLauncher.cleanupExited(viewerHandle ?? serialized.viewer).catch(() => false);
			return viewerCleaned;
		};
		const client = new ChildRpcClient({
			socketPath: serialized.socketPath,
			childId: serialized.childId,
			token: serialized.token,
			connectTimeoutMs: this.options.connectTimeoutMs ?? 2000,
		});
		try {
			const snapshot = await client.connect();
			// Even failed read-only recovery must not bypass a reachable authenticated PID mismatch.
			if (nativeHandle || serialized.launcher.pid !== undefined)
				this.verifyChildPid(nativeHandle ?? serialized.launcher, snapshot);
			if (!nativeHandle) throw new Error("Launcher cleanup identity could not be recovered.");
			await launcher.terminate(nativeHandle);
			if (!(await cleanupViewer())) return false;
			cleanupControlEndpointPath(serialized.socketPath, currentPlatform());
			return true;
		} catch (error) {
			if (error instanceof ChildProtocolError && error.code === "identity_mismatch") throw error;
			if (!(await launcher.cleanupExited(nativeHandle ?? serialized.launcher))) return false;
			if (!(await cleanupViewer())) return false;
			cleanupControlEndpointPath(serialized.socketPath, currentPlatform());
			return true;
		} finally {
			client.disconnect();
		}
	}
}
function isSettled(status: BackendStatus): boolean {
	return (
		status.state === "completed" ||
		status.state === "stopped" ||
		status.state === "failed" ||
		status.state === "timeout"
	);
}

function enforcementDelay(ms: number): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	const timer = setTimeout(resolve, ms);
	// Bounded enforcement wait only; never holds the parent process open.
	timer.unref();
	return promise;
}
