import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { mkdtemp, realpath, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CausalTraceService } from "../../extension-src/pi-teams/app/causal-trace-service.js";
import { createCausalTraceRecord } from "../../extension-src/pi-teams/domain/causal-trace.js";
import {
	createCausalTraceFileSink,
	listOwnedCausalTraceFilesForGc,
} from "../../extension-src/pi-teams/pi/trace-host.js";

const temporaryRoots: string[] = [];

afterEach(() => {
	while (temporaryRoots.length > 0) {
		const root = temporaryRoots.pop();
		if (root) rmSync(root, { recursive: true, force: true });
	}
});

async function makeTeamsRoot(): Promise<{ root: string; teamsRoot: string }> {
	const root = await realpath(await mkdtemp(join(tmpdir(), "pi-teams-trace-")));
	temporaryRoots.push(root);
	const teamsRoot = join(root, ".pi", "teams");
	mkdirSync(teamsRoot, { recursive: true, mode: 0o700 });
	return { root, teamsRoot };
}

function traceFile(teamsRoot: string, sessionId: string): string {
	const key = createHash("sha256").update(sessionId, "utf8").digest("hex");
	return join(teamsRoot, "traces", "v1", `${key}.jsonl`);
}

describe("project causal trace host", () => {
	it("counts injected native coordination bytes before admitting trace namespace growth", async () => {
		const { teamsRoot } = await makeTeamsRoot();
		const sink = createCausalTraceFileSink({
			teamsRoot,
			sessionId: "scoped-quota",
			maxProjectBytes: 100,
			withProjectLock: (operation) => operation({ bytes: 200 }),
		});
		await expect(sink.prepare()).rejects.toThrow("unavailable");
		expect(readdirSync(join(teamsRoot, "traces", "v1"))).toEqual([]);
		await sink.dispose();
	});

	it.each([false, true])("rolls back an interrupted marker, preserving a replacement: %s", async (replacement) => {
		const { teamsRoot } = await makeTeamsRoot();
		const directory = join(teamsRoot, "traces", "v1");
		let interrupted = false;
		const sink = createCausalTraceFileSink({
			teamsRoot,
			sessionId: "interrupted",
			assertWritable: () => {
				const marker = existsSync(directory)
					? readdirSync(directory).find((name) => name.includes(".active."))
					: undefined;
				if (marker && !interrupted) {
					interrupted = true;
					if (replacement) {
						renameSync(join(directory, marker), join(teamsRoot, "original-marker"));
						writeFileSync(join(directory, marker), "replacement", { mode: 0o600 });
					}
				}
				if (interrupted) throw new Error("captured scope revoked");
			},
		});
		await expect(sink.prepare()).rejects.toThrow("unavailable");
		await sink.dispose();
		const markers = readdirSync(directory).filter((name) => name.includes(".active."));
		expect(markers).toHaveLength(replacement ? 1 : 0);
		if (replacement) expect(readFileSync(join(directory, markers[0] ?? "missing"), "utf8")).toBe("replacement");
	});
	it("reserves the root project-lock entry at the inventory boundary", async () => {
		const { teamsRoot } = await makeTeamsRoot();
		const directory = join(teamsRoot, "traces", "v1");
		mkdirSync(directory, { recursive: true, mode: 0o700 });
		for (let index = 0; index < 4094; index++) writeFileSync(join(directory, `opaque-${index}`), "", { mode: 0o600 });
		const sink = createCausalTraceFileSink({ teamsRoot, sessionId: "boundary" });
		await expect(sink.prepare()).rejects.toThrow("unavailable");
		expect(readdirSync(directory)).toHaveLength(4094);
		await sink.dispose();
	});

	it("appends concurrent events in order with private modes and session containment", async () => {
		const { teamsRoot } = await makeTeamsRoot();
		const sessionId = "session-integration";
		const sink = createCausalTraceFileSink({ teamsRoot, sessionId });
		const service = new CausalTraceService({ sessionId, sink, now: () => 1234 });
		const inputs = Array.from({ length: 32 }, (_, index) =>
			service.append({
				event: "run.queued",
				runId: `run-${index}`,
				prompt: "must not persist",
				result: { text: "must not persist" },
			}),
		);
		const results = await Promise.all(inputs);
		expect(results.every((result) => result.status === "written")).toBe(true);
		const file = traceFile(teamsRoot, sessionId);
		const records = readFileSync(file, "utf8")
			.trimEnd()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(records).toHaveLength(32);
		expect(records.map((record) => record.sequence)).toEqual(Array.from({ length: 32 }, (_, index) => index + 1));
		expect(JSON.stringify(records)).not.toContain("must not persist");
		if (process.platform !== "win32") {
			expect(statSync(join(teamsRoot, "traces")).mode & 0o777).toBe(0o700);
			expect(statSync(join(teamsRoot, "traces", "v1")).mode & 0o777).toBe(0o700);
			expect(statSync(file).mode & 0o777).toBe(0o600);
		}
		const flushed = await service.flush();
		expect(flushed.records).toBe(32);
		await service.dispose();
	});

	it("enforces one project quota across concurrent sessions", async () => {
		const { teamsRoot } = await makeTeamsRoot();
		const sessionIds = ["quota-session-a", "quota-session-b"];
		const services = sessionIds.map(
			(sessionId) =>
				new CausalTraceService({
					sessionId,
					sink: createCausalTraceFileSink({ teamsRoot, sessionId, maxProjectBytes: 320 }),
					now: () => 1,
				}),
		);

		const results = await Promise.all(
			services.map((service, index) => service.append({ event: "run.queued", runId: `quota-run-${index}` })),
		);
		expect(results.filter((result) => result.status === "written")).toHaveLength(1);
		expect(results.filter((result) => result.status === "dropped" && result.reason === "byte_limit")).toHaveLength(1);

		const files = readdirSync(join(teamsRoot, "traces", "v1")).filter((name) => name.endsWith(".jsonl"));
		expect(files).toHaveLength(1);
		const fileName = files[0];
		if (!fileName) throw new Error("Expected one trace file");
		const persisted = JSON.parse(readFileSync(join(teamsRoot, "traces", "v1", fileName), "utf8")) as {
			sessionId: string;
		};
		expect(sessionIds).toContain(persisted.sessionId);
		await Promise.all(services.map((service) => service.dispose()));
	});

	it("rejects a stale captured writer after an awaited project lock without writing into a replacement tree", async () => {
		const { teamsRoot } = await makeTeamsRoot();
		let writable = true;
		let pauseNextLock = false;
		let enterLock: () => void = () => {};
		let releaseLock: () => void = () => {};
		const lockEntered = new Promise<void>((resolve) => {
			enterLock = resolve;
		});
		const lockGate = new Promise<void>((resolve) => {
			releaseLock = resolve;
		});
		const sessionId = "captured-writer";
		const sink = createCausalTraceFileSink({
			teamsRoot,
			sessionId,
			assertWritable: () => {
				if (!writable) throw new Error("private authority detail");
			},
			withProjectLock: async (operation) => {
				if (pauseNextLock) {
					pauseNextLock = false;
					enterLock();
					await lockGate;
				}
				return operation();
			},
		});
		await sink.prepare();

		pauseNextLock = true;
		const pending = sink.append(
			createCausalTraceRecord({ event: "run.queued", runId: "stale-run" }, { sessionId, sequence: 1, timestamp: 2 }),
			{ maxBytes: 1024 * 1024, maxRecords: 4096 },
		);
		await lockEntered;
		rmSync(join(teamsRoot, "traces"), { recursive: true, force: true });
		mkdirSync(join(teamsRoot, "traces", "v1"), { recursive: true, mode: 0o700 });
		writable = false;
		releaseLock();
		await expect(pending).rejects.toThrow("Causal trace storage is unavailable");
		expect(existsSync(traceFile(teamsRoot, sessionId))).toBe(false);
		await sink.dispose();
	});

	it("protects corrupt, opaque over-quota and symlink trace data", async () => {
		const corruptRoot = await makeTeamsRoot();
		const corruptId = "corrupt-trace";
		const corruptPath = traceFile(corruptRoot.teamsRoot, corruptId);
		mkdirSync(join(corruptRoot.teamsRoot, "traces", "v1"), { recursive: true, mode: 0o700 });
		writeFileSync(corruptPath, "not-jsonl", { mode: 0o600 });
		const corruptSink = createCausalTraceFileSink({ teamsRoot: corruptRoot.teamsRoot, sessionId: corruptId });
		await expect(corruptSink.prepare()).rejects.toThrow("Causal trace storage is unavailable");
		expect(readFileSync(corruptPath, "utf8")).toBe("not-jsonl");
		expect(readdirSync(join(corruptRoot.teamsRoot, "traces", "v1"))).toEqual([
			`${createHash("sha256").update(corruptId, "utf8").digest("hex")}.jsonl`,
		]);

		const opaqueRoot = await makeTeamsRoot();
		const opaquePath = join(opaqueRoot.teamsRoot, "traces", "v1", "unowned.bin");
		mkdirSync(join(opaqueRoot.teamsRoot, "traces", "v1"), { recursive: true, mode: 0o700 });
		writeFileSync(opaquePath, Buffer.alloc(400, 7), { mode: 0o600 });
		const opaqueSink = createCausalTraceFileSink({
			teamsRoot: opaqueRoot.teamsRoot,
			sessionId: "opaque-trace",
			maxProjectBytes: 200,
		});
		await expect(opaqueSink.prepare()).rejects.toThrow("Causal trace storage is unavailable");
		expect(readFileSync(opaquePath)).toEqual(Buffer.alloc(400, 7));

		const linkedRoot = await makeTeamsRoot();
		const protectedPath = join(linkedRoot.root, "protected.bin");
		const linkedPath = join(linkedRoot.teamsRoot, "traces", "v1", "unowned.link");
		mkdirSync(join(linkedRoot.teamsRoot, "traces", "v1"), { recursive: true, mode: 0o700 });
		writeFileSync(protectedPath, "must remain unchanged", { mode: 0o600 });
		await symlink(protectedPath, linkedPath);
		const linkedSink = createCausalTraceFileSink({ teamsRoot: linkedRoot.teamsRoot, sessionId: "linked-trace" });
		await expect(linkedSink.prepare()).rejects.toThrow("Causal trace storage is unavailable");
		expect(readFileSync(protectedPath, "utf8")).toBe("must remain unchanged");
	});

	it("does not grow markers or lock entries across exhausted preparations", async () => {
		const { teamsRoot } = await makeTeamsRoot();
		const versionDirectory = join(teamsRoot, "traces", "v1");
		for (let index = 0; index < 8; index++) {
			const sink = createCausalTraceFileSink({
				teamsRoot,
				sessionId: `exhausted-${index}`,
				maxProjectBytes: 1,
			});
			await expect(sink.prepare()).rejects.toThrow("Causal trace storage is unavailable");
			await sink.dispose();
		}
		expect(readdirSync(versionDirectory)).toEqual([]);
	});

	it("continues sequence across reopen and enforces the persisted session record cap", async () => {
		const { teamsRoot } = await makeTeamsRoot();
		const sessionId = "session-resume";
		const first = new CausalTraceService({
			sessionId,
			sink: createCausalTraceFileSink({ teamsRoot, sessionId }),
			maxRecordsPerSession: 2,
			now: () => 100,
		});
		expect(await first.append({ event: "run.started", runId: "run-1" })).toEqual({ status: "written", sequence: 1 });
		await first.dispose();

		const resumed = new CausalTraceService({
			sessionId,
			sink: createCausalTraceFileSink({ teamsRoot, sessionId }),
			maxRecordsPerSession: 2,
			now: () => 200,
		});
		expect(await resumed.append({ event: "run.started", runId: "run-2" })).toEqual({ status: "written", sequence: 2 });
		expect(await resumed.append({ event: "run.started", runId: "run-3" })).toEqual({
			status: "dropped",
			reason: "record_limit",
		});
		const lines = readFileSync(traceFile(teamsRoot, sessionId), "utf8").trimEnd().split("\n");
		expect(lines.map((line) => JSON.parse(line).sequence)).toEqual([1, 2]);
		await resumed.dispose();
	});

	it("rejects symlinked trace directories, files and noncanonical roots", async () => {
		const { root, teamsRoot } = await makeTeamsRoot();
		const outside = join(root, "outside");
		mkdirSync(outside, { recursive: true });
		const linkedTraces = join(teamsRoot, "traces");
		await symlink(outside, linkedTraces, "dir");
		const linkedDirectorySink = createCausalTraceFileSink({ teamsRoot, sessionId: "session-dir-link" });
		await expect(linkedDirectorySink.prepare()).rejects.toThrow("Causal trace storage is unavailable");
		await linkedDirectorySink.dispose();

		const second = await makeTeamsRoot();
		const sessionId = "session-file-link";
		const versionDirectory = join(second.teamsRoot, "traces", "v1");
		mkdirSync(versionDirectory, { recursive: true });
		const protectedFile = join(root, "outside", "protected.jsonl");
		writeFileSync(protectedFile, "must remain untouched", { mode: 0o600 });
		await symlink(protectedFile, traceFile(second.teamsRoot, sessionId));
		const linkedFileSink = createCausalTraceFileSink({ teamsRoot: second.teamsRoot, sessionId });
		await expect(linkedFileSink.prepare()).rejects.toThrow("Causal trace storage is unavailable");
		await linkedFileSink.dispose();
		expect(readFileSync(protectedFile, "utf8")).toBe("must remain untouched");

		const badRootSink = createCausalTraceFileSink({ teamsRoot: join(root, "outside"), sessionId: "session-bad-root" });
		await expect(badRootSink.prepare()).rejects.toThrow("Causal trace storage is unavailable");
		await badRootSink.dispose();
	});

	it.skipIf(process.platform === "win32")(
		"inventory does not repair permissions or mutate untrusted trace files",
		async () => {
			const { teamsRoot } = await makeTeamsRoot();
			const sessionId = "inventory-read-only";
			const service = new CausalTraceService({
				sessionId,
				sink: createCausalTraceFileSink({ teamsRoot, sessionId }),
			});
			await service.append({ event: "run.started", runId: "run-1" });
			await service.dispose();
			const file = traceFile(teamsRoot, sessionId);
			chmodSync(file, 0o644);
			const before = readFileSync(file, "utf8");
			const inventory = await listOwnedCausalTraceFilesForGc(teamsRoot);
			expect(inventory[0]?.invalid).toBe(true);
			expect(statSync(file).mode & 0o777).toBe(0o644);
			expect(readFileSync(file, "utf8")).toBe(before);
		},
	);

	it("exposes only owned v1 files to GC and protects active traces without self-pruning", async () => {
		const { teamsRoot } = await makeTeamsRoot();
		const sessionId = "session-retention";
		const service = new CausalTraceService({
			sessionId,
			sink: createCausalTraceFileSink({ teamsRoot, sessionId }),
			now: () => 100,
		});
		await service.append({ event: "run.started", runId: "run-retained" });
		const file = traceFile(teamsRoot, sessionId);
		const old = new Date(1_000);
		utimesSync(file, old, old);
		const unknownStaleFile = join(teamsRoot, "traces", "v1", "old-unowned.jsonl");
		writeFileSync(unknownStaleFile, "unmanaged", { mode: 0o600 });

		const activeInventory = await listOwnedCausalTraceFilesForGc(teamsRoot);
		expect(activeInventory).toHaveLength(1);
		expect(activeInventory[0]).toMatchObject({ sessionId, active: true, invalid: false, records: 1 });
		expect(activeInventory[0]?.modifiedAt).toBeLessThan(Date.now() - 60_000);
		expect(existsSync(file)).toBe(true);
		expect(existsSync(unknownStaleFile)).toBe(true);

		await service.dispose();
		const inactiveInventory = await listOwnedCausalTraceFilesForGc(teamsRoot);
		expect(inactiveInventory[0]?.active).toBe(false);
		expect(existsSync(file)).toBe(true);
		expect(existsSync(unknownStaleFile)).toBe(true);
	});
});
