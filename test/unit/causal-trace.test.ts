import { describe, expect, it } from "vitest";
import {
	CausalTraceService,
	type CausalTraceSink,
	type CausalTraceSinkAppendResult,
	type CausalTraceSinkUsage,
	type CausalTraceStorageLimits,
} from "../../extension-src/pi-teams/app/causal-trace-service.js";
import type { CausalTraceRecordV1 } from "../../extension-src/pi-teams/domain/causal-trace.js";

class MemoryTraceSink implements CausalTraceSink {
	readonly records: CausalTraceRecordV1[] = [];
	usage: CausalTraceSinkUsage = { bytes: 0, records: 0, lastSequence: 0 };
	appendGate: Promise<void> | undefined;
	failAppend = false;
	failFlush = false;
	failDispose = false;

	async prepare(): Promise<CausalTraceSinkUsage> {
		return { ...this.usage };
	}

	async append(record: CausalTraceRecordV1, limits: CausalTraceStorageLimits): Promise<CausalTraceSinkAppendResult> {
		if (this.appendGate) await this.appendGate;
		if (this.failAppend) throw new Error("do not reveal this error");
		const bytes = Buffer.byteLength(`${JSON.stringify(record)}\n`, "utf8");
		if (this.usage.records >= limits.maxRecords) return { status: "dropped", reason: "record_limit" };
		if (this.usage.bytes + bytes > limits.maxBytes) return { status: "dropped", reason: "byte_limit" };
		this.records.push(record);
		this.usage = {
			bytes: this.usage.bytes + bytes,
			records: this.usage.records + 1,
			lastSequence: record.sequence,
		};
		return { status: "written", usage: { ...this.usage } };
	}

	async flush(): Promise<void> {
		if (this.failFlush) throw new Error("flush secret");
	}

	async dispose(): Promise<void> {
		if (this.failDispose) throw new Error("dispose secret");
	}
}

function runEvent(runId = "run-1") {
	return { event: "run.queued", runId } as const;
}

describe("CausalTraceService", () => {
	it("persists only allowlisted bounded metadata, never arbitrary payloads or text", async () => {
		const sink = new MemoryTraceSink();
		const service = new CausalTraceService({ sessionId: "session-1", sink, now: () => 100 });
		const unknown = {
			event: "message.received",
			messageId: "message-1",
			messageText: "private message text",
			prompt: "private prompt",
			taskDescription: "private task description",
			acceptanceCriteria: ["private criteria"],
			result: { body: "private result" },
			error: { body: "private error" },
			transcript: ["private transcript"],
			providerPayload: { token: "private provider payload" },
			bootstrapSecret: "private bootstrap secret",
			teamKey: "private hmac bootstrap secret",
			hmac: "private hmac value",
			rawProviderPayload: { response: "private provider response" },
			absolutePath: "/Users/private/path",
			payload: Object.defineProperty({}, "secret", {
				get: () => {
					throw new Error("getter must not run");
				},
			}),
		};
		expect(await service.append(unknown)).toEqual({ status: "written", sequence: 1 });
		const serialized = JSON.stringify(sink.records);
		for (const forbidden of [
			"private message text",
			"private prompt",
			"private task description",
			"private criteria",
			"private result",
			"private error",
			"private transcript",
			"private provider payload",
			"private bootstrap secret",
			"private hmac bootstrap secret",
			"private hmac value",
			"private provider response",
			"/Users/private/path",
		])
			expect(serialized).not.toContain(forbidden);
		expect(sink.records[0]).toEqual({
			version: 1,
			sequence: 1,
			timestamp: 100,
			sessionId: "session-1",
			event: "message.received",
			messageId: "message-1",
		});
	});

	it("records versioned task, run, worker-incarnation and artifact correlation fields", async () => {
		const sink = new MemoryTraceSink();
		const service = new CausalTraceService({ sessionId: "session-1", sink, now: () => 9876 });
		expect(
			await service.append({
				event: "task.status_changed",
				teamId: "team-1",
				taskId: "task-1",
				requirementRevision: 3,
				reservationId: "reservation-1",
				attempt: 2,
				runId: "run-1",
				parentRunId: "parent-run-1",
				workerName: "builder",
				membershipId: "membership-2",
				messageId: "message-1",
				artifactId: "artifact-1",
				artifactPath: "t/team-1/artifacts/result.md",
				reasonCode: "accepted",
			}),
		).toEqual({ status: "written", sequence: 1 });
		expect(sink.records[0]).toMatchObject({
			version: 1,
			sequence: 1,
			timestamp: 9876,
			sessionId: "session-1",
			teamId: "team-1",
			taskId: "task-1",
			requirementRevision: 3,
			reservationId: "reservation-1",
			attempt: 2,
			runId: "run-1",
			parentRunId: "parent-run-1",
			workerName: "builder",
			membershipId: "membership-2",
			messageId: "message-1",
			artifactId: "artifact-1",
			artifactPath: "t/team-1/artifacts/result.md",
			reasonCode: "accepted",
		});
	});

	it("rejects invalid identifiers and unsafe artifact paths without reflecting rejected values", async () => {
		const sink = new MemoryTraceSink();
		const service = new CausalTraceService({ sessionId: "session-1", sink });
		const secret = "do-not-echo-bootstrap-secret";
		expect(await service.append({ event: "run.queued", runId: secret.repeat(20) })).toEqual({
			status: "dropped",
			reason: "invalid_metadata",
		});
		expect(await service.append({ event: "artifact.created", artifactPath: `../${secret}` })).toEqual({
			status: "dropped",
			reason: "invalid_metadata",
		});
		expect(await service.append({ event: "artifact.created", artifactPath: "/tmp/secret" })).toEqual({
			status: "dropped",
			reason: "invalid_metadata",
		});
		expect(JSON.stringify(service.snapshot())).not.toContain(secret);
		expect(sink.records).toEqual([]);
	});

	it("serializes concurrent records in sequence order", async () => {
		const sink = new MemoryTraceSink();
		const service = new CausalTraceService({ sessionId: "session-1", sink, now: () => 500 });
		const results = await Promise.all(
			Array.from({ length: 40 }, (_, index) => service.append(runEvent(`run-${index}`))),
		);
		expect(results.every((result) => result.status === "written")).toBe(true);
		expect(sink.records.map((record) => record.sequence)).toEqual(Array.from({ length: 40 }, (_, index) => index + 1));
		expect(sink.records.map((record) => record.runId)).toEqual(
			Array.from({ length: 40 }, (_, index) => `run-${index}`),
		);
	});

	it("enforces per-session byte and record caps", async () => {
		const recordSink = new MemoryTraceSink();
		const recordService = new CausalTraceService({ sessionId: "session-1", sink: recordSink, maxRecordsPerSession: 1 });
		expect((await recordService.append(runEvent())).status).toBe("written");
		expect(await recordService.append(runEvent("run-2"))).toEqual({ status: "dropped", reason: "record_limit" });
		expect(recordService.snapshot().dropped.recordLimit).toBe(1);

		const byteSink = new MemoryTraceSink();
		const byteService = new CausalTraceService({ sessionId: "session-1", sink: byteSink, maxBytesPerSession: 64 });
		expect(await byteService.append(runEvent())).toEqual({ status: "dropped", reason: "byte_limit" });
		expect(byteService.snapshot().dropped.byteLimit).toBe(1);
	});

	it("hard-bounds pending writes and reports the dropped record", async () => {
		const sink = new MemoryTraceSink();
		let release: () => void = () => {};
		sink.appendGate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const service = new CausalTraceService({ sessionId: "session-1", sink, maxPendingRecords: 1 });
		const first = service.append(runEvent());
		expect(await service.append(runEvent("run-2"))).toEqual({ status: "dropped", reason: "buffer_full" });
		release();
		expect(await first).toEqual({ status: "written", sequence: 1 });
		expect((await service.flush()).pending).toBe(0);
		expect(service.snapshot().dropped.bufferFull).toBe(1);
	});

	it("flushes and disposes without throwing while exposing write, flush and dispose failures", async () => {
		const sink = new MemoryTraceSink();
		sink.failAppend = true;
		sink.failFlush = true;
		sink.failDispose = true;
		const service = new CausalTraceService({ sessionId: "session-1", sink });
		expect(await service.append(runEvent())).toEqual({ status: "dropped", reason: "sink_failure" });
		const disposed = await service.dispose();
		expect(disposed.disposed).toBe(true);
		expect(disposed.dropped.sinkFailure).toBe(1);
		expect(disposed.flushFailures).toBe(1);
		expect(disposed.disposeFailures).toBe(1);
		expect(await service.append(runEvent("run-2"))).toEqual({ status: "dropped", reason: "disposed" });
		expect(await service.dispose()).toEqual(service.snapshot());
	});
});
