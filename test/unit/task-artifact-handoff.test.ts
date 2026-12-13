import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TaskBoardService } from "../../extension-src/pi-teams/app/task-board-service.js";
import { TaskExecutionService } from "../../extension-src/pi-teams/app/task-execution-service.js";
import { createTaskArtifactHost } from "../../extension-src/pi-teams/pi/task-artifact-host.js";

const roots: string[] = [];
const teamId = "team-test";
function fixture() {
	const root = mkdtempSync(join(tmpdir(), "task-artifact-handoff-"));
	roots.push(root);
	const teamsRoot = join(root, "teams");
	mkdirSync(teamsRoot);
	const runId = "run-artifact-1";
	const runKey = createHash("sha256").update(runId).digest("hex");
	const source = join(teamsRoot, "sessions", "child-1", "runs", runKey, "result.md");
	mkdirSync(join(source, ".."), { recursive: true });
	writeFileSync(source, "durable child result", { mode: 0o600 });
	return { root, teamsRoot, runId, runKey, source };
}
function taskBoard(root: string) {
	const board = new TaskBoardService({ teamDir: join(root, "t", teamId), self: "lead" });
	const task = board.create({ title: "Artifact handoff" });
	board.update({ id: task.id, status: "in_progress" });
	return { board, task };
}
function terminalRun(runId: string, resultFile: string, status: "completed" | "stopped" = "completed") {
	return {
		id: runId,
		status,
		completedAt: 100,
		result: "short inline preview",
		resultFile,
	} as never;
}
function managerFixture(run: ReturnType<typeof terminalRun> | undefined = undefined) {
	const listeners = new Set<(event: never) => void>();
	return {
		listeners,
		manager: {
			subscribe(listener: (event: never) => void) {
				listeners.add(listener);
				return () => listeners.delete(listener);
			},
			get: vi.fn((id: string) => (run && (run as { id: string }).id === id ? run : undefined)),
			getHistoricalRun: () => undefined,
			teammateMembershipId: () => undefined,
			spawn: vi.fn(async () => ({ id: "run-artifact-1" })),
			getResult: vi.fn(async () => "manager-private result"),
			markResultConsumed: vi.fn(),
			stop: vi.fn(async () => true),
		},
	};
}
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("task artifact handoff host", () => {
	it("publishes an immutable manifest idempotently and reads after source deletion", async () => {
		const { teamsRoot, runId, source } = fixture();
		const host = createTaskArtifactHost({ root: teamsRoot, teamId, now: () => 123 });
		const request = { taskId: "task-1", runId, requirementRevision: 4, sourcePath: source };
		const first = await host.promote(request);
		const second = await host.promote(request);
		expect(second).toEqual(first);
		expect(first).toMatchObject({
			version: 1,
			teamId,
			taskId: "task-1",
			runId,
			requirementRevision: 4,
			createdAt: 123,
			artifacts: [
				{
					kind: "result",
					path: `t/${teamId}/tasks/task-1/artifacts/${createHash("sha256").update(runId).digest("hex")}/result.md`,
					sha256: createHash("sha256").update("durable child result").digest("hex"),
					bytes: Buffer.byteLength("durable child result"),
				},
			],
		});
		rmSync(source);
		expect(await host.read("task-1", runId)).toMatchObject({ result: "durable child result", manifest: first });
	});

	it("refuses changed bytes and requirement revisions for an already-owned run", async () => {
		const { teamsRoot, runId, source } = fixture();
		const host = createTaskArtifactHost({ root: teamsRoot, teamId, now: () => 123 });
		const request = { taskId: "task-1", runId, requirementRevision: 4, sourcePath: source };
		await host.promote(request);
		writeFileSync(source, "changed child result");
		await expect(host.promote(request)).rejects.toThrow(/different content|conflicts/);
		writeFileSync(source, "durable child result");
		await expect(host.promote({ ...request, requirementRevision: 5 })).rejects.toThrow(/requirement snapshot/);
		expect((await host.read("task-1", runId))?.manifest.requirementRevision).toBe(4);
	});

	it("rejects outside, symlinked, missing, corrupt, and oversized data without truncation", async () => {
		const { root, teamsRoot, runId, source } = fixture();
		const host = createTaskArtifactHost({ root: teamsRoot, teamId, maxArtifactBytes: 64 });
		const outside = join(root, "outside-result.md");
		writeFileSync(outside, "outside");
		const sourceLink = join(
			teamsRoot,
			"sessions",
			"child-1",
			"runs",
			createHash("sha256").update("run-link").digest("hex"),
			"result.md",
		);
		mkdirSync(join(sourceLink, ".."), { recursive: true });
		symlinkSync(outside, sourceLink);
		await expect(
			host.promote({ taskId: "task-1", runId: "run-link", requirementRevision: 1, sourcePath: sourceLink }),
		).rejects.toThrow(/regular file/);
		await expect(
			host.promote({ taskId: "task-1", runId, requirementRevision: 1, sourcePath: outside }),
		).rejects.toThrow(/outside the managed teams root|managed result/);
		await expect(host.read("task-1", runId)).resolves.toBeUndefined();
		writeFileSync(source, "x".repeat(65));
		await expect(host.promote({ taskId: "task-1", runId, requirementRevision: 1, sourcePath: source })).rejects.toThrow(
			/exceeds the 64-byte limit/,
		);
		expect(readFileSync(source, "utf8")).toBe("x".repeat(65));
	});

	it("rejects a nested lookalike outside the exact managed session layout", async () => {
		const { teamsRoot, runId, runKey } = fixture();
		const lookalike = join(teamsRoot, "sessions", "child-1", "workspace", "runs", runKey, "result.md");
		mkdirSync(join(lookalike, ".."), { recursive: true });
		writeFileSync(lookalike, "not a managed result");
		const host = createTaskArtifactHost({ root: teamsRoot, teamId });
		await expect(
			host.promote({ taskId: "task-1", runId, requirementRevision: 1, sourcePath: lookalike }),
		).rejects.toThrow(/managed result/);
	});

	it("fails closed on missing or corrupted promoted content", async () => {
		const { teamsRoot, runId, source, runKey } = fixture();
		const host = createTaskArtifactHost({ root: teamsRoot, teamId });
		await host.promote({ taskId: "task-1", runId, requirementRevision: 1, sourcePath: source });
		const output = join(teamsRoot, "t", teamId, "tasks", "task-1", "artifacts", runKey, "result.md");
		rmSync(output);
		await expect(host.read("task-1", runId)).rejects.toThrow(/ENOENT/);
		writeFileSync(output, "corrupted");
		await expect(host.read("task-1", runId)).rejects.toThrow(/digest check/);
		writeFileSync(output, "durable child result");
		const manifest = join(teamsRoot, "t", teamId, "tasks", "task-1", "artifacts", runKey, "manifest.json");
		writeFileSync(manifest, "{");
		await expect(host.read("task-1", runId)).rejects.toThrow(/manifest is malformed/);
	});

	it("leaves the managed source untouched when destination promotion is blocked", async () => {
		const { root, teamsRoot, runId, source } = fixture();
		const outside = join(root, "outside");
		mkdirSync(outside);
		symlinkSync(outside, join(teamsRoot, "t"));
		const host = createTaskArtifactHost({ root: teamsRoot, teamId });
		await expect(host.promote({ taskId: "task-1", runId, requirementRevision: 1, sourcePath: source })).rejects.toThrow(
			/symlink|directory/,
		);
		expect(readFileSync(source, "utf8")).toBe("durable child result");
		expect(readdirSync(outside)).toEqual([]);
	});
});

describe("task execution artifact handoff", () => {
	it("hands off stopped partial output before settlement and prefers it to a live manager record", async () => {
		const { teamsRoot, runId, source } = fixture();
		const { board, task } = taskBoard(teamsRoot);
		const manager = managerFixture();
		const service = new TaskExecutionService({
			board,
			manager: manager.manager as never,
			artifactHandoff: createTaskArtifactHost({ root: teamsRoot, teamId }),
		});
		try {
			await service.execute(task.id, { actor: { name: "lead" }, type: "worker" });
			for (const listener of manager.listeners)
				listener({
					event: "stopped",
					agentId: runId,
					result: "partial preview",
					resultFile: source,
					status: "stopped",
					completedAt: 101,
				} as never);
			const output = await service.output(task.id, { actor: { name: "lead", coordinator: true } });
			const attempt = board.get(task.id)?.attempts[0];
			expect(output.result).toBe("durable child result");
			expect(attempt).toMatchObject({
				status: "stopped",
				resultFile: `t/${teamId}/tasks/${task.id}/artifacts/${createHash("sha256").update(runId).digest("hex")}/result.md`,
				partialResult: "partial preview",
			});
			expect(manager.manager.markResultConsumed).toHaveBeenCalledWith(runId);
			rmSync(source);
			expect((await service.output(task.id, { actor: { name: "lead", coordinator: true } })).result).toBe(
				"durable child result",
			);
		} finally {
			service.dispose();
			board.dispose();
		}
	});

	it("reads a validated promoted artifact while manager history still exists", async () => {
		const { teamsRoot, runId, source } = fixture();
		const { board, task } = taskBoard(teamsRoot);
		const attempt = board.reserveAttempt(task.id, runId);
		if (!attempt.reservationId) throw new Error("Expected reservation ID");
		const host = createTaskArtifactHost({ root: teamsRoot, teamId });
		const manifest = await host.promote({
			taskId: task.id,
			runId,
			requirementRevision: attempt.requirementRevision,
			sourcePath: source,
		});
		const resultFile = manifest.artifacts[0]?.path;
		if (!resultFile) throw new Error("Expected promoted result artifact");
		board.settleAttempt(task.id, attempt.reservationId, {
			status: "completed",
			settledAt: 100,
			resultFile,
			result: { summary: "preview", artifacts: [resultFile] },
		});
		const manager = managerFixture(terminalRun(runId, source));
		const service = new TaskExecutionService({ board, manager: manager.manager as never, artifactHandoff: host });
		try {
			rmSync(source);
			expect(await service.output(task.id, { actor: { name: "lead", coordinator: true } })).toMatchObject({
				result: "durable child result",
			});
			expect(manager.manager.getResult).not.toHaveBeenCalled();
			expect(manager.manager.markResultConsumed).toHaveBeenCalledWith(runId);
		} finally {
			service.dispose();
			board.dispose();
		}
	});

	it.each([false, true])(
		"keeps settled legacy output readable without attempting to resettle it (wait=%s)",
		async (wait) => {
			const { teamsRoot, runId, source } = fixture();
			const { board, task } = taskBoard(teamsRoot);
			const attempt = board.reserveAttempt(task.id, runId);
			board.settleAttempt(task.id, attempt.reservationId ?? runId, {
				status: "completed",
				settledAt: 100,
				resultFile: source,
			});
			const before = board.get(task.id)?.attempts;
			const manager = managerFixture(terminalRun(runId, source));
			const service = new TaskExecutionService({
				board,
				manager: manager.manager as never,
				artifactHandoff: createTaskArtifactHost({ root: teamsRoot, teamId }),
			});
			try {
				expect(await service.output(task.id, { actor: { name: "lead", coordinator: true }, wait })).toMatchObject({
					result: "manager-private result",
				});
				expect(board.get(task.id)?.attempts).toEqual(before);
			} finally {
				service.dispose();
				board.dispose();
			}
		},
	);

	it("hands off a terminal event after run binding failed without losing its reservation identity", async () => {
		const { teamsRoot, runId, source } = fixture();
		const { board, task } = taskBoard(teamsRoot);
		const manager = managerFixture();
		const binding = vi.spyOn(board, "bindAttempt").mockImplementation(() => {
			throw new Error("injected binding failure");
		});
		const service = new TaskExecutionService({
			board,
			manager: manager.manager as never,
			artifactHandoff: createTaskArtifactHost({ root: teamsRoot, teamId }),
		});
		try {
			await expect(service.execute(task.id, { actor: { name: "lead" }, type: "worker" })).rejects.toThrow(
				/binding failure/,
			);
			const reserved = board.get(task.id)?.attempts[0];
			expect(reserved?.runId).toBe(reserved?.reservationId);
			for (const listener of manager.listeners)
				listener({
					event: "completed",
					agentId: runId,
					result: "preview",
					resultFile: source,
					status: "completed",
					completedAt: 101,
				} as never);
			await vi.waitFor(() =>
				expect(board.get(task.id)?.attempts[0]).toMatchObject({
					status: "completed",
					runId,
					reservationId: reserved?.reservationId,
				}),
			);
			expect((await service.output(task.id, { actor: { name: "lead", coordinator: true } })).result).toBe(
				"durable child result",
			);
		} finally {
			binding.mockRestore();
			service.dispose();
			board.dispose();
		}
	});

	it("does not settle a board after disposal while promotion was in flight", async () => {
		const { teamsRoot, runId, source } = fixture();
		const { board, task } = taskBoard(teamsRoot);
		const manager = managerFixture();
		const host = createTaskArtifactHost({ root: teamsRoot, teamId });
		const gate = Promise.withResolvers<void>();
		const port = {
			read: host.read,
			promote: vi.fn(async (input: Parameters<typeof host.promote>[0]) => {
				await gate.promise;
				return host.promote(input);
			}),
		};
		const service = new TaskExecutionService({ board, manager: manager.manager as never, artifactHandoff: port });
		try {
			await service.execute(task.id, { actor: { name: "lead" }, type: "worker" });
			const settle = vi.spyOn(board, "settleAttempt");
			for (const listener of manager.listeners)
				listener({ event: "completed", agentId: runId, resultFile: source, status: "completed" } as never);
			expect(port.promote).toHaveBeenCalledTimes(1);
			service.dispose();
			gate.resolve();
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(settle).not.toHaveBeenCalled();
			expect(board.get(task.id)?.attempts[0]?.status).toBe("running");
		} finally {
			gate.resolve();
			service.dispose();
			board.dispose();
		}
	});

	it("keeps a failed handoff attempt unresolved and never reports its preview as accepted output", async () => {
		const { teamsRoot, runId, source } = fixture();
		const { board, task } = taskBoard(teamsRoot);
		const attempt = board.reserveAttempt(task.id, runId);
		const manager = managerFixture(terminalRun(runId, source));
		const port = {
			promote: vi.fn(async () => {
				throw new Error("injected promotion failure");
			}),
			read: vi.fn(async () => undefined),
		};
		const service = new TaskExecutionService({ board, manager: manager.manager as never, artifactHandoff: port });
		try {
			const output = await service.output(task.id, { actor: { name: "lead", coordinator: true } });
			expect(port.promote).toHaveBeenCalledWith(
				expect.objectContaining({
					taskId: task.id,
					runId,
					requirementRevision: attempt.requirementRevision,
					sourcePath: source,
				}),
			);
			expect(output).toMatchObject({ error: expect.stringContaining("handoff is unresolved") });
			expect(output.result).toBeUndefined();
			expect(board.get(task.id)?.attempts[0]).toMatchObject({ status: "running", runId });
			expect(readFileSync(source, "utf8")).toBe("durable child result");
			expect(manager.manager.getResult).not.toHaveBeenCalled();
		} finally {
			service.dispose();
			board.dispose();
		}
	});
});
