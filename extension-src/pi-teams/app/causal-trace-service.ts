// Bounded, metadata-only trace queue. Persistence is injected by the host; failures are reported, never hidden.

import {
	type CausalTraceRecordV1,
	createCausalTraceRecord,
	DEFAULT_CAUSAL_TRACE_MAX_BYTES_PER_SESSION,
	DEFAULT_CAUSAL_TRACE_MAX_RECORDS_PER_SESSION,
	MAX_CAUSAL_TRACE_PENDING_RECORDS,
	MAX_CAUSAL_TRACE_RECORD_BYTES,
	validateCausalTraceId,
} from "../domain/causal-trace.js";

export interface CausalTraceStorageLimits {
	maxBytes: number;
	maxRecords: number;
}

export interface CausalTraceSinkUsage {
	bytes: number;
	records: number;
	lastSequence: number;
}

export type CausalTraceSinkAppendResult =
	| { status: "written"; usage: CausalTraceSinkUsage }
	| { status: "dropped"; reason: "byte_limit" | "record_limit" | "record_too_large" | "sequence_conflict" };

/** One session-owned append destination. Implementations must serialize append and enforce the passed limits. */
export interface CausalTraceSink {
	prepare(): Promise<CausalTraceSinkUsage>;
	append(record: CausalTraceRecordV1, limits: CausalTraceStorageLimits): Promise<CausalTraceSinkAppendResult>;
	flush(): Promise<void>;
	dispose(): Promise<void>;
}

export interface CausalTraceServiceOptions {
	sessionId: string;
	sink: CausalTraceSink;
	now?: () => number;
	maxBytesPerSession?: number;
	maxRecordsPerSession?: number;
	maxPendingRecords?: number;
}

export type CausalTraceDropReason =
	| "invalid_metadata"
	| "disposed"
	| "buffer_full"
	| "byte_limit"
	| "record_limit"
	| "sink_failure";

export type CausalTraceAppendResult =
	| { status: "written"; sequence: number }
	| { status: "dropped"; reason: CausalTraceDropReason };

export interface CausalTraceDropCounters {
	invalidMetadata: number;
	disposed: number;
	bufferFull: number;
	byteLimit: number;
	recordLimit: number;
	sinkFailure: number;
}

export interface CausalTraceServiceSnapshot {
	version: 1;
	disposed: boolean;
	pending: number;
	bytes: number;
	records: number;
	accepted: number;
	written: number;
	dropped: CausalTraceDropCounters;
	flushFailures: number;
	disposeFailures: number;
}

type QueueEntry = {
	metadata: CausalTraceRecordV1;
	resolve: (result: CausalTraceAppendResult) => void;
};

function boundedLimit(value: number | undefined, fallback: number, maximum: number): number {
	const limit = value ?? fallback;
	if (!Number.isSafeInteger(limit) || limit < 1 || limit > maximum) throw new RangeError("Invalid causal trace limit");
	return limit;
}

function increment(value: number): number {
	return value < Number.MAX_SAFE_INTEGER ? value + 1 : value;
}

function emptyDrops(): CausalTraceDropCounters {
	return { invalidMetadata: 0, disposed: 0, bufferFull: 0, byteLimit: 0, recordLimit: 0, sinkFailure: 0 };
}

/** Serializes accepted records in call order and bounds all pending metadata. */
export class CausalTraceService {
	private readonly sessionId: string;
	private readonly sink: CausalTraceSink;
	private readonly now: () => number;
	private readonly limits: CausalTraceStorageLimits;
	private readonly maxPendingRecords: number;
	private readonly queue: QueueEntry[] = [];
	private readonly drops = emptyDrops();
	private prepared = false;
	private prepareFailed = false;
	private disposed = false;
	private disposePromise: Promise<CausalTraceServiceSnapshot> | undefined;
	private drainPromise: Promise<void> | undefined;
	private pending = 0;
	private bytes = 0;
	private records = 0;
	private nextSequence = 1;
	private accepted = 0;
	private written = 0;
	private flushFailures = 0;
	private disposeFailures = 0;

	constructor(options: CausalTraceServiceOptions) {
		this.sessionId = validateCausalTraceId(options.sessionId);
		this.sink = options.sink;
		this.now = options.now ?? (() => Date.now());
		this.limits = {
			maxBytes: boundedLimit(
				options.maxBytesPerSession,
				DEFAULT_CAUSAL_TRACE_MAX_BYTES_PER_SESSION,
				DEFAULT_CAUSAL_TRACE_MAX_BYTES_PER_SESSION,
			),
			maxRecords: boundedLimit(
				options.maxRecordsPerSession,
				DEFAULT_CAUSAL_TRACE_MAX_RECORDS_PER_SESSION,
				DEFAULT_CAUSAL_TRACE_MAX_RECORDS_PER_SESSION,
			),
		};
		this.maxPendingRecords = boundedLimit(
			options.maxPendingRecords,
			MAX_CAUSAL_TRACE_PENDING_RECORDS,
			MAX_CAUSAL_TRACE_PENDING_RECORDS,
		);
	}

	/** Queue one allowlisted event. Invalid data and sink failures are bounded statuses, not thrown errors. */
	append(input: unknown): Promise<CausalTraceAppendResult> {
		if (this.disposed) return Promise.resolve(this.drop("disposed"));
		let metadata: CausalTraceRecordV1;
		try {
			const timestamp = this.now();
			metadata = createCausalTraceRecord(input, { sessionId: this.sessionId, sequence: 1, timestamp });
		} catch {
			return Promise.resolve(this.drop("invalid_metadata"));
		}
		if (this.pending >= this.maxPendingRecords) return Promise.resolve(this.drop("buffer_full"));

		this.pending++;
		this.accepted = increment(this.accepted);
		return new Promise((resolve) => {
			this.queue.push({ metadata, resolve });
			this.scheduleDrain();
		});
	}

	/** Wait for records accepted before this call and ask the sink to flush them. */
	async flush(): Promise<CausalTraceServiceSnapshot> {
		while (this.drainPromise) await this.drainPromise;
		try {
			await this.sink.flush();
		} catch {
			this.flushFailures = increment(this.flushFailures);
		}
		return this.snapshot();
	}

	/** Stop admission, drain and flush accepted records, then release the sink. Safe to call more than once. */
	dispose(): Promise<CausalTraceServiceSnapshot> {
		if (this.disposePromise) return this.disposePromise.then(() => this.snapshot());
		this.disposed = true;
		this.disposePromise = (async () => {
			await this.flush();
			try {
				await this.sink.dispose();
			} catch {
				this.disposeFailures = increment(this.disposeFailures);
			}
			return this.snapshot();
		})();
		return this.disposePromise;
	}

	snapshot(): CausalTraceServiceSnapshot {
		return {
			version: 1,
			disposed: this.disposed,
			pending: this.pending,
			bytes: this.bytes,
			records: this.records,
			accepted: this.accepted,
			written: this.written,
			dropped: { ...this.drops },
			flushFailures: this.flushFailures,
			disposeFailures: this.disposeFailures,
		};
	}

	private drop(reason: CausalTraceDropReason): CausalTraceAppendResult {
		switch (reason) {
			case "invalid_metadata":
				this.drops.invalidMetadata = increment(this.drops.invalidMetadata);
				break;
			case "disposed":
				this.drops.disposed = increment(this.drops.disposed);
				break;
			case "buffer_full":
				this.drops.bufferFull = increment(this.drops.bufferFull);
				break;
			case "byte_limit":
				this.drops.byteLimit = increment(this.drops.byteLimit);
				break;
			case "record_limit":
				this.drops.recordLimit = increment(this.drops.recordLimit);
				break;
			case "sink_failure":
				this.drops.sinkFailure = increment(this.drops.sinkFailure);
				break;
		}
		return { status: "dropped", reason };
	}

	private scheduleDrain(): void {
		if (this.drainPromise) return;
		const drain = this.drain();
		this.drainPromise = drain;
		void drain.finally(() => {
			if (this.drainPromise === drain) this.drainPromise = undefined;
			if (this.queue.length > 0) this.scheduleDrain();
		});
	}

	private async drain(): Promise<void> {
		if (!this.prepared) {
			this.prepared = true;
			try {
				const usage = await this.sink.prepare();
				if (
					!Number.isSafeInteger(usage.bytes) ||
					usage.bytes < 0 ||
					!Number.isSafeInteger(usage.records) ||
					usage.records < 0 ||
					!Number.isSafeInteger(usage.lastSequence) ||
					usage.lastSequence < 0
				)
					throw new Error("Invalid trace sink state");
				this.bytes = usage.bytes;
				this.records = usage.records;
				this.nextSequence = usage.lastSequence + 1;
				if (!Number.isSafeInteger(this.nextSequence)) throw new Error("Invalid trace sequence");
			} catch {
				this.prepareFailed = true;
			}
		}

		while (this.queue.length > 0) {
			const entry = this.queue.shift();
			if (!entry) continue;
			let result: CausalTraceAppendResult;
			try {
				if (this.prepareFailed) {
					result = this.drop("sink_failure");
				} else if (this.records >= this.limits.maxRecords) {
					result = this.drop("record_limit");
				} else {
					const record = createCausalTraceRecord(entry.metadata, {
						sessionId: this.sessionId,
						sequence: this.nextSequence++,
						timestamp: entry.metadata.timestamp,
					});
					const lineBytes = Buffer.byteLength(`${JSON.stringify(record)}\n`, "utf8");
					if (lineBytes > MAX_CAUSAL_TRACE_RECORD_BYTES || this.bytes + lineBytes > this.limits.maxBytes) {
						result = this.drop("byte_limit");
					} else {
						const appended = await this.sink.append(record, this.limits);
						if (appended.status === "dropped") {
							result = this.drop(
								appended.reason === "record_limit"
									? "record_limit"
									: appended.reason === "byte_limit" || appended.reason === "record_too_large"
										? "byte_limit"
										: "sink_failure",
							);
						} else if (
							!Number.isSafeInteger(appended.usage.bytes) ||
							appended.usage.bytes < this.bytes + lineBytes ||
							!Number.isSafeInteger(appended.usage.records) ||
							appended.usage.records <= this.records ||
							appended.usage.records > this.limits.maxRecords ||
							!Number.isSafeInteger(appended.usage.lastSequence) ||
							appended.usage.lastSequence < record.sequence ||
							appended.usage.bytes > this.limits.maxBytes
						) {
							result = this.drop("sink_failure");
						} else {
							this.bytes = appended.usage.bytes;
							this.records = appended.usage.records;
							this.written = increment(this.written);
							result = { status: "written", sequence: record.sequence };
						}
					}
				}
			} catch {
				result = this.drop("sink_failure");
			}
			this.pending--;
			entry.resolve(result);
		}
	}
}
