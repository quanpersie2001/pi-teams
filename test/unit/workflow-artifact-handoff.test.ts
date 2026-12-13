import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createWorkflowArtifactHost } from "../../extension-src/pi-teams/pi/workflow-artifact-host.js";

const roots: string[] = [];
const sessionId = "parent-session-1";
const teamId = "team-workflow-1";
const runId = "run-workflow-1";

function fixture(id = runId) {
	const root = mkdtempSync(join(tmpdir(), "workflow-artifact-handoff-"));
	roots.push(root);
	const teamsRoot = join(root, "teams");
	mkdirSync(teamsRoot);
	const runKey = createHash("sha256").update(id).digest("hex");
	const source = join(teamsRoot, "sessions", "child-session-1", "runs", runKey, "result.md");
	mkdirSync(join(source, ".."), { recursive: true });
	writeFileSync(source, "partial durable result after stop\n", { mode: 0o600 });
	return { root, teamsRoot, runKey, source, runId: id };
}

function request(sourcePath: string, id = runId) {
	return {
		runId: id,
		sessionId,
		teamId,
		status: "stopped" as const,
		run: { type: "research", description: "Investigate the request", teammateName: "analyst" },
		startedAt: 10,
		completedAt: 20,
		sourcePath,
	};
}

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("workflow artifact handoff host", () => {
	it("promotes stopped partial output once and looks it up using only runId", async () => {
		const { teamsRoot, source, runKey } = fixture();
		const host = createWorkflowArtifactHost({ root: teamsRoot, now: () => 30 });
		const input = request(source);
		const first = await host.promote(input);
		const second = await host.promote(input);
		expect(second).toEqual(first);
		expect(first).toMatchObject({
			version: 1,
			runId,
			sessionId,
			teamId,
			status: "stopped",
			run: { type: "research", description: "Investigate the request", teammateName: "analyst" },
			startedAt: 10,
			completedAt: 20,
			createdAt: 30,
			origin: "managed-result-file",
			artifact: {
				kind: "result",
				path: `artifacts/workflows/v1/${runKey}/result.md`,
				sha256: createHash("sha256").update("partial durable result after stop\n").digest("hex"),
				bytes: Buffer.byteLength("partial durable result after stop\n"),
			},
		});
		expect(Object.keys(first).sort()).toEqual(
			[
				"artifact",
				"completedAt",
				"createdAt",
				"origin",
				"run",
				"runId",
				"sessionId",
				"startedAt",
				"status",
				"teamId",
				"version",
			].sort(),
		);
		rmSync(source);
		expect(await host.read(runId)).toEqual({ manifest: first, result: "partial durable result after stop\n" });
	});

	it("rejects conflicting result bytes and any run/session/team identity change", async () => {
		const { teamsRoot, source } = fixture();
		const host = createWorkflowArtifactHost({ root: teamsRoot, now: () => 30 });
		const input = request(source);
		await host.promote(input);
		writeFileSync(source, "different partial output");
		await expect(host.promote(input)).rejects.toThrow(/different content|conflicts/);
		writeFileSync(source, "partial durable result after stop\n");
		await expect(host.promote({ ...input, sessionId: "different-session" })).rejects.toThrow(/conflicts/);
		await expect(host.promote({ ...input, teamId: "different-team" })).rejects.toThrow(/conflicts/);
		await expect(host.promote({ ...input, status: "completed" })).rejects.toThrow(/conflicts/);
		expect((await host.read(runId))?.manifest.sessionId).toBe(sessionId);
	});

	it("accepts only the exact managed five-segment result path and refuses symlinks", async () => {
		const { root, teamsRoot, source, runId: id } = fixture("linked-run");
		const host = createWorkflowArtifactHost({ root: teamsRoot });
		const outside = join(root, "outside-result.md");
		writeFileSync(outside, "outside");
		// Replace the regular managed source with a link to an outside file.
		rmSync(source);
		symlinkSync(outside, source);
		await expect(host.promote(request(source, id))).rejects.toThrow(/regular file/);
		expect(readFileSync(outside, "utf8")).toBe("outside");

		const outsideSource = join(root, "outside-source.md");
		writeFileSync(outsideSource, "outside");
		await expect(host.promote(request(outsideSource, id))).rejects.toThrow(/outside the managed teams root/);
		const lookalike = join(
			teamsRoot,
			"sessions",
			"child-session-1",
			"workspace",
			"runs",
			createHash("sha256").update(id).digest("hex"),
			"result.md",
		);
		mkdirSync(join(lookalike, ".."), { recursive: true });
		writeFileSync(lookalike, "not managed");
		await expect(host.promote(request(lookalike, id))).rejects.toThrow(/managed result/);
	});

	it("refuses destination symlink traversal without touching the source or outside directory", async () => {
		const { root, teamsRoot, source } = fixture();
		const outside = join(root, "outside-dir");
		mkdirSync(outside);
		symlinkSync(outside, join(teamsRoot, "artifacts"));
		const host = createWorkflowArtifactHost({ root: teamsRoot });
		await expect(host.promote(request(source))).rejects.toThrow(/real directory|symlink/);
		expect(readFileSync(source, "utf8")).toBe("partial durable result after stop\n");
		expect(readdirSync(outside)).toEqual([]);
	});

	it("fails visibly for missing or corrupt output and validates manifest identity and path", async () => {
		const { teamsRoot, source, runKey } = fixture();
		const host = createWorkflowArtifactHost({ root: teamsRoot });
		expect(await host.read("not-published")).toBeUndefined();
		await host.promote(request(source));
		const output = join(teamsRoot, "artifacts", "workflows", "v1", runKey, "result.md");
		const manifestPath = join(teamsRoot, "artifacts", "workflows", "v1", runKey, "manifest.json");
		const validManifest = readFileSync(manifestPath, "utf8");
		rmSync(output);
		await expect(host.read(runId)).rejects.toThrow(/ENOENT/);
		writeFileSync(output, "corrupted output");
		await expect(host.read(runId)).rejects.toThrow(/digest check/);
		writeFileSync(output, "partial durable result after stop\n");
		const forgedIdentity = JSON.parse(validManifest) as Record<string, unknown>;
		forgedIdentity.runId = "another-run";
		writeFileSync(manifestPath, `${JSON.stringify(forgedIdentity)}\n`);
		await expect(host.read(runId)).rejects.toThrow(/identity or result path/);
		const forgedPath = JSON.parse(validManifest) as { artifact: { path: string } };
		forgedPath.artifact.path = "artifacts/workflows/v1/elsewhere/result.md";
		writeFileSync(manifestPath, `${JSON.stringify(forgedPath)}\n`);
		await expect(host.read(runId)).rejects.toThrow(/identity or result path/);
		const unsupportedVersion = JSON.parse(validManifest) as { version: number };
		unsupportedVersion.version = 2;
		writeFileSync(manifestPath, `${JSON.stringify(unsupportedVersion)}\n`);
		await expect(host.read(runId)).rejects.toThrow(/identity or result path/);
		writeFileSync(manifestPath, "{");
		await expect(host.read(runId)).rejects.toThrow(/manifest is malformed/);
	});

	it("refuses oversize and invalid UTF-8 sources without changing them or publishing", async () => {
		const { teamsRoot, source } = fixture();
		const host = createWorkflowArtifactHost({ root: teamsRoot, maxArtifactBytes: 32 });
		writeFileSync(source, "x".repeat(33));
		await expect(host.promote(request(source))).rejects.toThrow(/exceeds the 32-byte limit/);
		expect(readFileSync(source, "utf8")).toBe("x".repeat(33));
		expect(await host.read(runId)).toBeUndefined();
		const invalidUtf8 = Buffer.from([0xff, 0xfe, 0xfd]);
		writeFileSync(source, invalidUtf8);
		await expect(host.promote(request(source))).rejects.toThrow(/valid UTF-8/);
		expect(readFileSync(source)).toEqual(invalidUtf8);
		expect(await host.read(runId)).toBeUndefined();
	});

	it("rejects missing sources and non-terminal status instead of publishing previews", async () => {
		const { teamsRoot, source } = fixture();
		const host = createWorkflowArtifactHost({ root: teamsRoot });
		const input = request(source);
		rmSync(source);
		await expect(host.promote(input)).rejects.toThrow(/ENOENT/);
		await expect(host.promote({ ...input, status: "running" as never })).rejects.toThrow(/must be terminal/);
		expect(await host.read(runId)).toBeUndefined();
	});

	it("returns identical synchronous and asynchronous results and missing semantics", async () => {
		const { teamsRoot, source } = fixture();
		const host = createWorkflowArtifactHost({ root: teamsRoot });
		expect(host.readSync("not-published")).toBeUndefined();
		await expect(host.read("not-published")).resolves.toBeUndefined();

		const manifest = await host.promote(request(source));
		const synchronous = host.readSync(runId);
		expect(synchronous).toEqual({ manifest, result: "partial durable result after stop\n" });
		await expect(host.read(runId)).resolves.toEqual(synchronous);
	});

	it("shares strict manifest, bounded artifact, digest, and no-follow checks", async () => {
		const { root, teamsRoot, source, runKey } = fixture();
		const host = createWorkflowArtifactHost({ root: teamsRoot });
		await host.promote(request(source));
		const directory = join(teamsRoot, "artifacts", "workflows", "v1", runKey);
		const manifestPath = join(directory, "manifest.json");
		const artifactPath = join(directory, "result.md");
		const validManifest = readFileSync(manifestPath, "utf8");
		const result = "partial durable result after stop\n";
		const expectBothReadersToThrow = async (pattern: RegExp) => {
			expect(() => host.readSync(runId)).toThrow(pattern);
			await expect(host.read(runId)).rejects.toThrow(pattern);
		};

		writeFileSync(manifestPath, "{");
		await expectBothReadersToThrow(/manifest is malformed/);

		const tamperedIdentity = JSON.parse(validManifest) as { runId: string };
		tamperedIdentity.runId = "another-run";
		writeFileSync(manifestPath, `${JSON.stringify(tamperedIdentity)}\n`);
		await expectBothReadersToThrow(/identity or result path/);

		const unsafeManifest = JSON.parse(validManifest) as { artifact: { path: string } };
		unsafeManifest.artifact.path = "../outside/result.md";
		writeFileSync(manifestPath, `${JSON.stringify(unsafeManifest)}\n`);
		await expectBothReadersToThrow(/identity or result path/);
		writeFileSync(manifestPath, validManifest);

		const boundedHost = createWorkflowArtifactHost({ root: teamsRoot, maxArtifactBytes: 1 });
		expect(() => boundedHost.readSync(runId)).toThrow(/exceeds the 1-byte limit/);
		await expect(boundedHost.read(runId)).rejects.toThrow(/exceeds the 1-byte limit/);

		const invalidUtf8 = Buffer.from([0xff]);
		writeFileSync(artifactPath, invalidUtf8);
		const matchingInvalidUtf8Manifest = JSON.parse(validManifest) as {
			artifact: { bytes: number; sha256: string };
		};
		matchingInvalidUtf8Manifest.artifact.bytes = invalidUtf8.byteLength;
		matchingInvalidUtf8Manifest.artifact.sha256 = createHash("sha256").update(invalidUtf8).digest("hex");
		writeFileSync(manifestPath, `${JSON.stringify(matchingInvalidUtf8Manifest)}\n`);
		await expectBothReadersToThrow(/valid UTF-8/);
		writeFileSync(artifactPath, result);
		writeFileSync(manifestPath, validManifest);

		rmSync(artifactPath);
		await expectBothReadersToThrow(/ENOENT/);
		writeFileSync(artifactPath, "tampered output");
		await expectBothReadersToThrow(/digest check/);
		writeFileSync(artifactPath, result);

		const outsideManifest = join(root, "outside-manifest.json");
		writeFileSync(outsideManifest, validManifest);
		rmSync(manifestPath);
		symlinkSync(outsideManifest, manifestPath);
		await expectBothReadersToThrow(/regular file/);
		rmSync(manifestPath);
		writeFileSync(manifestPath, validManifest);

		const outsideArtifact = join(root, "outside-artifact.md");
		writeFileSync(outsideArtifact, result);
		rmSync(artifactPath);
		symlinkSync(outsideArtifact, artifactPath);
		await expectBothReadersToThrow(/regular file/);
	});
});
