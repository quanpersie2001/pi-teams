import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPiSubagentsApp, type PiSubagentsApp } from "../../extension-src/pi-teams/app/index.js";
import { MailboxService } from "../../extension-src/pi-teams/app/mailbox-service.js";
import { SessionCausalTrace } from "../../extension-src/pi-teams/app/session-causal-trace.js";
import { TaskBoardService } from "../../extension-src/pi-teams/app/task-board-service.js";
import { TaskExecutionService } from "../../extension-src/pi-teams/app/task-execution-service.js";
import { parseCausalTraceRecord } from "../../extension-src/pi-teams/domain/causal-trace.js";
import { sanitizeSettings } from "../../extension-src/pi-teams/domain/config.js";
import { teamsArtifactDir } from "../../extension-src/pi-teams/pi/registry-host.js";
import { createTaskArtifactHost } from "../../extension-src/pi-teams/pi/task-artifact-host.js";
import { createPiTeamStore } from "../../extension-src/pi-teams/pi/teams-host.js";
import { createCausalTraceFileSink } from "../../extension-src/pi-teams/pi/trace-host.js";
import { FakeBackend } from "../helpers/fake-backend.js";

const roots: string[] = [];
const apps: PiSubagentsApp[] = [];
afterEach(async () => {
	for (const app of apps.splice(0)) await app.sessionShutdown();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture() {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "causal-runtime-")));
	roots.push(root);
	const teamsRoot = teamsArtifactDir(root);
	mkdirSync(teamsRoot, { recursive: true, mode: 0o700 });
	const backend = new FakeBackend();
	const app = createPiSubagentsApp({
		sources: [],
		loader: async () => [],
		settings: sanitizeSettings({ backgroundByDefault: true }),
		backends: [backend],
		cwd: root,
		configCwd: root,
		createTeamStore: (id) => createPiTeamStore(root, id),
		createCausalTrace: (sessionId) =>
			new SessionCausalTrace({ sessionId, sink: createCausalTraceFileSink({ teamsRoot, sessionId }) }),
	});
	apps.push(app);
	return {
		root,
		teamsRoot,
		app,
		backend,
		records: (id: string) =>
			readFileSync(join(teamsRoot, "traces", "v1", `${createHash("sha256").update(id).digest("hex")}.jsonl`), "utf8")
				.trim()
				.split("\n")
				.map((line) => parseCausalTraceRecord(JSON.parse(line))),
	};
}
describe("captured causal runtime", () => {
	it("reports the disposal deadline even with a drained queue and no recorded sink failure", async () => {
		vi.useFakeTimers();
		const gate = Promise.withResolvers<void>();
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		let bytes = 0,
			records = 0;
		const trace = new SessionCausalTrace({
			sessionId: "blocked-disposal",
			sink: {
				prepare: async () => ({ bytes: 0, records: 0, lastSequence: 0 }),
				append: async (record) => {
					bytes += Buffer.byteLength(`${JSON.stringify(record)}\n`);
					records++;
					return { status: "written", usage: { bytes, records, lastSequence: record.sequence } };
				},
				flush: async () => {},
				dispose: () => gate.promise,
			},
		});
		const app = createPiSubagentsApp({
			sources: [],
			loader: async () => [],
			settings: sanitizeSettings({}),
			backends: [new FakeBackend()],
			cwd: "/trace-memory",
			configCwd: "/trace-memory",
			createCausalTrace: () => trace,
		});
		apps.push(app);
		try {
			await app.sessionStart("blocked-disposal");
			await trace.flush();
			const closing = app.sessionShutdown();
			await vi.advanceTimersByTimeAsync(5001);
			await closing;
			expect(trace.snapshot()).toMatchObject({ pending: 0, disposeFailures: 0, disposalTimedOut: true });
			expect(warn).toHaveBeenCalledWith(expect.stringContaining("incomplete"));
		} finally {
			gate.resolve();
			await trace.dispose();
			warn.mockRestore();
			vi.useRealTimers();
		}
	});

	it("joins actual board reservation, worker, promoted artifact, messages and explicit acceptance without content", async ({
		onTestFailed,
	}) => {
		const fx = fixture();
		const started = performance.now();
		let phase = "session-start";
		const spans: Array<{ phase: string; elapsedMs: number }> = [];
		const mark = (next: string) => {
			spans.push({ phase, elapsedMs: performance.now() - started });
			phase = next;
		};
		onTestFailed(() =>
			console.error(
				"[causal composition diagnostic]",
				JSON.stringify({ phase, elapsedMs: performance.now() - started, spans, trace: fx.app.causalTrace?.snapshot() }),
			),
		);
		await fx.app.sessionStart("trace-session");
		mark("board-setup");
		const trace = fx.app.causalTrace;
		const roster = fx.app.teams?.current;
		if (!trace || !roster || !fx.app.teams) throw new Error("Missing session services");
		const board = new TaskBoardService({ teamDir: fx.app.teams.teamDir, self: "lead" });
		trace.attachBoard(board);
		const execution = new TaskExecutionService({
			board,
			manager: fx.app.manager,
			artifactHandoff: createTaskArtifactHost({ root: fx.teamsRoot, teamId: roster.teamId }),
		});
		try {
			const task = board.create({ title: "SECRET_TITLE", description: "SECRET_DESCRIPTION", reviewRequested: true });
			const launched = fx.backend.nextLaunch();
			mark("execute");
			const admitted = await execution.execute(task.id, {
				actor: { name: "lead" },
				type: "general-purpose",
				name: "trace-worker",
				additionalContext: "SECRET_PROMPT",
			});
			mark("launch");
			await launched;
			mark("running");
			await vi.waitFor(() => expect(fx.app.manager.get(admitted.runId)?.status).toBe("running"));
			mark("result-write");
			const resultDir = join(
				fx.teamsRoot,
				"sessions",
				"native-context",
				"runs",
				createHash("sha256").update(admitted.runId).digest("hex"),
			);
			mkdirSync(resultDir, { recursive: true });
			const resultFile = join(resultDir, "result.md");
			writeFileSync(resultFile, "SECRET_FULL_OUTPUT");
			fx.backend.complete(admitted.runId, "SECRET_PREVIEW", undefined, { resultFile });
			mark("settlement");
			await fx.app.manager.whenSettled(admitted.runId);
			mark("promoted-output");
			expect((await execution.output(task.id, { actor: { name: "lead" }, wait: true })).result).toBe(
				"SECRET_FULL_OUTPUT",
			);
			mark("acceptance-and-mailbox");
			board.update({ id: task.id, status: "in_review" });
			board.update({
				id: task.id,
				status: "completed",
				outcome: { summary: "SECRET_SUMMARY", verification: [{ check: "SECRET_CHECK", outcome: "passed" }] },
			});
			const member = fx.app.teams.current?.members.find((item) => item.name === "trace-worker");
			if (!member?.membershipId || !fx.app.mailbox) throw new Error("Missing member");
			const worker = new MailboxService({
				teamDir: fx.app.teams.teamDir,
				teamKey: roster.teamKey,
				self: member.name,
				selfMembershipId: member.membershipId,
				causalTrace: trace,
			});
			const sent = fx.app.mailbox.send(member.name, "SECRET_MESSAGE");
			expect(sent.delivered).toBe(true);
			for (const message of worker.receive()) worker.consume(message);
			const reply = worker.send("lead", "SECRET_REPLY");
			expect(reply.delivered).toBe(true);
			for (const message of fx.app.mailbox.receive()) fx.app.mailbox.consume(message);
			mark("member-shutdown");
			await fx.app.manager.shutdownTeammate(member.name);
			mark("session-shutdown");
			await fx.app.sessionShutdown();
			mark("trace-readback");
			const rows = fx.records("trace-session");
			const bound = rows.find((row) => row.event === "task.attempt_bound");
			expect(bound).toMatchObject({ taskId: task.id, requirementRevision: 1, runId: admitted.runId, attempt: 1 });
			expect(rows.find((row) => row.event === "task.reserved")?.reservationId).toBe(bound?.reservationId);
			for (const event of ["run.queued", "run.started", "run.settled"] as const)
				expect(rows.find((row) => row.event === event)).toMatchObject({
					runId: admitted.runId,
					workerName: member.name,
					membershipId: member.membershipId,
				});
			expect(rows.find((row) => row.event === "artifact.created")).toMatchObject({
				taskId: task.id,
				runId: admitted.runId,
				requirementRevision: 1,
			});
			expect(rows.filter((row) => row.reasonCode === "accepted")).toHaveLength(1);
			if (sent.delivered)
				expect(rows.filter((row) => row.messageId === sent.id).map((row) => row.event)).toEqual([
					"message.sent",
					"message.received",
				]);
			expect(rows.some((row) => row.membershipState === "shutdown")).toBe(true);
			const serialized = JSON.stringify(rows);
			expect(serialized).not.toContain("SECRET_");
			expect(serialized).not.toContain(roster.teamKey);
			expect(serialized).not.toContain(fx.root);
			expect(rows.map((row) => row.sequence)).toEqual(rows.map((_row, index) => index + 1));
		} finally {
			execution.dispose();
			board.dispose();
		}
	});
	it("does not retarget a closed captured publisher into a replacement session", async () => {
		const fx = fixture();
		await fx.app.sessionStart("old-scope");
		const old = fx.app.causalTrace;
		await fx.app.sessionShutdown();
		await fx.app.sessionStart("new-scope");
		old?.message("sent", "late-old-message");
		await fx.app.sessionShutdown();
		expect(fx.records("new-scope").map((row) => row.event)).toEqual(["session.opened", "session.closed"]);
		expect(JSON.stringify(fx.records("old-scope"))).not.toContain("late-old-message");
	});
});
