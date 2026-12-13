// Durable board behavior and native tool surfaces (ADR 0007 §4).

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	type TaskBoardPublicationPort,
	TaskBoardService,
	type TaskBoardServiceOptions,
} from "../../extension-src/pi-teams/app/task-board-service.js";
import { type BoardTask, parseBoardTask } from "../../extension-src/pi-teams/domain/task-board.js";
import { createTeamTaskTools } from "../../extension-src/pi-teams/pi/team-task-tools.js";

const readCounter = vi.hoisted(() => ({ paths: [] as string[] }));
vi.mock("node:fs", async (importOriginal) => {
	const original = await importOriginal<typeof import("node:fs")>();
	const readFileSync = ((...args: Parameters<typeof original.readFileSync>) => {
		readCounter.paths.push(String(args[0]));
		return original.readFileSync(...args);
	}) as typeof original.readFileSync;
	return { ...original, readFileSync };
});

let root: string | undefined;
afterEach(() => {
	if (root) rmSync(root, { recursive: true, force: true });
	root = undefined;
});
function board(team: string, self: string) {
	if (!root) throw new Error("Board fixture root is not initialized");
	return new TaskBoardService({
		teamDir: join(root, team),
		self,
		...(self !== "lead" ? { selfMembershipId: `membership-${self}` } : {}),
		now: () => 42,
	});
}

describe("TaskBoardService", () => {
	it("verifies actual captured publication identity, not callback presence or a replacement receiver", () => {
		root = mkdtempSync(join(tmpdir(), "board-publication-identity-"));
		const publication: TaskBoardPublicationPort = { transact: (operation) => operation(), assertTask: () => {} };
		const guarded = new TaskBoardService({ teamDir: join(root, "guarded"), self: "lead", publication });
		expect(() => guarded.assertPublicationInstalled(publication)).not.toThrow();
		expect(() => guarded.assertPublicationInstalled({ ...publication })).toThrow();
		expect(() => board("unfenced", "lead").assertPublicationInstalled(publication)).toThrow();
		publication.assertTask = () => {};
		expect(() => guarded.assertPublicationInstalled(publication)).toThrow();
	});

	it("persists owner-only task files and makes dependency blockers disappear on completion", () => {
		root = mkdtempSync(join(tmpdir(), "task-board-"));
		const lead = board("team-a", "lead");
		const worker = board("team-a", "worker");
		const first = lead.create({ title: "First" });
		const next = lead.create({ title: "Next", dependencies: [first.id] });
		expect(statSync(join(lead.taskDir, `${first.id}.json`)).mode & 0o777).toBe(0o600);
		expect(worker.get(next.id)).toMatchObject({ status: "pending", blockedBy: [first.code] });
		expect(() => worker.update({ id: next.id, status: "in_progress" })).toThrow(/blocked/);
		worker.update({ id: first.id, status: "in_progress" });
		worker.update({ id: first.id, status: "completed" });
		expect(lead.get(next.id)).toMatchObject({ status: "pending", blockedBy: [] });
		worker.update({ id: next.id, status: "in_progress" });
	});

	it("allows the lead to release an in-review claim after attempts settle", () => {
		root = mkdtempSync(join(tmpdir(), "task-board-review-release-"));
		const lead = board("review-team", "lead");
		const worker = board("review-team", "worker");
		const task = lead.create({ title: "Review then release" });
		lead.update({ id: task.id, reviewRequested: true });
		worker.update({ id: task.id, status: "in_progress" });
		worker.update({ id: task.id, status: "in_review" });
		lead.update({ id: task.id, status: "pending" });
		expect(lead.get(task.id)?.status).toBe("pending");
		expect(lead.get(task.id)?.owner).toBeUndefined();
	});

	it("admits exactly one claimant, enforces owner release/completion, and reports lock conflicts", () => {
		root = mkdtempSync(join(tmpdir(), "task-board-"));
		const lead = board("team-a", "lead");
		const worker = board("team-a", "worker");
		const task = lead.create({ title: "Claim me" });
		worker.update({ id: task.id, status: "in_progress" });
		expect(() => lead.update({ id: task.id, status: "in_progress" })).toThrow(/owned by @worker/);
		const peer = board("team-a", "peer");
		expect(() => peer.update({ id: task.id, status: "completed" })).toThrow(/owner/);
		worker.update({ id: task.id, status: "pending" });
		lead.update({ id: task.id, status: "in_progress" });
		lead.update({ id: task.id, status: "completed" });
		expect(() => worker.update({ id: task.id, status: "in_progress" })).toThrow(/terminal/);

		const contested = lead.create({ title: "Locked" });
		const lock = join(lead.taskDir, "board.lock");
		mkdirSync(lock, { mode: 0o700 });
		try {
			expect(() => worker.update({ id: contested.id, status: "in_progress" })).toThrow(/conflict/);
		} finally {
			rmSync(lock, { recursive: true, force: true });
		}
	});

	it("isolates teams and validates dependencies against the current board", () => {
		root = mkdtempSync(join(tmpdir(), "task-board-"));
		const oldTeam = board("old", "lead");
		const task = oldTeam.create({ title: "Old team" });
		const newTeam = board("new", "lead");
		expect(newTeam.get(task.id)).toBeUndefined();
		expect(() => newTeam.create({ title: "Invalid dependency", dependencies: [task.id] })).toThrow(
			/Unknown task dependency/,
		);
		oldTeam.update({ id: task.id, status: "in_progress" });
		expect(JSON.parse(readFileSync(join(oldTeam.taskDir, `${task.id}.json`), "utf8")).owner).toBe("lead");
		expect(newTeam.list()).toEqual([]);
	});

	it("allocates sequential codes and accepts codes or UUIDs interchangeably", () => {
		root = mkdtempSync(join(tmpdir(), "task-board-"));
		const lead = board("team-a", "lead");
		const first = lead.create({ title: "First" });
		const second = lead.create({ title: "Second", dependencies: ["T1"] });
		const third = lead.create({ title: "Third", dependencies: [first.id, "T2"] });
		expect([first.code, second.code, third.code]).toEqual(["T1", "T2", "T3"]);
		expect(second.dependencies).toEqual(["T1"]);
		expect(JSON.parse(readFileSync(join(lead.taskDir, `${second.id}.json`), "utf8")).dependencies).toEqual([first.id]);
		expect(() => lead.create({ title: "Bad", dependencies: ["T9"] })).toThrow("Unknown task dependency: T9");
		expect(() => lead.update({ id: "T9", status: "in_progress" })).toThrow("Unknown task: T9");
		lead.update({ id: "T1", status: "in_progress" });
		expect(lead.get(first.id)).toMatchObject({ status: "in_progress", owner: "lead" });
		lead.update({ id: first.id, status: "completed" });
		expect(lead.get("T3")).toMatchObject({ blockedBy: ["T2"] });
	});

	it("edits descriptions while pending only", () => {
		root = mkdtempSync(join(tmpdir(), "task-board-"));
		const lead = board("team-a", "lead");
		const worker = board("team-a", "worker");
		lead.create({ title: "Draft", description: "Old" });
		expect(worker.edit({ id: "T1", description: "New" })).toMatchObject({ code: "T1", description: "New" });
		worker.update({ id: "T1", status: "in_progress" });
		expect(() => lead.edit({ id: "T1", description: "Later" })).toThrow(
			'Only pending tasks can be edited: T1 "Draft" is in_progress',
		);
	});

	it("cancels pending tasks without dependents and keeps them listed", () => {
		root = mkdtempSync(join(tmpdir(), "task-board-"));
		const lead = board("team-a", "lead");
		const first = lead.create({ title: "First" });
		lead.create({ title: "Second", dependencies: [first.id] });
		lead.create({ title: "Third", dependencies: ["T1"] });
		lead.create({ title: "Fourth" });
		expect(() => lead.cancel({ id: "T1" })).toThrow('Cannot cancel T1 "First" - it is a dependency of: T2, T3');
		lead.update({ id: "T4", status: "in_progress" });
		expect(() => lead.cancel({ id: "T4" })).toThrow('Only pending tasks can be cancelled: T4 "Fourth" is in_progress');
		expect(lead.cancel({ id: "T3" })).toMatchObject({ code: "T3", status: "cancelled" });
		expect(lead.list().map((task) => [task.code, task.status])).toEqual([
			["T1", "pending"],
			["T2", "pending"],
			["T3", "cancelled"],
			["T4", "in_progress"],
		]);
	});

	it("rejects cancelling through update", () => {
		root = mkdtempSync(join(tmpdir(), "task-board-"));
		const lead = board("team-a", "lead");
		lead.create({ title: "No shortcuts" });
		expect(() => lead.update({ id: "T1", status: "cancelled" })).toThrow(/tasks_cancel/);
		expect(lead.get("T1")).toMatchObject({ status: "pending" });
	});

	it("teaches recovery for pending complete/release errors and retires via cancel", () => {
		root = mkdtempSync(join(tmpdir(), "task-board-"));
		const lead = board("team-a", "lead");
		const mistaken = lead.create({ title: "Mistaken" });
		expect(() => lead.update({ id: mistaken.id, status: "completed" })).toThrow(/claim it first/);
		expect(() => lead.update({ id: mistaken.id, status: "pending" })).toThrow(/owner or lead coordinator can release/);
		expect(lead.cancel({ id: mistaken.id })).toMatchObject({ status: "cancelled" });

		const claimed = lead.create({ title: "Claimed then retired" });
		lead.update({ id: claimed.id, status: "in_progress" });
		expect(() => lead.cancel({ id: claimed.id })).toThrow(/Only pending tasks can be cancelled/);
		lead.update({ id: claimed.id, status: "pending" });
		expect(lead.cancel({ id: claimed.id })).toMatchObject({ status: "cancelled" });

		const blocker = lead.create({ title: "Blocker" });
		lead.create({ title: "Dependent", dependencies: [blocker.id] });
		expect(() => lead.cancel({ id: blocker.id })).toThrow(/dependency of/);
	});

	it("reads each dependency once per list/get operation on a 100-task chain", () => {
		root = mkdtempSync(join(tmpdir(), "task-board-snapshot-"));
		const lead = board("snapshot", "lead");
		for (let index = 1; index <= 100; index++) {
			const id = `task-${index}`;
			writeFileSync(
				join(lead.taskDir, `${id}.json`),
				JSON.stringify({
					schemaVersion: 2,
					id,
					code: `T${index}`,
					title: `Task ${index}`,
					status: "pending",
					dependencies: index === 1 ? [] : [`task-${index - 1}`],
					requirementRevision: 1,
					spec: {},
					context: {},
					attempts: [],
					createdAt: index,
					updatedAt: index,
				}),
			);
		}

		const boardReads = () =>
			readCounter.paths.filter((file) => dirname(file) === lead.taskDir && basename(file).endsWith(".json")).length;
		try {
			readCounter.paths.length = 0;
			expect(lead.list()).toHaveLength(100);
			expect(boardReads()).toBe(100);

			readCounter.paths.length = 0;
			expect(lead.get("T100")).toMatchObject({ code: "T100", blockedBy: ["T99"] });
			expect(boardReads()).toBe(100);
		} finally {
			readCounter.paths.length = 0;
		}
	});

	it("keeps legacy codeless task files addressable by UUID", () => {
		root = mkdtempSync(join(tmpdir(), "task-board-"));
		const lead = board("legacy-team", "lead");
		const legacyId = "legacy-0001";
		writeFileSync(
			join(lead.taskDir, `${legacyId}.json`),
			JSON.stringify({
				id: legacyId,
				title: "Legacy",
				status: "pending",
				dependencies: [],
				createdAt: 1,
				updatedAt: 1,
			}),
			{ mode: 0o600 },
		);
		const modern = lead.create({ title: "Modern", dependencies: [legacyId] });
		expect(modern.code).toBe("T1");
		expect(modern.dependencies).toEqual([legacyId]);
		expect(lead.get(legacyId)).toMatchObject({ id: legacyId, title: "Legacy" });
		expect(modern.blockedBy).toEqual([legacyId]);
		lead.update({ id: legacyId, status: "in_progress" });
		lead.update({ id: legacyId, status: "completed" });
		expect(lead.get(modern.id)?.blockedBy).toEqual([]);
		expect(lead.list().map((task) => task.code ?? task.id)).toEqual([modern.code, legacyId]);
	});

	it("binds tool mutations to the current team after a session switch", async () => {
		root = mkdtempSync(join(tmpdir(), "task-board-"));
		const previous = board("previous", "lead");
		const task = previous.create({ title: "Owned in the previous session" });
		previous.update({ id: task.id, status: "in_progress" });
		let current: TaskBoardService | undefined = previous;
		const update = createTeamTaskTools(() => current).find((tool) => tool.name === "tasks_update");
		if (!update) throw new Error("Task update tool is unavailable");
		current = board("current", "lead");
		await expect(
			update.execute("call", { id: task.id, status: "completed" }, undefined, undefined, undefined as never),
		).rejects.toThrow();
		expect(previous.get(task.id)).toMatchObject({ status: "in_progress", owner: "lead" });
		current = undefined;
		await expect(
			update.execute("call", { id: task.id, status: "completed" }, undefined, undefined, undefined as never),
		).rejects.toThrow();
	});
	it("persists and validates optional reservation-to-claim association without requiring it in legacy files", () => {
		root = mkdtempSync(join(tmpdir(), "task-board-claim-association-"));
		const lead = board("association", "lead");
		const task = lead.create({ title: "Associated" });
		lead.reserveExecution(task.id, "reservation-1", "worker", true);
		const persisted = JSON.parse(readFileSync(join(lead.taskDir, `${task.id}.json`), "utf8"));
		expect(lead.get(task.id)?.ownerReservationId).toBe("reservation-1");
		expect(parseBoardTask(persisted)?.ownerReservationId).toBe("reservation-1");
		for (const ownerReservationId of ["", 1, "missing-reservation"])
			expect(parseBoardTask({ ...persisted, ownerReservationId })).toBeUndefined();
		expect(parseBoardTask({ ...persisted, owner: "different-owner" })).toBeUndefined();
		delete persisted.ownerReservationId;
		expect(parseBoardTask(persisted)?.ownerReservationId).toBeUndefined();
		expect(parseBoardTask(persisted)?.id).toBe(task.id);
	});
	it("restores prior claim association on reservation rollback and clears it on release and completion", () => {
		root = mkdtempSync(join(tmpdir(), "task-board-claim-rollback-"));
		const lead = board("association", "lead");
		const task = lead.create({ title: "Associated" });
		lead.reserveExecution(task.id, "reservation-1", "lead", true, undefined, undefined, "lead-member");
		lead.settleAttempt(task.id, "reservation-1", { status: "completed", settledAt: 42 });
		const next = lead.reserveExecution(task.id, "reservation-2", "worker", true, undefined, undefined, "worker-member");
		expect(lead.get(task.id)?.ownerReservationId).toBe("reservation-2");
		lead.rollbackReservation(task.id, "reservation-2", "spawn rejected", next.previous);
		expect(lead.get(task.id)).toMatchObject({
			owner: "lead",
			ownerMembershipId: "lead-member",
			ownerReservationId: "reservation-1",
		});
		lead.update({ id: task.id, status: "pending" });
		expect(lead.get(task.id)?.ownerReservationId).toBeUndefined();
		lead.update({ id: task.id, status: "in_progress" });
		expect(lead.get(task.id)?.ownerReservationId).toBeUndefined();
		lead.reserveAttempt(task.id, "reservation-3");
		lead.settleAttempt(task.id, "reservation-3", { status: "completed", settledAt: 42 });
		lead.update({ id: task.id, status: "completed" });
		expect(lead.get(task.id)?.ownerReservationId).toBeUndefined();
	});

	it("holds publication before board.lock and through each data commit", () => {
		root = mkdtempSync(join(tmpdir(), "task-board-publication-order-"));
		const events: string[] = [];
		let insideGate = false;
		let boardService!: TaskBoardService;
		let lastAsserted: { id: string; title: string } | undefined;
		const publication: TaskBoardPublicationPort = {
			transact<T>(operation: () => T): T {
				expect(insideGate).toBe(false);
				expect(existsSync(join(boardService.taskDir, "board.lock"))).toBe(false);
				insideGate = true;
				events.push("gate-enter");
				try {
					const result = operation();
					events.push("data-committed");
					if (!lastAsserted) throw new Error("Expected a task assertion before commit");
					expect(JSON.parse(readFileSync(join(boardService.taskDir, `${lastAsserted.id}.json`), "utf8"))).toMatchObject(
						{ title: lastAsserted.title },
					);
					return result;
				} finally {
					insideGate = false;
					events.push("gate-exit");
				}
			},
			assertTask(task: Readonly<BoardTask>): void {
				expect(insideGate).toBe(true);
				expect(existsSync(join(boardService.taskDir, "board.lock"))).toBe(true);
				lastAsserted = { id: task.id, title: task.title };
				events.push(`assert:${task.title}`);
				(task as BoardTask).title = "validator-local mutation";
			},
		};
		boardService = new TaskBoardService({ teamDir: join(root, "team"), self: "lead", publication });

		const task = boardService.create({ title: "Created under both gates" });
		expect(events).toEqual(["gate-enter", "assert:Created under both gates", "data-committed", "gate-exit"]);
		expect(readFileSync(join(boardService.taskDir, `${task.id}.json`), "utf8")).toContain("Created under both gates");

		events.length = 0;
		boardService.update({ id: task.id, title: "Updated under both gates" });
		expect(events).toEqual(["gate-enter", "assert:Updated under both gates", "data-committed", "gate-exit"]);
	});

	it("validates linked root-first reservation writes inside both gates and never refunds a consumed slot", () => {
		root = mkdtempSync(join(tmpdir(), "task-board-publication-linked-"));
		let insideGate = false;
		let boardService!: TaskBoardService;
		let refusedTaskId: string | undefined;
		const assertedIds: string[] = [];
		const publication: TaskBoardPublicationPort = {
			transact<T>(operation: () => T): T {
				insideGate = true;
				try {
					return operation();
				} finally {
					insideGate = false;
				}
			},
			assertTask(task: Readonly<BoardTask>): void {
				expect(insideGate).toBe(true);
				expect(existsSync(join(boardService.taskDir, "board.lock"))).toBe(true);
				assertedIds.push(task.id);
				if (task.id === refusedTaskId && task.attempts.some((attempt) => attempt.status === "running"))
					throw new Error("refused linked child write");
			},
		};
		boardService = new TaskBoardService({ teamDir: join(root, "team"), self: "lead", publication });
		const original = boardService.create({ title: "Original" });
		const linked = boardService.create({ title: "Linked", continuationOf: original.id });

		assertedIds.length = 0;
		boardService.reserveExecution(linked.id, "linked-initial", "lead", true, undefined, undefined, "lead-member");
		expect(assertedIds).toEqual([original.id, linked.id]);
		boardService.settleAttempt(linked.id, "linked-initial", { status: "failed", settledAt: 42 });
		boardService.update({ id: linked.id, status: "pending" });

		const childBefore = readFileSync(join(boardService.taskDir, `${linked.id}.json`), "utf8");
		assertedIds.length = 0;
		refusedTaskId = linked.id;
		expect(() =>
			boardService.reserveExecution(linked.id, "linked-corrective", "lead", true, undefined, undefined, "lead-member"),
		).toThrow("refused linked child write");
		expect(assertedIds).toEqual([original.id, linked.id]);
		expect(readFileSync(join(boardService.taskDir, `${linked.id}.json`), "utf8")).toBe(childBefore);
		expect(
			JSON.parse(readFileSync(join(boardService.taskDir, `${original.id}.json`), "utf8")).recoveryBudget,
		).toMatchObject({ initialReserved: true, correctiveReserved: 1 });
	});

	it("leaves task content unchanged when create or update publication is refused", () => {
		root = mkdtempSync(join(tmpdir(), "task-board-publication-refusal-"));
		let refuse = false;
		const publication: TaskBoardPublicationPort = {
			transact<T>(operation: () => T): T {
				return operation();
			},
			assertTask(task: Readonly<BoardTask>): void {
				if (refuse && task.title.includes("refused")) throw new Error("private reference refused");
			},
		};
		const boardService = new TaskBoardService({ teamDir: join(root, "team"), self: "lead", publication });
		const task = boardService.create({ title: "Stable content" });
		const file = join(boardService.taskDir, `${task.id}.json`);
		const before = readFileSync(file, "utf8");
		refuse = true;
		expect(() => boardService.create({ title: "create refused" })).toThrow("private reference refused");
		expect(() => boardService.update({ id: task.id, title: "update refused" })).toThrow("private reference refused");
		expect(readFileSync(file, "utf8")).toBe(before);
		expect(boardService.list()).toHaveLength(1);
	});

	it("keeps the original publication function identities and receiver after options mutation", () => {
		root = mkdtempSync(join(tmpdir(), "task-board-publication-capture-"));
		const original = {
			calls: [] as string[],
			transact<T>(this: { calls: string[]; label: string }, operation: () => T): T {
				this.calls.push(this.label);
				return operation();
			},
			assertTask(this: { calls: string[]; label: string }, _task: Readonly<BoardTask>): void {
				this.calls.push(this.label);
			},
			label: "original",
		};
		const replacement = {
			calls: 0,
			transact<T>(operation: () => T): T {
				this.calls++;
				return operation();
			},
			assertTask(): void {
				this.calls++;
			},
		};
		const options: TaskBoardServiceOptions = { teamDir: join(root, "team"), self: "lead", publication: original };
		const boardService = new TaskBoardService(options);
		original.transact = replacement.transact.bind(replacement) as typeof original.transact;
		original.assertTask = replacement.assertTask.bind(replacement) as typeof original.assertTask;
		options.publication = replacement as unknown as TaskBoardPublicationPort;

		boardService.create({ title: "Captured original" });
		expect(original.calls).toEqual(["original", "original"]);
		expect(replacement.calls).toBe(0);
	});

	it("rejects misconfigured, asynchronous, deferred, and replayed publication operations", () => {
		root = mkdtempSync(join(tmpdir(), "task-board-publication-invalid-"));
		const teamDir = join(root, "misconfigured");
		const missingAssertion = {
			transact<T>(operation: () => T): T {
				return operation();
			},
		};
		expect(() => new TaskBoardService({ teamDir, self: "lead", publication: missingAssertion as never })).toThrow(
			/callable transact and assertTask/,
		);
		expect(existsSync(join(teamDir, "tasks"))).toBe(false);

		const asyncTeamDir = join(root, "async");
		const asynchronous = {
			async transact<T>(operation: () => T): Promise<T> {
				return operation();
			},
			assertTask(): void {},
		};
		expect(
			() => new TaskBoardService({ teamDir: asyncTeamDir, self: "lead", publication: asynchronous as never }),
		).toThrow(/must be synchronous/);
		expect(existsSync(join(asyncTeamDir, "tasks"))).toBe(false);

		let deferred: (() => unknown) | undefined;
		const deferredPort: TaskBoardPublicationPort = {
			transact<T>(operation: () => T): T {
				deferred = operation;
				return undefined as T;
			},
			assertTask(): void {},
		};
		const deferredBoard = new TaskBoardService({
			teamDir: join(root, "deferred"),
			self: "lead",
			publication: deferredPort,
		});
		expect(() => deferredBoard.create({ title: "Must not run later" })).toThrow(/invoke its operation synchronously/);
		expect(() => deferred?.()).toThrow(/closed or already invoked/);
		expect(deferredBoard.list()).toEqual([]);

		const replayPort: TaskBoardPublicationPort = {
			transact<T>(operation: () => T): T {
				const result = operation();
				try {
					operation();
				} catch {
					// A transaction adapter may swallow the replay attempt; the service still detects it.
				}
				return result;
			},
			assertTask(): void {},
		};
		const replayBoard = new TaskBoardService({ teamDir: join(root, "replay"), self: "lead", publication: replayPort });
		expect(() => replayBoard.create({ title: "Only one operation" })).toThrow(/exactly once synchronously/);
		expect(replayBoard.list().map((task) => task.title)).toEqual(["Only one operation"]);
	});

	it("rejects asynchronous assertion results before creating task data and sinks rejection", async () => {
		root = mkdtempSync(join(tmpdir(), "task-board-publication-async-assert-"));
		const publication = {
			transact<T>(operation: () => T): T {
				return operation();
			},
			assertTask(): Promise<never> {
				return Promise.reject(new Error("async assertion rejection"));
			},
		};
		const boardService = new TaskBoardService({
			teamDir: join(root, "team"),
			self: "lead",
			publication: publication as never,
		});
		expect(() => boardService.create({ title: "Async assertion" })).toThrow(/assertTask must be synchronous/);
		expect(boardService.list()).toEqual([]);
		await Promise.resolve();
	});
});
