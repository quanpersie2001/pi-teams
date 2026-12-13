import { isDeepStrictEqual } from "node:util";
import type { WorkerPromptPolicy } from "../domain/backend.js";
import type { ChildSessionUsage } from "../domain/child-protocol.js";
import {
	MAX_RESOURCE_BUDGET_SOURCES,
	type ResourceBudgetLimits,
	type ResourceBudgetSnapshot,
	type ResourceUsageSnapshot,
	validateResourceBudgetLimits,
	validateResourceBudgetSnapshot,
} from "../domain/resource-budget.js";
import { ResourceBudgetService } from "./resource-budget-service.js";

const CHECKPOINT_VERSION = 1 as const;

export class ResourceBudgetAdmissionDeniedError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ResourceBudgetAdmissionDeniedError";
	}
}

export interface SessionResourceBudgetProducer {
	sourceId: string;
	producerId: string;
	kind: "lead" | "worker";
	closed: boolean;
}

export interface SessionResourceBudgetCheckpoint {
	version: typeof CHECKPOINT_VERSION;
	snapshot: ResourceBudgetSnapshot;
	producers: SessionResourceBudgetProducer[];
}

export interface SessionResourceBudgetStore {
	load(): SessionResourceBudgetCheckpoint | undefined;
	persist(checkpoint: SessionResourceBudgetCheckpoint): void;
}

export interface SessionResourceBudgetOptions {
	limits: ResourceBudgetLimits;
	store: SessionResourceBudgetStore;
	getLeadUsage(): Promise<ChildSessionUsage | undefined>;
	assertWritable(): void;
	onStop(runIds: readonly string[]): void;
	now?: () => number;
}

export interface SessionResourceBudgetPort {
	readonly enabled: boolean;
	reserveRun(runId: string): Promise<void>;
	reserveRunNow(runId: string): void;
	markRunSettled(runId: string): void;
	observeLead(): Promise<void>;
	flushAndClose(): Promise<void>;
	freezeAdmissions(): void;
	assertWritable(): void;
}

function hasUsageCap(limits: ResourceBudgetLimits): boolean {
	return limits.maxTokens > 0 || limits.maxCost > 0;
}

function isNativeSourceId(value: unknown): value is string {
	return typeof value === "string" && /^native:[\da-f]{64}$/.test(value);
}

function usageSnapshot(usage: ChildSessionUsage): ResourceUsageSnapshot {
	return {
		inputTokens: usage.inputTokens,
		outputTokens: usage.outputTokens,
		cacheReadTokens: usage.cacheReadTokens,
		cacheWriteTokens: usage.cacheWriteTokens,
		...(usage.cost !== undefined ? { cost: usage.cost } : {}),
	};
}

export function validateSessionResourceBudgetCheckpoint(value: unknown): SessionResourceBudgetCheckpoint {
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new TypeError("resource budget checkpoint must be an object");
	const checkpoint = value as Record<string, unknown>;
	if (
		Object.keys(checkpoint).sort().join(",") !== "producers,snapshot,version" ||
		checkpoint.version !== CHECKPOINT_VERSION ||
		!Array.isArray(checkpoint.producers) ||
		checkpoint.producers.length > MAX_RESOURCE_BUDGET_SOURCES
	)
		throw new TypeError("resource budget checkpoint is opaque or unsupported");
	const snapshot = validateResourceBudgetSnapshot(checkpoint.snapshot);
	if (!isDeepStrictEqual(ResourceBudgetService.restore(snapshot).snapshot(), checkpoint.snapshot))
		throw new TypeError("resource budget snapshot contains unsupported metadata");
	const producerIds = new Set<string>();
	const producers = checkpoint.producers.map((value): SessionResourceBudgetProducer => {
		if (!value || typeof value !== "object" || Array.isArray(value))
			throw new TypeError("resource budget producer checkpoint is invalid");
		const producer = value as Record<string, unknown>;
		if (
			Object.keys(producer).sort().join(",") !== "closed,kind,producerId,sourceId" ||
			!isNativeSourceId(producer.sourceId) ||
			typeof producer.producerId !== "string" ||
			producer.producerId.length === 0 ||
			producer.producerId.length > 256 ||
			(producer.kind !== "lead" && producer.kind !== "worker") ||
			typeof producer.closed !== "boolean" ||
			producerIds.has(producer.sourceId)
		)
			throw new TypeError("resource budget producer checkpoint is invalid");
		producerIds.add(producer.sourceId);
		return {
			sourceId: producer.sourceId,
			producerId: producer.producerId,
			kind: producer.kind,
			closed: producer.closed,
		};
	});
	if (snapshot.sources.length !== producers.length || snapshot.sources.some((source) => !producerIds.has(source.id)))
		throw new TypeError("resource budget checkpoint has an unbound usage source");
	return { version: CHECKPOINT_VERSION, snapshot, producers };
}

/** One frozen ledger and its lightweight native-source ownership map for an SDK session. */
export class SessionResourceBudget implements SessionResourceBudgetPort {
	readonly enabled: boolean;
	readonly workerPromptPolicy: WorkerPromptPolicy;
	private readonly limits: ResourceBudgetLimits;
	private readonly store: SessionResourceBudgetStore;
	private readonly getLeadUsage: () => Promise<ChildSessionUsage | undefined>;
	private readonly assertAuthority: () => void;
	private readonly onStop: (runIds: readonly string[]) => void;
	private readonly now: () => number;
	private readonly producers = new Map<string, SessionResourceBudgetProducer>();
	private service: ResourceBudgetService;
	private tail: Promise<void> = Promise.resolve();
	private failure: Error | undefined;
	private closed = false;
	private closing = false;
	private wallTimer: NodeJS.Timeout | undefined;

	constructor(options: SessionResourceBudgetOptions) {
		this.store = options.store;
		this.getLeadUsage = options.getLeadUsage;
		this.assertAuthority = options.assertWritable;
		this.onStop = options.onStop;
		this.now = options.now ?? (() => Date.now());
		this.assertAuthority();
		const restored = options.store.load();
		if (restored) {
			const checkpoint = validateSessionResourceBudgetCheckpoint(restored);
			this.service = ResourceBudgetService.restore(checkpoint.snapshot, { now: this.now });
			this.lastCheckpoint = checkpoint;
			for (const producer of checkpoint.producers) this.producers.set(producer.sourceId, producer);
			if (
				checkpoint.producers.some((producer) => !producer.closed) ||
				checkpoint.snapshot.runs.some((run) => run.active)
			)
				this.markCoverageUnknown();
		} else
			this.service = new ResourceBudgetService({ limits: validateResourceBudgetLimits(options.limits), now: this.now });
		this.limits = { ...this.service.currentLimits };
		this.enabled = Object.values(this.limits).some((value) => value > 0);
		this.workerPromptPolicy = {
			disableCacheWarming: hasUsageCap(this.limits),
			admit: (input) => this.enqueue(() => this.admitWorker(input.childId, input.runId, input.usage)),
			observe: (input) => {
				if (this.closed) return Promise.resolve();
				this.noteWorkerUncertainty(input.childId, input.usage);
				return this.enqueue(() => this.observeWorker(input.childId, input.runId, input.usage));
			},
			producerClosed: (input) => {
				if (this.closed) return Promise.resolve();
				if (!input.finalUsageVerified) this.noteWorkerUncertainty(input.childId, undefined);
				return this.enqueue(() =>
					this.closeWorkerProducer(input.childId, input.runId, input.usage, input.finalUsageVerified),
				);
			},
		};
		if (this.enabled) {
			this.persistChanged();
			this.armWallTimer();
		}
	}

	assertWritable(): void {
		this.assertAuthority();
		if (this.closed) throw new Error("Native resource budget scope is closed.");
		if (this.failure) throw new Error(`Native resource budget is fail-closed: ${this.failure.message}`);
	}

	reserveRun(runId: string): Promise<void> {
		if (!this.enabled) return Promise.resolve();
		return this.enqueue(async () => {
			await this.refreshLead();
			this.reserveRunNow(runId);
		});
	}

	/** Synchronous mailbox allocation; the pre-prompt gate still refreshes all accounting. */
	reserveRunNow(runId: string): void {
		if (!this.enabled) return;
		this.assertWritable();
		if (this.closing) throw new ResourceBudgetAdmissionDeniedError("Native budget admissions are frozen.");
		try {
			const result = this.service.reserveRun(runId);
			if (!result.admitted) {
				this.requestStops(result.decision.stopRunIds);
				throw new ResourceBudgetAdmissionDeniedError(
					`Native resource budget denied admission: ${result.decision.blockedBy.join(", ")}`,
				);
			}
			if (result.duplicate) throw new ResourceBudgetAdmissionDeniedError("Native budget run ID was already allocated.");
			this.persistChanged();
		} catch (error) {
			if (!(error instanceof ResourceBudgetAdmissionDeniedError)) this.latch(error);
			throw error;
		}
	}

	status() {
		return { ...this.service.decision(), limits: { ...this.limits } };
	}

	markRunSettled(runId: string): void {
		if (!this.enabled) return;
		void this.enqueue(() => {
			this.service.markRunSettled(runId);
			this.persistChanged();
		}).catch((error: unknown) => this.latch(error));
	}

	observeLead(): Promise<void> {
		if (!this.enabled || this.closed || this.closing || !hasUsageCap(this.limits)) return Promise.resolve();
		return this.enqueue(async () => {
			await this.refreshLead();
		});
	}

	freezeAdmissions(): void {
		this.closing = true;
		clearTimeout(this.wallTimer);
		this.wallTimer = undefined;
	}

	async flushAndClose(): Promise<void> {
		if (!this.enabled || this.closed) return;
		this.freezeAdmissions();
		await this.tail;
		this.assertAuthority();
		// Explicit teardown may retry durability; accounting faults themselves remain sticky.
		this.failure = undefined;
		await this.enqueue(async () => {
			try {
				await this.refreshLead();
			} catch {
				this.markCoverageUnknown();
			}
			this.assertWritable();
			// App calls this only after manager teardown positively disposed all children.
			for (const [sourceId, producer] of this.producers) {
				if (producer.kind === "worker" && !producer.closed) this.markCoverageUnknown();
				this.producers.set(sourceId, { ...producer, closed: true });
			}
			for (const run of this.service.snapshot().runs) this.service.markRunSettled(run.id);
			this.persistChanged();
			this.closed = true;
		});
	}

	private enqueue<T>(operation: () => Promise<T> | T): Promise<T> {
		const pending = this.tail.then(async () => {
			this.assertWritable();
			return operation();
		});
		this.tail = pending.then(
			() => undefined,
			(error: unknown) => {
				if (!(error instanceof ResourceBudgetAdmissionDeniedError)) this.latch(error);
			},
		);
		return pending;
	}

	private async refreshLead(): Promise<void> {
		if (!hasUsageCap(this.limits)) return;
		this.assertWritable();
		let usage: ChildSessionUsage | undefined;
		try {
			usage = await this.getLeadUsage();
		} catch (error) {
			this.markCoverageUnknown();
			this.persistChanged();
			this.applyDecision();
			throw error;
		}
		this.assertWritable();
		if (!usage || !isNativeSourceId(usage.sourceId)) {
			this.markCoverageUnknown();
			this.persistChanged();
			this.applyDecision();
			throw new Error("Native lead usage source is unavailable.");
		}
		try {
			this.observeUsage("lead", "lead", usage);
		} catch (error) {
			this.persistChanged();
			this.applyDecision();
			throw error;
		}
		this.applyDecision();
		this.persistChanged();
	}

	private async admitWorker(
		childId: string,
		runId: string,
		usage: Readonly<ChildSessionUsage> | undefined,
	): Promise<void> {
		await this.refreshLead();
		this.assertWritable();
		if (this.closing) throw new ResourceBudgetAdmissionDeniedError("Native budget admissions are frozen.");
		if (hasUsageCap(this.limits)) {
			if (usage?.cacheWarmingDisabled !== true)
				throw new Error("Native worker background billing policy is unavailable.");
			if (!usage || !isNativeSourceId(usage.sourceId)) {
				this.markCoverageUnknown();
				this.persistChanged();
				this.applyDecision();
				throw new Error("Native worker usage source is unavailable.");
			}
			this.observeUsage("worker", childId, usage);
		}
		const decision = this.service.decision();
		this.persistChanged();
		this.requestStops(decision.stopRunIds);
		const reserved = this.service.snapshot().runs.some((run) => run.id === runId && run.active);
		const blocked = decision.blockedBy.filter((reason) => reason !== "max_runs");
		if (!reserved || blocked.length > 0)
			throw new ResourceBudgetAdmissionDeniedError(
				`Native resource budget denied prompt: ${!reserved ? "unreserved run" : blocked.join(", ")}`,
			);
	}

	private noteWorkerUncertainty(childId: string, usage: Readonly<ChildSessionUsage> | undefined): void {
		if (!hasUsageCap(this.limits)) return;
		const bySource = usage?.sourceId ? this.producers.get(usage.sourceId) : undefined;
		const producer =
			bySource?.producerId === childId && !bySource.closed
				? bySource
				: [...this.producers.values()].find(
						(row) => row.kind === "worker" && row.producerId === childId && !row.closed,
					);
		if (!producer) return; // A late retired producer cannot invalidate its replacement.
		if (
			!usage ||
			usage.sourceId !== producer.sourceId ||
			usage.cacheWarmingDisabled !== true ||
			(this.limits.maxTokens > 0 && usage.tokensComplete !== true) ||
			(this.limits.maxCost > 0 && usage.cost === undefined)
		) {
			this.assertAuthority();
			this.markCoverageUnknown();
		}
	}

	private async observeWorker(
		childId: string,
		_runId: string,
		usage: Readonly<ChildSessionUsage> | undefined,
	): Promise<void> {
		if (!hasUsageCap(this.limits)) return;
		this.assertWritable();
		if (usage?.cacheWarmingDisabled !== true) {
			this.markCoverageUnknown();
			this.persistChanged();
			this.applyDecision();
			throw new Error("Native worker background billing policy is unavailable.");
		}
		if (!usage || !isNativeSourceId(usage.sourceId)) {
			this.markCoverageUnknown();
			this.persistChanged();
			this.applyDecision();
			return;
		}
		const existing = this.producers.get(usage.sourceId);
		if (existing && (existing.closed || existing.producerId !== childId)) return;
		try {
			this.observeUsage("worker", childId, usage);
		} catch (error) {
			this.persistChanged();
			this.applyDecision();
			throw error;
		}
		this.applyDecision();
		this.persistChanged();
	}

	private async closeWorkerProducer(
		childId: string,
		_runId: string,
		usage: Readonly<ChildSessionUsage> | undefined,
		finalUsageVerified: boolean,
	): Promise<void> {
		if (!hasUsageCap(this.limits)) return;
		this.assertWritable();
		if (!usage || !isNativeSourceId(usage.sourceId)) {
			this.markCoverageUnknown();
			this.persistChanged();
			this.applyDecision();
			return;
		}
		const producer = this.producers.get(usage.sourceId);
		if (producer?.kind !== "worker" || producer.producerId !== childId || producer.closed) return;
		if (finalUsageVerified) this.observeUsage("worker", childId, usage);
		else this.markCoverageUnknown();
		this.producers.set(usage.sourceId, { ...producer, closed: true });
		this.applyDecision();
		this.persistChanged();
	}

	private observeUsage(kind: "lead" | "worker", producerId: string, usage: ChildSessionUsage): void {
		if (!isNativeSourceId(usage.sourceId)) throw new Error("Native usage source ID is invalid.");
		if (this.limits.maxTokens > 0 && usage.tokensComplete !== true) {
			this.markCoverageUnknown();
			throw new Error("Native token accounting is incomplete.");
		}
		if (this.limits.maxCost > 0 && usage.cost === undefined) {
			this.markCoverageUnknown();
			throw new Error("Native cost accounting is unavailable.");
		}
		const sourceId = usage.sourceId;
		if (
			kind === "lead" &&
			[...this.producers.values()].some((producer) => producer.kind === "lead" && producer.sourceId !== sourceId)
		) {
			this.markCoverageUnknown();
			throw new Error("Native lead ledger identity changed during its budget scope.");
		}
		const prior = this.producers.get(sourceId);
		if (
			kind === "worker" &&
			!prior &&
			[...this.producers.values()].some((row) => row.kind === "worker" && row.producerId === producerId && !row.closed)
		) {
			this.markCoverageUnknown();
			throw new Error("Native worker ledger identity changed while its producer remained live.");
		}
		if (kind === "worker" && prior?.kind === "lead") {
			this.markCoverageUnknown();
			throw new Error("Native worker source aliases the lead session ledger.");
		}
		if (prior && !prior.closed && prior.producerId !== producerId) {
			this.markCoverageUnknown();
			throw new Error("Native usage source already has a live producer.");
		}

		const before = this.service.snapshot();
		this.service.setUsageCoverageComplete({
			tokens: this.limits.maxTokens > 0 ? true : before.coverage.tokens,
			cost: this.limits.maxCost > 0 ? true : before.coverage.cost,
		});
		if (!before.sources.some((source) => source.id === sourceId)) {
			this.service.baselineUsageSource(sourceId, usageSnapshot(usage));
		} else {
			const applied = this.service.recordUsageSnapshot(sourceId, usageSnapshot(usage));
			if (!applied.applied) throw new Error("Native usage counter decreased; accounting is unknown.");
			if (prior?.closed && kind === "worker") this.service.baselineUsageSource(sourceId, usageSnapshot(usage));
		}
		this.producers.set(sourceId, { sourceId, producerId, kind, closed: false });
	}

	private markCoverageUnknown(): void {
		this.service.setUsageCoverageComplete({ tokens: false, cost: false });
	}

	private applyDecision(): void {
		const decision = this.service.decision();
		this.requestStops(decision.stopRunIds);
	}

	private requestStops(runIds: readonly string[]): void {
		if (runIds.length === 0 && this.service.decision().blockedBy.every((reason) => reason === "max_runs")) return;
		try {
			this.assertAuthority();
			this.onStop([...runIds]);
		} catch (error) {
			this.latch(error);
		}
	}

	private persistChanged(): void {
		this.assertWritable();
		const snapshot = this.service.snapshot();
		const checkpoint = validateSessionResourceBudgetCheckpoint({
			version: CHECKPOINT_VERSION,
			snapshot,
			producers: [...this.producers.values()].map((producer) => ({ ...producer })),
		});
		if (!isDeepStrictEqual(checkpoint, this.lastCheckpoint)) {
			this.store.persist(checkpoint);
			this.lastCheckpoint = checkpoint;
		}
		this.assertWritable();
	}

	private lastCheckpoint: SessionResourceBudgetCheckpoint | undefined;

	private latch(error: unknown): void {
		if (this.failure) return;
		this.failure = error instanceof Error ? error : new Error(String(error));
		this.markCoverageUnknown();
		clearTimeout(this.wallTimer);
		this.wallTimer = undefined;
		try {
			this.assertAuthority();
			this.onStop(
				this.service
					.snapshot()
					.runs.filter((run) => run.active)
					.map((run) => run.id),
			);
		} catch {
			// The manager remains admission-fenced even if stop notification fails.
		}
	}

	private armWallTimer(): void {
		if (this.limits.maxWallSeconds <= 0) return;
		const remaining = this.service.sessionStartedAt + this.limits.maxWallSeconds * 1_000 - this.now();
		const timer = setTimeout(
			() => {
				if (this.closed) return;
				this.enqueue(() => {
					this.applyDecision();
					this.persistChanged();
					if (this.now() < this.service.sessionStartedAt + this.limits.maxWallSeconds * 1_000) this.armWallTimer();
				}).catch((error: unknown) => this.latch(error));
			},
			Math.max(0, Math.min(remaining, 2_147_000_000)),
		);
		timer.unref?.();
		this.wallTimer = timer;
	}
}
