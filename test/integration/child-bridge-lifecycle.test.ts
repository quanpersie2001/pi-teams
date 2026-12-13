import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { afterEach, describe, expect, it } from "vitest";

const testDir = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(testDir, "../..");
const fixtures: string[] = [];

afterEach(async () => {
	await Promise.all(fixtures.splice(0).map((fixture) => rm(fixture, { recursive: true, force: true })));
});

describe("child bridge process lifecycle", () => {
	it("writes the orphan partial result before wedged abort and shutdown in a real subprocess", async () => {
		const fixtureRoot = await mkdtemp(join(tmpdir(), "pi-teams-orphan-process-"));
		fixtures.push(fixtureRoot);
		await symlink(
			join(projectRoot, "node_modules"),
			join(fixtureRoot, "node_modules"),
			process.platform === "win32" ? "junction" : "dir",
		);
		const workerPath = join(fixtureRoot, "orphan-worker.mjs");
		const childBridgePath = join(projectRoot, "extension-src/pi-teams/pi/child-bridge.ts");
		const rpcClientPath = join(projectRoot, "extension-src/pi-teams/pi/child-rpc-client.ts");
		const runId = "subprocess-orphan-run";
		const childId = randomUUID();
		const socketPath =
			process.platform === "win32" ? `\\\\.\\pipe\\pi-teams-${childId}\\control` : join(fixtureRoot, "control.sock");
		const worker = `
import { startChildBridge } from ${JSON.stringify(childBridgePath)};
import { ChildRpcClient } from ${JSON.stringify(rpcClientPath)};
import { join } from "node:path";

const root = process.env.PI_TEAMS_ORPHAN_FIXTURE_ROOT;
if (!root) throw new Error("fixture root missing");
const sessionDir = join(root, "sessions");
const sessionFile = join(root, "session.jsonl");
const childId = ${JSON.stringify(childId)};
const token = "orphan-process-secret";
const bootstrap = {
  childId, token, socketPath: ${JSON.stringify(socketPath)}, sessionDir, sessionFile,
  cwd: root, configCwd: root, systemPrompt: "", promptMode: "append"
};
setInterval(() => {}, 60_000);
const host = {
  getSessionFile: () => sessionFile,
  getTranscript: () => [],
  getFocus: () => ({ cwd: root, thinking: "off", capabilities: { models: [], thinking: ["off"], commands: [] } }),
  controlFocus: async () => {},
  prompt: async () => {},
  steer: async () => {},
  abort: async () => new Promise(() => {}),
  shutdown: async () => new Promise(() => {})
};
const bridge = await startChildBridge(bootstrap, host);
const client = new ChildRpcClient({ socketPath: bootstrap.socketPath, childId, token });
await client.connect();
await client.prompt(${JSON.stringify(runId)}, "partial work");
bridge.publishNativeEvent({ type: "message_start", message: { role: "assistant" } });
bridge.publishNativeEvent({
  type: "message_update",
  message: { role: "assistant", content: [{ type: "text", text: "subprocess partial answer" }] }
});
process.stdout.write("READY\\n");
client.disconnect();
`;
		await build({
			stdin: { contents: worker, resolveDir: projectRoot, sourcefile: "orphan-worker.ts", loader: "ts" },
			bundle: true,
			platform: "node",
			format: "esm",
			target: "node22",
			packages: "external",
			outfile: workerPath,
		});

		const child = spawn(process.execPath, [workerPath], {
			cwd: fixtureRoot,
			env: { ...process.env, PI_TEAMS_ORPHAN_FIXTURE_ROOT: fixtureRoot },
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
		child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
		const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveExit, rejectExit) => {
			child.once("error", rejectExit);
			child.once("exit", (code, signal) => resolveExit({ code, signal }));
		});
		let timer: NodeJS.Timeout | undefined;
		try {
			const exit = await Promise.race([
				exited,
				new Promise<never>((_resolve, reject) => {
					timer = setTimeout(
						() => reject(new Error(`orphan child did not exit; stdout=${stdout}; stderr=${stderr}`)),
						15_000,
					);
				}),
			]);
			expect(stdout).toContain("READY");
			expect(exit).toMatchObject({ code: 0 });
		} catch (error) {
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
			await exited.catch(() => undefined);
			throw error;
		} finally {
			if (timer) clearTimeout(timer);
		}

		const runHash = createHash("sha256").update(runId).digest("hex");
		const resultPath = join(fixtureRoot, "sessions", "runs", runHash, "result.md");
		const bytes = await readFile(resultPath, "utf8");
		expect(bytes).toBe("stopped: parent control lost\n\nsubprocess partial answer");
	}, 20_000);
});
