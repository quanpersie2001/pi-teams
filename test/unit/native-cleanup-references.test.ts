import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	type CleanupRuntimeUnitV1,
	emptyProjectCleanupCatalog,
	type ProjectCleanupCatalogV1,
} from "../../extension-src/pi-teams/domain/project-cleanup.js";
import {
	type CreateNativeCleanupReferenceReaderOptions,
	createNativeCleanupReferenceReader,
	extractNativeReferencePaths,
} from "../../extension-src/pi-teams/pi/native-cleanup-references.js";

const roots: string[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface Harness {
	root: string;
	teamsRoot: string;
	configCwd: string;
	unit: CleanupRuntimeUnitV1;
	catalog: ProjectCleanupCatalogV1;
	options: CreateNativeCleanupReferenceReaderOptions;
	workflow: (runId: string) => unknown;
}

function workflowResult(runId: string, result = `complete:${runId}`): unknown {
	const bytes = Buffer.from(result, "utf8");
	return {
		manifest: {
			version: 1,
			runId,
			sessionId: "session",
			teamId: "team",
			status: "completed",
			run: { type: "worker", description: "verified result" },
			startedAt: 1,
			completedAt: 2,
			createdAt: 2,
			origin: "managed-result-file",
			artifact: {
				kind: "result",
				path: `artifacts/workflows/v1/${createHash("sha256").update(runId).digest("hex")}/result.md`,
				sha256: createHash("sha256").update(bytes).digest("hex"),
				bytes: bytes.byteLength,
			},
		},
		result,
	};
}

function harness(unitEdits: Partial<CleanupRuntimeUnitV1> = {}): Harness {
	const temp = mkdtempSync(join(tmpdir(), "pi-teams-cleanup-references-"));
	roots.push(temp);
	const teamsRoot = join(temp, "teams");
	const configCwd = join(temp, "workspace");
	mkdirSync(join(teamsRoot, "sessions", "worker"), { recursive: true });
	mkdirSync(join(teamsRoot, "sessions", "resume"), { recursive: true });
	mkdirSync(configCwd, { recursive: true });
	const unit: CleanupRuntimeUnitV1 = {
		childId: "worker",
		leaseId: "lease",
		sessionId: "session",
		teamId: "team",
		sessionDirId: "resume",
		runIds: ["run-1"],
		phase: "shutdown_ready",
		runDirRemoved: false,
		sessionDirRemoved: false,
		runIndexReceipt: {
			version: 1,
			state: "complete",
			leaseId: "lease",
			childId: "worker",
			sessionId: "session",
			teamId: "team",
			sessionDirId: "resume",
			originalRunId: "run-1",
			runIds: ["run-1"],
			closedAt: 2,
			producerProof: "child-quiesced-v1",
		},
		pins: [],
		updatedAt: 2,
		...unitEdits,
	};
	if (unit.runIndexReceipt?.state === "complete") {
		unit.runIndexReceipt = {
			...unit.runIndexReceipt,
			leaseId: unit.leaseId,
			childId: unit.childId,
			sessionId: unit.sessionId,
			teamId: unit.teamId,
			sessionDirId: unit.sessionDirId,
			originalRunId: unit.runIds[0] ?? "run-1",
			runIds: [...unit.runIds],
		};
	}
	const catalog = emptyProjectCleanupCatalog("root-1", true);
	catalog.sessions.push({
		leaseId: "lease",
		sessionId: "session",
		teamId: "team",
		identity: { pid: process.pid, birthId: "birth-1", nonce: "11111111-1111-1111-1111-111111111111" },
		state: "ended",
		createdAt: 1,
	});
	catalog.units.push(unit);
	const options: CreateNativeCleanupReferenceReaderOptions = {
		teamsRoot,
		configCwd,
		assertCurrent: () => undefined,
		readCatalog: () => catalog,
		readRunStoreSnapshot: () => ({ registry: [], history: [] }),
		readRuntimeInventory: () => ({ state: "complete", records: [] }),
		readWorkflowSync: (runId) => workflowResult(runId),
	};
	return {
		root: temp,
		teamsRoot,
		configCwd,
		unit,
		catalog,
		options,
		workflow: options.readWorkflowSync as (runId: string) => unknown,
	};
}

function read(h: Harness, options: CreateNativeCleanupReferenceReaderOptions = h.options) {
	return createNativeCleanupReferenceReader(options)(h.unit);
}

function runRow(h: Harness, edits: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		id: "other-run",
		type: "worker",
		description: "persisted run",
		status: "completed",
		backend: "process",
		cwd: h.configCwd,
		configCwd: h.configCwd,
		owner: { kind: "conversation", sessionId: "elsewhere" },
		delivery: "none",
		startedAt: 1,
		nativeWriterId: "other-session",
		...edits,
	};
}

function writeTask(h: Harness, task: Record<string, unknown>, id = "task-a"): void {
	const taskDir = join(h.teamsRoot, "t", "team-a", "tasks");
	mkdirSync(taskDir, { recursive: true });
	writeFileSync(join(taskDir, `${id}.json`), JSON.stringify(task));
}

function taskValue(edits: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		schemaVersion: 3,
		id: "task-a",
		workUnitId: "root-work",
		title: "Task",
		status: "pending",
		dependencies: [],
		requirementRevision: 1,
		spec: {},
		context: {},
		attempts: [],
		createdAt: 1,
		updatedAt: 1,
		...edits,
	};
}

function completeAttempt(edits: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		runId: "run-1",
		workUnitId: "root-work",
		reservationKind: "initial",
		startedAt: 1,
		settledAt: 2,
		status: "completed",
		requirementRevision: 1,
		requirementSnapshot: { title: "Historical", dependencies: [], spec: {}, context: {} },
		...edits,
	};
}

function activeAttempt(): Record<string, unknown> {
	const attempt = completeAttempt({ status: "running" });
	delete attempt.settledAt;
	return attempt;
}

describe("native cleanup reference inventory", () => {
	it("sinks native Promise rejection without invoking an own then accessor", async () => {
		const h = harness();
		const getter = vi.fn(() => Promise.prototype.then);
		const promise = Promise.reject(new Error("fixture rejected evidence"));
		// biome-ignore lint/suspicious/noThenProperty: deliberately hostile Promise accessor must never execute.
		Object.defineProperty(promise, "then", { get: getter });
		h.options.readRunStoreSnapshot = () => promise;
		expect(read(h).runDir).toBe("unknown");
		expect(getter).not.toHaveBeenCalled();
		await Promise.resolve();
	});

	it("does not dispatch a Promise subclass then override while rejecting async evidence", async () => {
		const h = harness();
		class SourcePromise extends Promise<unknown> {}
		const original = Promise.prototype.then;
		const override = vi.fn(function (
			this: Promise<unknown>,
			resolve: (value: unknown) => unknown,
			reject: (reason: unknown) => unknown,
		) {
			return original.call(this, resolve, reject);
		});
		// biome-ignore lint/suspicious/noThenProperty: regression explicitly probes an overridden Promise method.
		Object.defineProperty(SourcePromise.prototype, "then", { value: override });
		const promise = SourcePromise.resolve("fixture");
		h.options.readRunStoreSnapshot = () => promise;
		expect(read(h).runDir).toBe("unknown");
		await Promise.resolve();
		expect(override).not.toHaveBeenCalled();
	});

	it("rejects accessor array entries and then probes without executing source code", () => {
		const h = harness();
		const getter = vi.fn(() => runRow(h));
		const rows: unknown[] = [];
		Object.defineProperty(rows, "0", { enumerable: true, get: getter });
		h.options.readRunStoreSnapshot = () => ({ registry: rows, history: [] });
		expect(read(h).runDir).toBe("unknown");
		expect(getter).not.toHaveBeenCalled();
		const snapshot = { registry: [], history: [] };
		// biome-ignore lint/suspicious/noThenProperty: intentional accessor regression verifies non-executing thenable rejection.
		Object.defineProperty(snapshot, "then", { enumerable: true, get: getter });
		h.options.readRunStoreSnapshot = () => snapshot;
		expect(read(h).runDir).toBe("unknown");
		expect(getter).not.toHaveBeenCalled();
	});

	it("rejects proxy inventories before invoking their reflective traps", () => {
		const h = harness();
		const trap = vi.fn(() => []);
		h.options.readRuntimeInventory = () => new Proxy({ state: "complete", records: [] }, { ownKeys: trap });
		expect(read(h).runDir).toBe("unknown");
		expect(trap).not.toHaveBeenCalled();
	});

	it("rejects changing accessor snapshots before invoking getters or cloning their oversized second value", () => {
		const h = harness();
		let reads = 0;
		const row = runRow(h);
		const oversized = "x".repeat(33 * 1024 * 1024);
		Object.defineProperty(row, "description", { enumerable: true, get: () => (++reads === 1 ? "short" : oversized) });
		const snapshot = { registry: [row], history: [] };
		h.options.readRunStoreSnapshot = () => snapshot;
		const original = globalThis.structuredClone;
		const clone = vi
			.spyOn(globalThis, "structuredClone")
			.mockImplementation((value, options) => original(value, options));
		expect.soft(read(h).runDir).toBe("unknown");
		expect.soft(reads).toBe(0);
		expect(clone.mock.calls.some(([value]) => value === snapshot)).toBe(false);
	});

	it("bounds malformed workflow keys before exact-key array materialization", () => {
		const h = harness();
		const output = workflowResult("run-1") as Record<string, unknown>;
		for (let index = 0; index < 70_000; index++) output[`extra-${index}`] = "x";
		h.options.readWorkflowSync = () => output;
		const keys = vi.spyOn(Object, "keys");
		expect(read(h).outputs).toBe("unknown");
		expect(keys.mock.calls.some(([value]) => value === output)).toBe(false);
	});

	it.each(["registry", "history"] as const)(
		"protects candidate-contained %s cwd without treating workspace ancestors as references",
		(source) => {
			const h = harness();
			const row = runRow(h, {
				cwd: h.root,
				...(source === "history" ? { completedAt: 2 } : { status: "running" }),
			});
			h.options.readRunStoreSnapshot = () => ({
				registry: source === "registry" ? [row] : [],
				history: source === "history" ? [row] : [],
			});
			expect(read(h).sessionDir).toBe("clear");
			row.cwd = join(h.teamsRoot, "sessions", "resume", "working");
			mkdirSync(row.cwd as string, { recursive: true });
			expect(read(h).sessionDir).toBe("referenced");
		},
	);

	it("rejects oversized UTF8 snapshot payload BEFORE cloning it", () => {
		const h = harness();
		const snapshot = { registry: [runRow(h, { description: "é".repeat(16 * 1024 * 1024) })], history: [] };
		h.options.readRunStoreSnapshot = () => snapshot;
		const original = globalThis.structuredClone;
		const clone = vi
			.spyOn(globalThis, "structuredClone")
			.mockImplementation((value, options) => original(value, options));
		expect(read(h).runDir).toBe("unknown");
		expect(clone.mock.calls.some(([value]) => value === snapshot)).toBe(false);
	});

	it("bounds aggregate snapshot strings before cloning even when each row is small", () => {
		const h = harness();
		const payload = "x".repeat(4 * 1024 * 1024);
		const snapshot = {
			registry: Array.from({ length: 9 }, (_, index) => runRow(h, { id: `sized-${index}`, description: payload })),
			history: [],
		};
		h.options.readRunStoreSnapshot = () => snapshot;
		const original = globalThis.structuredClone;
		const clone = vi
			.spyOn(globalThis, "structuredClone")
			.mockImplementation((value, options) => original(value, options));
		expect(read(h).runDir).toBe("unknown");
		expect(clone.mock.calls.some(([value]) => value === snapshot)).toBe(false);
	});

	it("includes retained runtime working directories directionally", () => {
		const h = harness();
		const cwd = join(h.teamsRoot, "sessions", "resume", "working");
		mkdirSync(cwd, { recursive: true });
		h.options.readRuntimeInventory = () => ({
			state: "complete",
			records: [
				{
					id: "other-run",
					scope: { sessionId: "session", teamId: "team" },
					status: "completed",
					cwd: h.configCwd,
					retained: { cwd },
				},
			],
		});
		expect(read(h).sessionDir).toBe("referenced");
	});

	it.each(["childId", "token"])(
		"rejects an empty canonical projection %s before exempting opaque raw handles",
		(field) => {
			const h = harness();
			const handle = {
				kind: "process",
				childId: "sibling",
				token: "token",
				runDir: join(h.root, "sibling"),
				socketPath: join(h.root, "sibling.sock"),
				launcher: { kind: "headless", childId: "sibling" },
			};
			if (field === "childId") {
				handle.childId = "";
				handle.launcher.childId = "";
			} else handle.token = "";
			h.options.readRuntimeInventory = () => ({
				state: "complete",
				records: [
					{
						id: "other-run",
						scope: { sessionId: "session", teamId: "team" },
						status: "completed",
						handle,
						raw: { handle: { kind: "process", handle: "opaque" } },
					},
				],
			});
			expect(read(h).runDir).toBe("unknown");
		},
	);

	it("returns clear only for an exact native-indexed unit and fully verified workflow output", () => {
		const h = harness();
		expect(read(h)).toEqual({ runDir: "clear", sessionDir: "clear", outputs: "handed_off" });
	});

	it("allows only the candidate's unique post-claim transaction fence, never permanent or foreign fences", () => {
		const claimed = harness();
		claimed.unit.phase = "collecting";
		claimed.catalog.transactions.push({
			transactionId: "transaction-1",
			planId: "a".repeat(64),
			trigger: "project_start",
			createdAt: 2,
			state: "collecting",
			actions: [
				{
					actionId: "action-1",
					kind: "runDir",
					path: "sessions/worker",
					unitIds: ["worker"],
					expectedIdentity: { dev: "1", ino: "2" },
					trashName: "trash-1",
					state: "pending",
				},
			],
		});
		expect(read(claimed)).toEqual({ runDir: "clear", sessionDir: "clear", outputs: "handed_off" });

		const permanentFence = harness();
		permanentFence.catalog.pathFences.push("sessions/worker");
		expect(read(permanentFence).runDir).toBe("unknown");

		const foreignFence = harness();
		const originalReceipt = foreignFence.unit.runIndexReceipt;
		if (originalReceipt?.state !== "complete") throw new Error("fixture receipt missing");
		const otherUnit: CleanupRuntimeUnitV1 = {
			...foreignFence.unit,
			childId: "other",
			sessionDirId: "worker",
			runIds: ["run-2"],
			phase: "collecting",
			runIndexReceipt: {
				...originalReceipt,
				childId: "other",
				sessionDirId: "worker",
				originalRunId: "run-2",
				runIds: ["run-2"],
			},
		};
		foreignFence.catalog.units.push(otherUnit);
		foreignFence.catalog.transactions.push({
			transactionId: "transaction-2",
			planId: "b".repeat(64),
			trigger: "project_start",
			createdAt: 2,
			state: "collecting",
			actions: [
				{
					actionId: "action-2",
					kind: "sessionDir",
					path: "sessions/worker",
					unitIds: ["other"],
					expectedIdentity: { dev: "1", ino: "2" },
					trashName: "trash-2",
					state: "pending",
				},
			],
		});
		expect(read(foreignFence).runDir).toBe("unknown");
	});

	it("revalidates remaining roles during same-scope partial transaction recovery", () => {
		const h = harness({ phase: "recovery", runDirRemoved: true });
		rmSync(join(h.teamsRoot, "sessions", "worker"), { recursive: true });
		h.catalog.pathFences.push("sessions/worker");
		h.catalog.transactions.push({
			transactionId: "partial-transaction",
			planId: "a".repeat(64),
			trigger: "manual",
			createdAt: 2,
			state: "recovery",
			actions: [
				{
					actionId: "remaining-session",
					kind: "sessionDir",
					path: "sessions/resume",
					unitIds: ["worker"],
					expectedIdentity: { dev: "1", ino: "3" },
					trashName: "trash-remaining",
					state: "pending",
				},
			],
		});
		expect(read(h)).toEqual({ runDir: "clear", sessionDir: "clear", outputs: "handed_off" });
		h.catalog.pathFences.push("sessions/resume");
		expect(read(h).sessionDir).toBe("unknown");
	});

	it("keeps opaque, malformed, foreign, and duplicate raw registry/history rows from disappearing", () => {
		const h = harness();
		const opaque = { ...h.options, readRunStoreSnapshot: () => ({ registry: [{ id: "opaque" }], history: [] }) };
		expect(read(h, opaque)).toEqual({ runDir: "unknown", sessionDir: "unknown", outputs: "unknown" });

		const foreign = {
			...h.options,
			readRunStoreSnapshot: () => ({ registry: [runRow(h, { id: "run-1" })], history: [] }),
		};
		expect(read(h, foreign).outputs).toBe("unknown");

		const malformed = {
			...h.options,
			readRunStoreSnapshot: () => ({ registry: [runRow(h, { resultTruncated: "yes" })], history: [] }),
		};
		expect(read(h, malformed).runDir).toBe("unknown");

		const duplicate = {
			...h.options,
			readRunStoreSnapshot: () => ({
				registry: [runRow(h, { id: "run-1", nativeWriterId: "session" })],
				history: [runRow(h, { id: "run-1", nativeWriterId: "session", completedAt: 2 })],
			}),
		};
		expect(read(h, duplicate).outputs).toBe("unknown");
	});

	it("protects raw registry/history paths and worktree-owned output", () => {
		const h = harness();
		const runPath = join(h.teamsRoot, "sessions", "worker", "result.jsonl");
		const registry = {
			...h.options,
			readRunStoreSnapshot: () => ({ registry: [runRow(h, { sessionFile: runPath })], history: [] }),
		};
		expect(read(h, registry).runDir).toBe("referenced");

		const sessionPath = join(h.teamsRoot, "sessions", "resume", "cold.jsonl");
		const history = {
			...h.options,
			readRunStoreSnapshot: () => ({
				registry: [],
				history: [runRow(h, { sessionFile: sessionPath, id: "old-run", completedAt: 2 })],
			}),
		};
		expect(read(h, history).sessionDir).toBe("referenced");

		const ownedWorktree = {
			...h.options,
			readRunStoreSnapshot: () => ({
				registry: [
					runRow(h, {
						id: "run-1",
						nativeWriterId: "session",
						worktree: { baseRepo: "/repo", path: "/repo/worktree" },
					}),
				],
				history: [],
			}),
		};
		expect(read(h, ownedWorktree).outputs).toBe("blocked");
		expect(read(h, ownedWorktree).sessionDir).toBe("referenced");
	});

	it("blocks unresolved live and queued-resume runtime records, including pathless handles", () => {
		const h = harness();
		const pathlessHandle = {
			...h.options,
			readRuntimeInventory: () => ({
				state: "complete",
				records: [
					{
						sessionId: "session",
						teamId: "team",
						runId: "run-1",
						state: "busy",
						handle: { kind: "process", handle: "opaque-control-id" },
					},
				],
			}),
		};
		expect(read(h, pathlessHandle)).toEqual({ runDir: "unknown", sessionDir: "unknown", outputs: "unknown" });

		const projectedSibling = harness();
		const siblingRunDir = join(projectedSibling.root, "sibling-run");
		const siblingSocket = join(projectedSibling.root, "sibling.sock");
		const projected = {
			...projectedSibling.options,
			readRuntimeInventory: () => ({
				state: "complete",
				records: [
					{
						sessionId: "session",
						teamId: "team",
						runId: "sibling-run-id",
						state: "idle",
						handle: {
							kind: "process",
							childId: "sibling-child",
							socketPath: siblingSocket,
							token: "sibling-token",
							runDir: siblingRunDir,
							launcher: { kind: "headless", childId: "sibling-child" },
						},
					},
				],
			}),
		};
		expect(read(projectedSibling, projected)).toEqual({ runDir: "clear", sessionDir: "clear", outputs: "handed_off" });
		const fullManagerRows = {
			...projected,
			readRuntimeInventory: () => ({
				state: "complete",
				records: projected.readRuntimeInventory().records.map((row) => ({
					...row,
					raw: { handle: { kind: "process", handle: "opaque-sibling" } },
					retained: { handle: { kind: "process", handle: "opaque-sibling" } },
				})),
			}),
		};
		expect(read(projectedSibling, fullManagerRows)).toEqual({
			runDir: "clear",
			sessionDir: "clear",
			outputs: "handed_off",
		});
		const referencedRaw = {
			...fullManagerRows,
			readRuntimeInventory: () => ({
				state: "complete",
				records: fullManagerRows.readRuntimeInventory().records.map((row) => ({
					...row,
					raw: { ...row.raw, sessionFile: join(projectedSibling.teamsRoot, "sessions", "resume", "cold.jsonl") },
				})),
			}),
		};
		expect(read(projectedSibling, referencedRaw).sessionDir).toBe("referenced");

		const resume = {
			...h.options,
			readRuntimeInventory: () => ({
				state: "complete",
				records: [
					{
						sessionId: "session",
						teamId: "team",
						runId: "run-1",
						status: "queued",
						resumeInput: { sessionFile: join(h.teamsRoot, "sessions", "resume", "cold.jsonl") },
					},
				],
			}),
		};
		expect(read(h, resume).sessionDir).toBe("referenced");
	});

	it("blocks an active task attempt, but not terminal run-ID links or copied results alone", () => {
		const h = harness();
		writeTask(h, taskValue({ attempts: [activeAttempt()] }));
		expect(read(h)).toEqual({ runDir: "referenced", sessionDir: "referenced", outputs: "blocked" });

		const copied = harness();
		writeTask(
			copied,
			taskValue({
				outcome: { artifacts: [join(copied.configCwd, "outputs", "copy.md")] },
				attempts: [
					completeAttempt({
						resultFile: join(copied.configCwd, "outputs", "copy.md"),
						result: { artifacts: [join(copied.configCwd, "outputs", "copy.md")] },
					}),
				],
			}),
		);
		expect(read(copied)).toEqual({ runDir: "clear", sessionDir: "clear", outputs: "handed_off" });
	});

	it("inspects historical task references and all structured task path fields", () => {
		const h = harness();
		writeTask(
			h,
			taskValue({
				attempts: [
					completeAttempt({
						requirementSnapshot: {
							title: "Historical",
							dependencies: [],
							spec: { scope: { paths: [join(h.teamsRoot, "sessions", "worker", "src")] } },
							context: { references: [{ kind: "file", target: "sessions/worker/old.jsonl" }] },
						},
					}),
				],
			}),
		);
		expect(read(h).runDir).toBe("referenced");
	});

	it("treats shared and symlink-aliased targets as references, and dangling paths as unknown", () => {
		const shared = harness({ sessionDirId: "worker" });
		const sharedPath = join(shared.teamsRoot, "sessions", "worker", "private.txt");
		const sharedStore = {
			...shared.options,
			readRunStoreSnapshot: () => ({ registry: [runRow(shared, { resultFile: sharedPath })], history: [] }),
		};
		expect(read(shared, sharedStore)).toMatchObject({ runDir: "referenced", sessionDir: "referenced" });

		const alias = harness();
		symlinkSync(join(alias.teamsRoot, "sessions", "worker"), join(alias.configCwd, "private-alias"));
		writeTask(alias, taskValue({ spec: { scope: { paths: ["private-alias/child"] } } }));
		expect(read(alias).runDir).toBe("referenced");

		const dangling = harness();
		symlinkSync(join(dangling.root, "missing-target"), join(dangling.configCwd, "dangling"));
		writeTask(dangling, taskValue({ spec: { scope: { paths: ["dangling/child"] } } }));
		expect(read(dangling).runDir).toBe("unknown");
	});

	it("fails closed on incomplete sources, legacy provenance, missing outputs, and corrupt manifests", async () => {
		const missing = harness();
		const legacyUnit = structuredClone(missing.unit);
		if (legacyUnit.runIndexReceipt?.state !== "complete") throw new Error("fixture receipt missing");
		delete legacyUnit.runIndexReceipt.producerProof;
		missing.catalog.units[0] = legacyUnit;
		missing.unit = legacyUnit;
		expect(read(missing)).toEqual({ runDir: "unknown", sessionDir: "unknown", outputs: "unknown" });

		const incomplete = harness();
		incomplete.catalog.pathFenceHistoryComplete = false;
		expect(read(incomplete).runDir).toBe("unknown");

		const missingOutput = harness();
		missingOutput.options.readWorkflowSync = () => undefined;
		expect(read(missingOutput).outputs).toBe("blocked");

		const corrupt = harness();
		corrupt.options.readWorkflowSync = (runId) => {
			const output = workflowResult(runId) as { manifest: { artifact: { sha256: string } }; result: string };
			output.manifest.artifact.sha256 = "0".repeat(64);
			return output;
		};
		expect(read(corrupt).outputs).toBe("unknown");

		const incompleteSource = harness();
		incompleteSource.options.readRuntimeInventory = () => ({ state: "unknown", records: [] });
		expect(read(incompleteSource).outputs).toBe("unknown");

		const badManifest = harness();
		badManifest.options.readWorkflowSync = (runId) => {
			const output = workflowResult(runId) as { manifest: { teamId: string }; result: string };
			output.manifest.teamId = "foreign-team";
			return output;
		};
		expect(read(badManifest).outputs).toBe("unknown");

		const asynchronous = harness();
		asynchronous.options.readCatalog = () => Promise.reject(new Error("async catalog"));
		expect(read(asynchronous)).toEqual({ runDir: "unknown", sessionDir: "unknown", outputs: "unknown" });
		await Promise.resolve();

		const absent = harness();
		delete absent.options.readWorkflowSync;
		expect(read(absent).outputs).toBe("unknown");

		const lockedTasks = harness();
		const taskDir = join(lockedTasks.teamsRoot, "t", "team-a", "tasks");
		mkdirSync(taskDir, { recursive: true });
		writeFileSync(join(taskDir, "board.lock.mutation"), "locked");
		expect(read(lockedTasks).runDir).toBe("unknown");
	});

	it("bounds task listings, JSON inventory, and candidate paths without truncating to clear", () => {
		const rows = harness();
		rows.options.readRunStoreSnapshot = () => ({ registry: Array.from({ length: 4097 }, () => ({})), history: [] });
		expect(read(rows).runDir).toBe("unknown");

		const runtime = harness();
		runtime.options.readRuntimeInventory = () => ({
			state: "complete",
			records: Array.from({ length: 4097 }, (_, index) => ({
				sessionId: "session",
				teamId: "team",
				runId: `other-${index}`,
			})),
		});
		expect(read(runtime).sessionDir).toBe("unknown");

		const paths = harness();
		writeTask(
			paths,
			taskValue({ spec: { scope: { paths: Array.from({ length: 4097 }, (_, index) => `source-${index}`) } } }),
		);
		expect(read(paths).outputs).toBe("unknown");

		const oversizedTask = harness();
		writeTask(oversizedTask, taskValue({ description: "x".repeat(1024 * 1024 + 1) }));
		expect(read(oversizedTask).runDir).toBe("unknown");
	});

	it("captures callback identities and rejects a replaced canonical root", () => {
		const h = harness();
		let capturedCalls = 0;
		h.options.assertCurrent = () => {
			capturedCalls++;
		};
		const reader = createNativeCleanupReferenceReader(h.options);
		h.options.assertCurrent = () => false;
		h.options.readCatalog = () => {
			throw new Error("replacement callback must not run");
		};
		h.options.readWorkflowSync = () => undefined;
		expect(reader(h.unit).outputs).toBe("handed_off");
		expect(capturedCalls).toBeGreaterThanOrEqual(2);

		const replaced = harness();
		const boundReader = createNativeCleanupReferenceReader(replaced.options);
		const moved = join(replaced.root, "teams-moved");
		const fresh = join(replaced.root, "teams");
		// Keep the old inode allocated while replacing the captured path.
		renameSync(fresh, moved);
		mkdirSync(fresh, { recursive: true });
		mkdirSync(join(fresh, "sessions"), { recursive: true });
		expect(boundReader(replaced.unit)).toEqual({ runDir: "unknown", sessionDir: "unknown", outputs: "unknown" });
		expect(existsSync(moved)).toBe(true);
	});

	it("exports the exact shared task path extractor and does not scan prose", () => {
		const h = harness();
		const paths = extractNativeReferencePaths(
			{
				description: join(h.teamsRoot, "sessions", "worker", "in-prose.md"),
				context: {
					references: [
						{ kind: "file", target: "sessions/worker/reference.md" },
						{ kind: "url", target: "file:///tmp/local-reference.md" },
					],
				},
				spec: { scope: { paths: ["src/file.ts"] } },
			},
			{ teamsRoot: h.teamsRoot, configCwd: h.configCwd },
		);
		expect(paths).toContain(resolve(h.teamsRoot, "sessions/worker/reference.md"));
		expect(paths).toContain(resolve(h.teamsRoot, "src/file.ts"));
		expect(paths).toContain(resolve(h.configCwd, "src/file.ts"));
		expect(paths).toContain("/tmp/local-reference.md");
		expect(paths).not.toContain(join(h.teamsRoot, "sessions", "worker", "in-prose.md"));
	});
});
