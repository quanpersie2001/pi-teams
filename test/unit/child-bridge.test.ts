import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { connect as connectSocket, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	CHILD_PROTOCOL_VERSION,
	decodeChildFrame,
	encodeChildFrame,
	isRecord,
} from "../../extension-src/pi-teams/domain/child-protocol.js";
import type { TranscriptItem } from "../../extension-src/pi-teams/domain/transcript.js";
import {
	type ChildBridgeHandle,
	type ChildBridgeHost,
	type ChildBridgeNativeEvent,
	installChildBridgeExtension,
	parseChildBootstrap,
	startChildBridge,
} from "../../extension-src/pi-teams/pi/child-bridge.js";
import {
	cleanupControlEndpointPath,
	createControlEndpoints,
	currentPlatform,
	isWindowsPipeEndpoint,
	validateControlEndpoints,
} from "../../extension-src/pi-teams/pi/child-endpoint.js";
import { deriveViewerToken } from "../../extension-src/pi-teams/pi/child-rpc-auth.js";
import { ChildRpcClient } from "../../extension-src/pi-teams/pi/child-rpc-client.js";

const TOKEN = "bridge-test-secret-token";
let tempDir: string | undefined;
let bridge: ChildBridgeHandle | undefined;
const clients: ChildRpcClient[] = [];
let previousChildEnv: { child: string | undefined; bootstrap: string | undefined } | undefined;
let closeInstalledBridge: (() => Promise<void>) | undefined;

afterEach(async () => {
	for (const client of clients.splice(0)) client.disconnect();
	await closeInstalledBridge?.();
	closeInstalledBridge = undefined;
	await bridge?.close();
	bridge = undefined;
	if (tempDir) rmSync(tempDir, { recursive: true, force: true });
	if (previousChildEnv) {
		if (previousChildEnv.child === undefined) delete process.env.PI_TEAMS_CHILD;
		else process.env.PI_TEAMS_CHILD = previousChildEnv.child;
		if (previousChildEnv.bootstrap === undefined) delete process.env.PI_TEAMS_BOOTSTRAP;
		else process.env.PI_TEAMS_BOOTSTRAP = previousChildEnv.bootstrap;
		previousChildEnv = undefined;
	}
	tempDir = undefined;
});

function createDeferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

function createBridgeHost(dir: string, prompt: (text: string) => Promise<void> = async () => {}): ChildBridgeHost {
	return {
		getSessionFile: () => join(dir, "sessions", "native.jsonl"),
		getTranscript: () => [],
		getFocus: () => ({ cwd: dir, thinking: "off", capabilities: { models: [], thinking: ["off"], commands: [] } }),
		controlFocus: async () => {},
		prompt,
		steer: async () => {},
		abort: async () => {},
		shutdown: async () => {},
	};
}

async function sendRawChildRequest(
	socketPath: string,
	childId: string,
	token: string,
	method: string,
	params: Record<string, unknown>,
	dropReply = false,
): Promise<unknown> {
	const helloId = `raw-hello-${randomUUID()}`;
	const requestId = `raw-request-${randomUUID()}`;
	return new Promise<unknown>((resolve, reject) => {
		const socket = connectSocket(socketPath);
		let buffer = Buffer.alloc(0);
		let settled = false;
		const finish = (error?: Error, value?: unknown): void => {
			if (settled) return;
			settled = true;
			socket.destroy();
			if (error) reject(error);
			else resolve(value);
		};
		socket.on("connect", () => {
			socket.write(
				encodeChildFrame({
					id: helloId,
					method: "hello",
					params: { protocolVersion: CHILD_PROTOCOL_VERSION, childId, token },
				}),
			);
		});
		socket.on("data", (chunk) => {
			buffer = Buffer.concat([buffer, chunk]);
			let newline = buffer.indexOf(10);
			while (newline !== -1) {
				const line = buffer.subarray(0, newline);
				buffer = buffer.subarray(newline + 1);
				const reply = decodeChildFrame(line);
				if (!isRecord(reply) || typeof reply.id !== "string") return finish(new Error("Malformed raw child reply"));
				if (reply.id === helloId) {
					socket.write(encodeChildFrame({ id: requestId, method, params }));
				} else if (reply.id === requestId) {
					return finish(undefined, dropReply ? undefined : reply);
				}
				newline = buffer.indexOf(10);
			}
		});
		socket.on("error", (error) => finish(error));
		socket.on("close", () => {
			if (!settled) finish(new Error("Raw child socket closed before its reply"));
		});
	});
}

describe("child bridge over an owner-only Unix socket", () => {
	it("deduplicates reconnect retries and preserves run, transcript, and shutdown state", async () => {
		const dir = mkdtempSync(join(tmpdir(), "teams-bridge-"));
		tempDir = dir;
		const sessionFile = join(dir, "sessions", "child.jsonl");
		const bootstrap = {
			childId: "child-a",
			token: TOKEN,
			socketPath: join(dir, "child.sock"),
			sessionDir: join(dir, "sessions"),
			sessionFile,
			cwd: dir,
			configCwd: dir,
			systemPrompt: "child prompt",
			promptMode: "append" as const,
		};
		expect(parseChildBootstrap({ ...bootstrap, thinking: "high" }).thinking).toBe("high");
		expect(parseChildBootstrap({ ...bootstrap, disableCacheWarming: true }).disableCacheWarming).toBe(true);
		expect(() => parseChildBootstrap({ ...bootstrap, disableCacheWarming: "yes" })).toThrow(/boolean/);
		expect(() => parseChildBootstrap({ ...bootstrap, thinking: "instant" })).toThrow(
			"thinking must be a supported Pi thinking level",
		);
		for (const terminalSocketPath of [bootstrap.socketPath, "relative.sock", "/tmp/foreign-terminal.sock"]) {
			expect(() => parseChildBootstrap({ ...bootstrap, terminalSocketPath })).toThrow();
		}
		for (const presentationExtensionPaths of [
			"not-an-array",
			["relative.ts"],
			Array.from({ length: 129 }, () => "/tmp/style.ts"),
		]) {
			expect(() => parseChildBootstrap({ ...bootstrap, presentationExtensionPaths })).toThrow();
		}
		const history: TranscriptItem[] = Array.from({ length: 300 }, (_, index) => ({
			kind: "assistant",
			timestamp: index,
			text: "h".repeat(8_192),
		}));
		const promptGate = createDeferred();
		const promptStarted = createDeferred();
		const shutdownCalled = createDeferred();
		let promptCalls = 0;
		let shouldFailPrompt = false;
		let steerCalls = 0;
		let abortCalls = 0;
		let shutdownCalls = 0;
		const host: ChildBridgeHost = {
			getSessionFile: () => sessionFile,
			getTranscript: () => history,
			getFocus: () => ({
				cwd: dir,
				thinking: "high",
				capabilities: { models: [], thinking: ["high"], commands: ["model", "thinking", "compact"] },
			}),
			async controlFocus() {},
			async prompt() {
				promptCalls++;
				promptStarted.resolve();
				if (shouldFailPrompt) throw new Error(`provider failed with ${TOKEN}`);
				await promptGate.promise;
			},
			async steer() {
				steerCalls++;
			},
			async abort() {
				abortCalls++;
			},
			async shutdown() {
				shutdownCalls++;
				shutdownCalled.resolve();
			},
		};

		const first = new ChildRpcClient({ socketPath: bootstrap.socketPath, childId: bootstrap.childId, token: TOKEN });
		const second = new ChildRpcClient({ socketPath: bootstrap.socketPath, childId: bootstrap.childId, token: TOKEN });
		const intruder = new ChildRpcClient({
			socketPath: bootstrap.socketPath,
			childId: bootstrap.childId,
			token: "wrong-secret-token",
		});
		const connectionTransitions: boolean[] = [];
		first.subscribeConnection((connected) => connectionTransitions.push(connected));
		clients.push(first, second, intruder);
		const initialConnection = first.connect();
		void initialConnection.catch(() => undefined); // Awaited below after the server starts.
		const childBridge = await startChildBridge(bootstrap, host);
		bridge = childBridge;
		expect(statSync(bootstrap.socketPath).mode & 0o777).toBe(0o600);
		await expect(intruder.connect()).rejects.toMatchObject({ code: "unauthorized" });
		const initial = await initialConnection;
		await second.connect();
		const terminalClient = new ChildRpcClient({
			socketPath: bootstrap.socketPath,
			childId: bootstrap.childId,
			token: deriveViewerToken(bootstrap.childId, TOKEN),
		});
		clients.push(terminalClient);
		await expect(terminalClient.connect()).rejects.toMatchObject({ code: "unauthorized" });
		expect(shutdownCalls).toBe(0);
		expect(initial.transcript.cursor).toBe(history.length);
		expect(initial.transcript.offset).toBeGreaterThan(0);
		expect(initial.transcript.offset + initial.transcript.items.length).toBe(initial.transcript.cursor);
		expect(initial.transcript.truncated).toBe(true);
		childBridge.publishNativeEvent({ type: "message_start", message: { role: "assistant" } });
		childBridge.publishNativeEvent({
			type: "message_update",
			message: { role: "assistant", timestamp: 10, content: "partial" },
		});
		const partial = await first.state();
		const partialItem = partial.transcript.items.find((item) => item.partial);
		expect(partialItem).toMatchObject({ kind: "assistant", text: "partial", revision: 1 });
		childBridge.publishNativeEvent({
			type: "message_end",
			message: { role: "assistant", timestamp: 10, content: "complete" },
		});
		const completedMessage = await first.state();
		expect(
			completedMessage.transcript.items.some((item) => item.id === partialItem?.id && item.partial === false),
		).toBe(true);
		expect(completedMessage.focus?.cwd).toBe(dir);

		const firstPrompt = first.prompt("run-a", "start work");
		await promptStarted.promise;
		const retryPrompt = second.prompt("run-a", "start work");
		await second.state();
		promptGate.resolve();
		await expect(Promise.all([firstPrompt, retryPrompt])).resolves.toEqual([undefined, undefined]);
		expect(promptCalls).toBe(1);
		first.disconnect();
		const reconnected = await first.connect();
		expect(reconnected.execution).toBe("running");
		expect(reconnected.currentRunId).toBe("run-a");

		const active = await first.state();
		expect(active.execution).toBe("running");
		expect(active.currentRunId).toBe("run-a");
		await expect(first.abort("stale-run")).rejects.toMatchObject({ code: "stale_run" });
		await expect(first.steer("stale-run", "late steer")).rejects.toMatchObject({ code: "stale_run" });
		await first.steer("run-a", "focus on the edge cases");
		expect(steerCalls).toBe(1);

		const longAnswer = "a".repeat(9_000);
		childBridge.publishNativeEvent({
			type: "message_end",
			message: {
				role: "assistant",
				timestamp: Date.now(),
				content: [{ type: "text", text: longAnswer }],
				usage: { input: 11, output: 17, cacheRead: 3, cacheWrite: 5 },
				stopReason: "stop",
			},
		} satisfies ChildBridgeNativeEvent);
		childBridge.publishNativeEvent({ type: "agent_settled" });
		const completed = await first.state();
		expect(completed.execution).toBe("idle");
		expect(completed.lastOutcome).toMatchObject({
			runId: "run-a",
			status: "completed",
			resultTruncated: true,
			resultOriginalLength: longAnswer.length,
			resultFile: join(dir, "sessions", "runs", createHash("sha256").update("run-a").digest("hex"), "result.md"),
		});
		// Full-result channel: the artifact carries the uncapped answer even
		// though the inline outcome copy is preview-bounded.
		const firstResultFile = completed.lastOutcome?.resultFile;
		if (!firstResultFile) throw new Error("Completed outcome omitted its result artifact");
		expect(readFileSync(firstResultFile, "utf8")).toBe(longAnswer);
		expect(statSync(firstResultFile).mode & 0o777).toBe(0o600);
		expect(completed.transcript.items.at(-1)?.metadata).toMatchObject({
			truncated: true,
			originalLength: longAnswer.length,
		});
		expect(completed.usage).toMatchObject({
			inputTokens: 11,
			outputTokens: 17,
			cacheReadTokens: 3,
			cacheWriteTokens: 5,
			totalTokens: 33,
		});

		await expect(first.abort("run-a")).rejects.toMatchObject({ code: "stale_run" });
		const nextPrompt = first.prompt("run-b", "stop this run");
		await expect(nextPrompt).resolves.toBeUndefined();
		await first.abort("run-b");
		expect(abortCalls).toBe(1);
		childBridge.publishNativeEvent({
			type: "message_end",
			message: { role: "assistant", content: [], stopReason: "aborted" },
		});
		childBridge.publishNativeEvent({ type: "agent_settled" });
		expect((await first.state()).lastOutcome).toMatchObject({ runId: "run-b", status: "stopped" });

		await expect(first.prompt("run-c", "late native failure")).resolves.toBeUndefined();
		childBridge.failActiveRun(new Error(`native execution failed with ${TOKEN}`));
		const nativeFailed = await first.state();
		expect(nativeFailed.lastOutcome?.status).toBe("failed");
		expect(nativeFailed.lastOutcome?.error).not.toContain(TOKEN);
		shouldFailPrompt = true;
		await expect(first.prompt("run-d", "fail before acceptance")).rejects.toMatchObject({ code: "prompt_failed" });
		const requestFailed = await first.state();
		expect(requestFailed.lastOutcome?.status).toBe("failed");
		expect(requestFailed.lastOutcome?.error).not.toContain(TOKEN);

		await first.shutdown();
		await shutdownCalled.promise;
		expect(shutdownCalls).toBe(1);
		first.disconnect();
		expect(connectionTransitions).toEqual([true, false, true, false]);
	});

	it("settles native prompt preflight authentication failures for RPC consumers", async () => {
		tempDir = mkdtempSync(join(tmpdir(), "teams-auth-preflight-"));
		const bootstrap = {
			childId: "child-auth",
			token: TOKEN,
			socketPath: join(tempDir, "child.sock"),
			sessionDir: join(tempDir, "sessions"),
			sessionFile: join(tempDir, "sessions", "child.jsonl"),
			cwd: tempDir,
			configCwd: tempDir,
			systemPrompt: "child prompt",
			promptMode: "append",
		};
		const bootstrapPath = join(tempDir, "bootstrap.json");
		writeFileSync(bootstrapPath, JSON.stringify(bootstrap), { mode: 0o600 });
		previousChildEnv = {
			child: process.env.PI_TEAMS_CHILD,
			bootstrap: process.env.PI_TEAMS_BOOTSTRAP,
		};
		process.env.PI_TEAMS_CHILD = "1";
		process.env.PI_TEAMS_BOOTSTRAP = bootstrapPath;

		let hasConfiguredAuth = false;
		let providerAuth: object | undefined;
		let dispatched = 0;
		const model = { provider: "anthropic", id: "claude-test", name: "Native selected", reasoning: true };
		const entries = [
			{ type: "usage", usage: { input: 7, output: 3, cacheRead: 2, cacheWrite: 1, cost: { total: 0.125 } } },
		];
		const context = {
			model,
			cwd: tempDir,
			thinkingLevel: "off",
			getContextUsage: () => undefined,
			modelRegistry: {
				hasConfiguredAuth: () => hasConfiguredAuth,
				getProviderAuth: async () => providerAuth,
				isUsingOAuth: () => false,
				getAvailable: () => [model],
			},
			sessionManager: {
				getSessionId: () => "native-auth-session",
				getSessionFile: () => bootstrap.sessionFile,
				buildContextEntries: () => [],
				getEntries: () => entries,
			},
			abort: () => {},
			shutdown: () => {},
		};
		const handlers = new Map<string, (event: unknown, context: unknown) => unknown>();
		const pi = {
			on: (event: string, handler: (event: never, context: never) => unknown) => {
				handlers.set(event, handler as unknown as (event: unknown, context: unknown) => unknown);
			},
			sendUserMessage: () => {
				dispatched++;
			},
		};
		await installChildBridgeExtension(pi as never);
		closeInstalledBridge = async () => {
			await handlers.get("session_shutdown")?.({ type: "session_shutdown" }, context);
		};
		await handlers.get("session_start")?.({ type: "session_start" }, context);

		const client = new ChildRpcClient({
			socketPath: bootstrap.socketPath,
			childId: bootstrap.childId,
			token: TOKEN,
		});
		clients.push(client);
		await client.connect();
		await expect(client.prompt("missing-auth", "start work")).rejects.toMatchObject({ code: "prompt_failed" });
		const failed = await client.state();
		expect(failed.execution).toBe("idle");
		expect(failed.focus).toMatchObject({
			model: { provider: "anthropic", id: "claude-test", name: "Native selected", reasoning: true },
			stats: { tokens: { input: 7, output: 3, cacheRead: 2, cacheWrite: 1, total: 13 }, cost: 0.125 },
			sessionUsage: { sourceId: expect.stringMatching(/^native:[a-f0-9]{64}$/), tokensComplete: true, cost: 0.125 },
		});
		expect(failed.lastOutcome).toMatchObject({
			runId: "missing-auth",
			status: "failed",
		});
		expect(dispatched).toBe(0);

		providerAuth = { headers: { Authorization: "Bearer header-only" } };
		await client.prompt("header-auth", "start work");
		expect((await client.state()).currentRunId).toBe("header-auth");
		await handlers.get("agent_settled")?.({ type: "agent_settled" }, context);
		providerAuth = undefined;

		hasConfiguredAuth = true;
		await expect(client.prompt("configured-auth", "start work")).resolves.toBeUndefined();
		expect(dispatched).toBe(2);
		expect((await client.state()).execution).toBe("running");
		entries.push({
			type: "compaction",
			usage: { input: 7, output: 3, cacheRead: 2, cacheWrite: 1, cost: { total: 0.25 } },
		});
		expect((await client.state()).focus?.stats?.cost).toBe(0.375);
		context.model = { ...model, id: "new-model", name: "New native model", reasoning: false };
		expect((await client.state()).focus?.model).toMatchObject({ id: "new-model", reasoning: false });
		await handlers.get("agent_settled")?.({ type: "agent_settled" }, context);
		expect((await client.state()).execution).toBe("idle");
		expect((await client.state()).focus?.stats?.cost).toBe(0.375);
		entries.push({
			type: "usage",
			usage: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: Number.NaN } },
		});
		const unbilled = await client.state();
		expect(unbilled.focus).not.toHaveProperty("stats");
		expect(unbilled.focus?.sessionUsage).not.toHaveProperty("cost");
		expect(unbilled.focus?.sessionUsage?.inputTokens).toBe(15);
	});

	it("fails at the readiness deadline when no child opens its socket", async () => {
		tempDir = mkdtempSync(join(tmpdir(), "teams-deadline-"));
		const client = new ChildRpcClient({
			socketPath: join(tempDir, "missing.sock"),
			childId: "missing",
			token: TOKEN,
			connectTimeoutMs: 100,
		});
		clients.push(client);
		await expect(client.connect()).rejects.toMatchObject({ code: "connect_timeout" });
	});

	it("cancels an in-flight startup connection without waiting for its deadline", async () => {
		tempDir = mkdtempSync(join(tmpdir(), "teams-cancel-"));
		const client = new ChildRpcClient({
			socketPath: join(tempDir, "missing.sock"),
			childId: "cancelled",
			token: TOKEN,
			connectTimeoutMs: 30_000,
		});
		clients.push(client);
		const pending = client.connect();
		client.disconnect();
		await expect(pending).rejects.toMatchObject({ code: "disconnected" });
	});
});

describe("per-assignment result artifacts", () => {
	it("does not overwrite a first-run artifact when a new child repeats its runId", async () => {
		const dir = mkdtempSync(join(tmpdir(), "teams-cold-result-"));
		tempDir = dir;
		const sessionDir = join(dir, "sessions");
		const sessionFile = join(sessionDir, "native.jsonl");
		const baseBootstrap = {
			token: TOKEN,
			sessionDir,
			sessionFile,
			cwd: dir,
			configCwd: dir,
			systemPrompt: "",
			promptMode: "append" as const,
		};
		const host: ChildBridgeHost = {
			getSessionFile: () => sessionFile,
			getTranscript: () => [],
			getFocus: () => ({ cwd: dir, thinking: "off", capabilities: { models: [], thinking: ["off"], commands: [] } }),
			controlFocus: async () => {},
			prompt: async () => {},
			steer: async () => {},
			abort: async () => {},
			shutdown: async () => {},
		};
		const first = await startChildBridge(
			{ ...baseBootstrap, childId: "cold-result-a", socketPath: join(dir, "first.sock") },
			host,
		);
		bridge = first;
		const firstClient = new ChildRpcClient({
			socketPath: join(dir, "first.sock"),
			childId: "cold-result-a",
			token: TOKEN,
		});
		clients.push(firstClient);
		await firstClient.connect();
		await firstClient.prompt("cold-run-a", "first cold-resumed assignment");
		first.publishNativeEvent({
			type: "message_end",
			message: { role: "assistant", content: "first cold-resumed result", stopReason: "stop" },
		});
		first.publishNativeEvent({ type: "agent_settled" });
		const firstOutcome = first.state().lastOutcome;
		if (!firstOutcome?.resultFile) throw new Error("First child did not persist its full result");
		expect(readFileSync(firstOutcome.resultFile, "utf8")).toBe("first cold-resumed result");
		await first.close();
		bridge = undefined;

		const second = await startChildBridge(
			{ ...baseBootstrap, childId: "cold-result-b", socketPath: join(dir, "second.sock") },
			host,
		);
		bridge = second;
		const secondClient = new ChildRpcClient({
			socketPath: join(dir, "second.sock"),
			childId: "cold-result-b",
			token: TOKEN,
		});
		clients.push(secondClient);
		await secondClient.connect();
		await secondClient.prompt("cold-run-a", "second cold-resumed assignment with a repeated runId");
		second.publishNativeEvent({
			type: "message_end",
			message: { role: "assistant", content: "different second result", stopReason: "stop" },
		});
		second.publishNativeEvent({ type: "agent_settled" });
		const secondOutcome = second.state().lastOutcome;
		if (!secondOutcome) throw new Error("Second child did not settle its run");
		expect(secondOutcome.resultFile).toBeUndefined();
		expect(secondOutcome.result).toBe("different second result");
		expect(readFileSync(firstOutcome.resultFile, "utf8")).toBe("first cold-resumed result");
	});
});

describe("opt-in causal mailbox metadata", () => {
	it.each([true, false])("publishes only IDs when opted in: %s", async (enabled) => {
		const dir = mkdtempSync(join(tmpdir(), "teams-message-trace-"));
		tempDir = dir;
		const bootstrap = {
			childId: "metadata-child",
			token: TOKEN,
			socketPath: join(dir, "child.sock"),
			sessionDir: join(dir, "sessions"),
			cwd: dir,
			configCwd: dir,
			systemPrompt: "",
			promptMode: "append" as const,
			traceMetadata: enabled,
		};
		bridge = await startChildBridge(bootstrap, {
			getSessionFile: () => join(dir, "sessions", "native.jsonl"),
			getTranscript: () => [],
			getFocus: () => ({ cwd: dir, thinking: "off", capabilities: { models: [], thinking: ["off"], commands: [] } }),
			controlFocus: async () => {},
			prompt: async () => {},
			steer: async () => {},
			abort: async () => {},
			shutdown: async () => {},
		});
		const client = new ChildRpcClient({ socketPath: bootstrap.socketPath, childId: bootstrap.childId, token: TOKEN });
		clients.push(client);
		await client.connect();
		const events: unknown[] = [];
		client.subscribe((event) => {
			if (event.event === "mailbox_trace") events.push(event.payload);
		});
		bridge.publishMailboxTrace?.("received", "message-id");
		await client.state();
		expect(events).toEqual(enabled ? [{ direction: "received", messageId: "message-id" }] : []);
	});
});

describe("mailbox assignment admission", () => {
	it("waits for capacity and preserves earlier full results across native assignments", async () => {
		const dir = mkdtempSync(join(tmpdir(), "teams-mailbox-admission-"));
		tempDir = dir;
		const bootstrap = {
			childId: "mailbox-child",
			token: TOKEN,
			socketPath: join(dir, "child.sock"),
			sessionDir: join(dir, "sessions"),
			cwd: dir,
			configCwd: dir,
			systemPrompt: "",
			promptMode: "append" as const,
		};
		const injected: string[] = [];
		const runtime = await startChildBridge(bootstrap, {
			getSessionFile: () => join(dir, "sessions", "native.jsonl"),
			getTranscript: () => [],
			getFocus: () => ({ cwd: dir, thinking: "off", capabilities: { models: [], thinking: ["off"], commands: [] } }),
			controlFocus: async () => {},
			prompt: async (text) => {
				injected.push(text);
			},
			steer: async () => {},
			abort: async () => {},
			shutdown: async () => {},
		});
		bridge = runtime;
		const client = new ChildRpcClient({ socketPath: bootstrap.socketPath, childId: bootstrap.childId, token: TOKEN });
		clients.push(client);
		await client.connect();
		let earlierResult: string | undefined;
		for (const text of ["first findings", "second findings"]) {
			const ready = Promise.withResolvers<string>();
			const unsubscribe = client.subscribe((event) => {
				if (event.event === "mailbox_assignment" && typeof event.payload.runId === "string")
					ready.resolve(event.payload.runId);
			});
			const admission = runtime.startMailboxRun(text);
			const runId = await ready.promise;
			expect(runtime.state().execution).toBe("idle");
			expect(injected).not.toContain(text);
			await client.admitAssignment(runId);
			await admission;
			expect(runtime.state().currentRunId).toBe(runId);
			runtime.publishNativeEvent({
				type: "message_end",
				message: { role: "assistant", content: text, stopReason: "stop" },
			});
			runtime.publishNativeEvent({ type: "agent_settled" });
			const outcome = runtime.state().lastOutcome;
			if (!outcome?.resultFile) throw new Error("Native settlement did not persist a full result");
			expect(readFileSync(outcome.resultFile, "utf8")).toBe(text);
			if (earlierResult) {
				expect(outcome.resultFile).not.toBe(earlierResult);
				expect(readFileSync(earlierResult, "utf8")).toBe("first findings");
			} else earlierResult = outcome.resultFile;
			unsubscribe();
		}
	});
});

describe("child allocation finality", () => {
	it("includes retained and pending IDs, fences allocation, and survives a lost acknowledgement", async () => {
		const dir = mkdtempSync(join(tmpdir(), "teams-run-index-"));
		tempDir = dir;
		const bootstrap = {
			childId: "run-index-child",
			token: TOKEN,
			socketPath: join(dir, "child.sock"),
			sessionDir: join(dir, "sessions"),
			cwd: dir,
			configCwd: dir,
			systemPrompt: "",
			promptMode: "append" as const,
		};
		const runtime = await startChildBridge(bootstrap, createBridgeHost(dir));
		bridge = runtime;
		const client = new ChildRpcClient({ socketPath: bootstrap.socketPath, childId: bootstrap.childId, token: TOKEN });
		const intruder = new ChildRpcClient({
			socketPath: bootstrap.socketPath,
			childId: bootstrap.childId,
			token: "wrong-owner-token-value",
		});
		clients.push(client, intruder);
		await client.connect();
		await expect(intruder.connect()).rejects.toMatchObject({ code: "unauthorized" });

		await client.prompt("original-run", "original work");
		runtime.publishNativeEvent({ type: "agent_settled" });
		await client.prompt("retained-run", "retained work");
		runtime.publishNativeEvent({ type: "agent_settled" });

		const assignment = Promise.withResolvers<string>();
		const unsubscribe = client.subscribe((event) => {
			if (event.event === "mailbox_assignment" && typeof event.payload.runId === "string")
				assignment.resolve(event.payload.runId);
		});
		const pendingMailbox = runtime.startMailboxRun("pending mailbox work");
		void pendingMailbox.catch(() => undefined);
		const pendingRunId = await assignment.promise;
		unsubscribe();

		// The raw caller intentionally drops the ACK after the child freezes its reply.
		await sendRawChildRequest(bootstrap.socketPath, bootstrap.childId, TOKEN, "quiesce_run_index", {}, true);
		const finality = await client.quiesceRunIndex();
		expect(finality).toMatchObject({
			version: 1,
			childId: bootstrap.childId,
			pid: process.pid,
			state: "complete",
			runIds: ["original-run", "retained-run", pendingRunId].sort(),
		});
		expect(finality.finalSeq).toBe(runtime.state().seq);
		expect(Object.isFrozen(finality)).toBe(true);
		expect(Object.isFrozen(finality.runIds)).toBe(true);
		await expect(client.quiesceRunIndex()).resolves.toEqual(finality);
		await expect(client.prompt("after-barrier", "must be refused")).rejects.toMatchObject({
			code: "run_index_quiesced",
		});
		await expect(runtime.startMailboxRun("must be refused")).rejects.toMatchObject({ code: "run_index_quiesced" });
		await expect(client.admitAssignment(pendingRunId)).rejects.toMatchObject({ code: "run_index_quiesced" });
		expect(runtime.state()).toMatchObject({ execution: "idle", lastOutcome: { runId: "retained-run" } });
	});

	it("keeps active work alive while permanently fencing new allocation", async () => {
		const dir = mkdtempSync(join(tmpdir(), "teams-run-index-active-"));
		tempDir = dir;
		const bootstrap = {
			childId: "run-index-active-child",
			token: TOKEN,
			socketPath: join(dir, "child.sock"),
			sessionDir: join(dir, "sessions"),
			cwd: dir,
			configCwd: dir,
			systemPrompt: "",
			promptMode: "append" as const,
		};
		const promptGate = createDeferred();
		const promptStarted = createDeferred();
		let shutdownCalls = 0;
		const host = createBridgeHost(dir, async () => {
			promptStarted.resolve();
			await promptGate.promise;
		});
		host.shutdown = async () => {
			shutdownCalls++;
		};
		bridge = await startChildBridge(bootstrap, host);
		const client = new ChildRpcClient({ socketPath: bootstrap.socketPath, childId: bootstrap.childId, token: TOKEN });
		clients.push(client);
		await client.connect();
		const activePrompt = client.prompt("active-run", "keep running");
		await promptStarted.promise;

		const finality = await client.quiesceRunIndex();
		expect(finality.runIds).toEqual(["active-run"]);
		expect(await client.state()).toMatchObject({ execution: "running", currentRunId: "active-run" });
		expect(shutdownCalls).toBe(0);
		await expect(client.prompt("late-run", "refused")).rejects.toMatchObject({ code: "run_index_quiesced" });

		promptGate.resolve();
		await activePrompt;
		bridge.publishNativeEvent({ type: "agent_settled" });
		expect(await client.state()).toMatchObject({ execution: "idle", lastOutcome: { runId: "active-run" } });
		expect(shutdownCalls).toBe(0);
	});

	it("keeps overflow bounded and incomplete without limiting ordinary legacy work", async () => {
		const dir = mkdtempSync(join(tmpdir(), "teams-run-index-overflow-"));
		tempDir = dir;
		const bootstrap = {
			childId: "run-index-overflow-child",
			token: TOKEN,
			socketPath: join(dir, "child.sock"),
			sessionDir: join(dir, "sessions"),
			cwd: dir,
			configCwd: dir,
			systemPrompt: "",
			promptMode: "append" as const,
		};
		const runtime = await startChildBridge(bootstrap, createBridgeHost(dir));
		bridge = runtime;
		const client = new ChildRpcClient({ socketPath: bootstrap.socketPath, childId: bootstrap.childId, token: TOKEN });
		clients.push(client);
		await client.connect();
		for (let index = 0; index < 130; index++) {
			const runId = `legacy-${String(index).padStart(3, "0")}`;
			await client.prompt(runId, "ordinary work continues");
			runtime.publishNativeEvent({ type: "agent_settled" });
		}
		const finality = await client.quiesceRunIndex();
		expect(finality.state).toBe("incomplete");
		if (finality.state !== "incomplete") throw new Error("Expected incomplete overflow finality");
		expect(finality.reason).toBe("run_id_overflow");
		expect(finality.runIds).toHaveLength(128);
		expect(finality.runIds).toEqual([...finality.runIds].sort());
		expect(finality.runIds).not.toContain("legacy-128");
		expect(runtime.state().lastOutcome).toMatchObject({ runId: "legacy-129", status: "completed" });
	});

	it("latches invalid legacy IDs as incomplete while allowing later valid work", async () => {
		const dir = mkdtempSync(join(tmpdir(), "teams-run-index-invalid-"));
		tempDir = dir;
		const bootstrap = {
			childId: "run-index-invalid-child",
			token: TOKEN,
			socketPath: join(dir, "child.sock"),
			sessionDir: join(dir, "sessions"),
			cwd: dir,
			configCwd: dir,
			systemPrompt: "",
			promptMode: "append" as const,
		};
		const runtime = await startChildBridge(bootstrap, createBridgeHost(dir));
		bridge = runtime;
		const client = new ChildRpcClient({ socketPath: bootstrap.socketPath, childId: bootstrap.childId, token: TOKEN });
		clients.push(client);
		await client.connect();
		const invalidReply = await sendRawChildRequest(bootstrap.socketPath, bootstrap.childId, TOKEN, "prompt", {
			runId: "x".repeat(122),
			prompt: "legacy invalid ID",
		});
		expect(invalidReply).toMatchObject({ ok: false, error: { code: "invalid_request" } });
		await client.prompt("valid-after-invalid", "valid legacy work");
		runtime.publishNativeEvent({ type: "agent_settled" });
		const finality = await client.quiesceRunIndex();
		expect(finality).toMatchObject({ state: "incomplete", reason: "invalid_run_id", runIds: ["valid-after-invalid"] });
	});

	it("bounds the new RPC deadline and clears timed-out pending requests", async () => {
		const dir = mkdtempSync(join(tmpdir(), "teams-run-index-timeout-"));
		tempDir = dir;
		const childId = "run-index-slow-child";
		const socketPath = join(dir, "slow.sock");
		const sockets = new Set<Socket>();
		let receivedBarrier = false;
		let barrierRequests = 0;
		const server = createServer((socket) => {
			sockets.add(socket);
			socket.once("close", () => sockets.delete(socket));
			let buffer = Buffer.alloc(0);
			socket.on("data", (chunk) => {
				buffer = Buffer.concat([buffer, chunk]);
				let newline = buffer.indexOf(10);
				while (newline !== -1) {
					const request = decodeChildFrame(buffer.subarray(0, newline));
					buffer = buffer.subarray(newline + 1);
					if (isRecord(request) && typeof request.id === "string" && request.method === "hello") {
						socket.write(
							encodeChildFrame({
								id: request.id,
								ok: true,
								result: {
									identity: { protocolVersion: CHILD_PROTOCOL_VERSION, childId },
									state: {
										childId,
										pid: process.pid,
										execution: "idle",
										transcript: { items: [], cursor: 0, offset: 0, truncated: false },
										seq: 0,
									},
								},
							}),
						);
					} else if (isRecord(request) && request.method === "quiesce_run_index") {
						receivedBarrier = true;
						barrierRequests++;
						if (barrierRequests === 2) socket.destroy();
						else if (barrierRequests === 3 && typeof request.id === "string") {
							socket.write(
								encodeChildFrame({
									id: request.id,
									ok: false,
									error: { code: "unknown_method", message: "Unknown child RPC method" },
								}),
							);
						}
					}
					newline = buffer.indexOf(10);
				}
			});
		});
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(socketPath, resolve);
		});
		const client = new ChildRpcClient({ socketPath, childId, token: TOKEN });
		clients.push(client);
		try {
			await client.connect();
			await expect(client.quiesceRunIndex(25)).rejects.toMatchObject({ code: "request_timeout" });
			expect(receivedBarrier).toBe(true);
			expect((client as unknown as { pending: Map<string, unknown> }).pending.size).toBe(0);
			await expect(client.quiesceRunIndex(0)).rejects.toMatchObject({ code: "invalid_timeout" });
			await expect(client.quiesceRunIndex(1_001)).rejects.toMatchObject({ code: "invalid_timeout" });
			await expect(client.quiesceRunIndex(100)).rejects.toMatchObject({ code: "run_index_unavailable" });
			await client.connect();
			await expect(client.quiesceRunIndex(100)).rejects.toMatchObject({ code: "unsupported_method" });
			expect((client as unknown as { pending: Map<string, unknown> }).pending.size).toBe(0);
		} finally {
			client.disconnect();
			for (const socket of sockets) socket.destroy();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	});
});

describe("control-loss self-termination (ADR 0007 §1)", () => {
	it("preserves before bounded abort/shutdown even when both host hooks wedge", async () => {
		vi.useFakeTimers();
		const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
		try {
			const dir = mkdtempSync(join(tmpdir(), "teams-orphan-"));
			tempDir = dir;
			const sessionFile = join(dir, "sessions", "child.jsonl");
			const bootstrap = {
				childId: "child-orphan",
				token: TOKEN,
				socketPath: join(dir, "child.sock"),
				sessionDir: join(dir, "sessions"),
				sessionFile,
				cwd: dir,
				configCwd: dir,
				systemPrompt: "child prompt",
				promptMode: "append" as const,
			};
			const calls = { abort: 0, shutdown: 0 };
			const host: ChildBridgeHost = {
				getSessionFile: () => sessionFile,
				getTranscript: () => [],
				getFocus: () => ({
					cwd: dir,
					thinking: "off" as const,
					capabilities: { models: [], thinking: ["off"] as const, commands: [] },
				}),
				controlFocus: async () => {},
				prompt: async () => {},
				steer: async () => {},
				abort: async () => {
					calls.abort += 1;
					await new Promise<void>(() => {});
				},
				shutdown: async () => {
					calls.shutdown += 1;
					await new Promise<void>(() => {});
				},
			};
			bridge = await startChildBridge(bootstrap, host);
			const client = new ChildRpcClient({
				socketPath: bootstrap.socketPath,
				childId: bootstrap.childId,
				token: TOKEN,
			});
			clients.push(client);
			await client.connect();
			await client.prompt("run-orphan", "half-finished work");
			// Partial assistant text exists but the run never settles natively.
			bridge?.publishNativeEvent({
				type: "message_end",
				message: { role: "assistant", content: [{ type: "text", text: "partial findings" }] },
			});

			client.disconnect();
			// Reconnect grace expires without a new authenticated connection.
			await vi.advanceTimersByTimeAsync(5_100);
			// The bounded abort and shutdown also expire; the still-armed exit
			// failsafe is intercepted after preservation.
			await vi.runAllTimersAsync();

			expect(calls.abort).toBe(1);
			expect(calls.shutdown).toBe(1);
			expect(exitSpy).toHaveBeenCalledWith(0);
			const resultFile = bridge?.state().lastOutcome?.resultFile;
			if (!resultFile) throw new Error("Control-loss stop omitted its result artifact");
			const artifact = readFileSync(resultFile, "utf8");
			expect(artifact.startsWith("stopped: parent control lost")).toBe(true);
			expect(artifact).toContain("partial findings");
		} finally {
			exitSpy.mockRestore();
			vi.useRealTimers();
		}
	});

	it("starts the owner deadline after listen and ignores unauthenticated sockets", async () => {
		vi.useFakeTimers();
		try {
			const dir = mkdtempSync(join(tmpdir(), "teams-owner-deadline-"));
			tempDir = dir;
			const sessionFile = join(dir, "sessions", "child.jsonl");
			const bootstrap = {
				childId: "child-owner-deadline",
				token: TOKEN,
				socketPath: join(dir, "child.sock"),
				sessionDir: join(dir, "sessions"),
				sessionFile,
				cwd: dir,
				configCwd: dir,
				systemPrompt: "child prompt",
				promptMode: "append" as const,
			};
			const shutdownCalled = Promise.withResolvers<void>();
			let shutdownCalls = 0;
			const host: ChildBridgeHost = {
				getSessionFile: () => sessionFile,
				getTranscript: () => [],
				getFocus: () => ({
					cwd: dir,
					thinking: "off" as const,
					capabilities: { models: [], thinking: ["off"] as const, commands: [] },
				}),
				controlFocus: async () => {},
				prompt: async () => {},
				steer: async () => {},
				abort: async () => {},
				shutdown: async () => {
					shutdownCalls++;
					shutdownCalled.resolve();
				},
			};
			bridge = await startChildBridge(bootstrap, host);
			const intruder = new ChildRpcClient({
				socketPath: bootstrap.socketPath,
				childId: bootstrap.childId,
				token: "wrong-owner-secret-token",
			});
			const viewer = new ChildRpcClient({
				socketPath: bootstrap.socketPath,
				childId: bootstrap.childId,
				token: deriveViewerToken(bootstrap.childId, TOKEN),
			});
			clients.push(intruder, viewer);
			await expect(intruder.connect()).rejects.toMatchObject({ code: "unauthorized" });
			await expect(viewer.connect()).rejects.toMatchObject({ code: "unauthorized" });
			await vi.advanceTimersByTimeAsync(29_999);
			expect(shutdownCalls).toBe(0);
			await vi.advanceTimersByTimeAsync(2);
			await shutdownCalled.promise;
			expect(shutdownCalls).toBe(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it("intentional close cancels an unclaimed owner deadline", async () => {
		vi.useFakeTimers();
		try {
			const dir = mkdtempSync(join(tmpdir(), "teams-intentional-close-"));
			tempDir = dir;
			const sessionFile = join(dir, "sessions", "child.jsonl");
			const bootstrap = {
				childId: "child-intentional-close",
				token: TOKEN,
				socketPath: join(dir, "child.sock"),
				sessionDir: join(dir, "sessions"),
				sessionFile,
				cwd: dir,
				configCwd: dir,
				systemPrompt: "child prompt",
				promptMode: "append" as const,
			};
			let shutdownCalls = 0;
			const host: ChildBridgeHost = {
				getSessionFile: () => sessionFile,
				getTranscript: () => [],
				getFocus: () => ({
					cwd: dir,
					thinking: "off" as const,
					capabilities: { models: [], thinking: ["off"] as const, commands: [] },
				}),
				controlFocus: async () => {},
				prompt: async () => {},
				steer: async () => {},
				abort: async () => {},
				shutdown: async () => {
					shutdownCalls++;
				},
			};
			bridge = await startChildBridge(bootstrap, host);
			await bridge.close();
			bridge = undefined;
			await vi.advanceTimersByTimeAsync(30_001);
			expect(shutdownCalls).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it("does not stop while the parent reconnects inside the grace window", async () => {
		vi.useFakeTimers();
		try {
			const dir = mkdtempSync(join(tmpdir(), "teams-reconnect-"));
			tempDir = dir;
			const sessionFile = join(dir, "sessions", "child.jsonl");
			const bootstrap = {
				childId: "child-reconnect",
				token: TOKEN,
				socketPath: join(dir, "child.sock"),
				sessionDir: join(dir, "sessions"),
				sessionFile,
				cwd: dir,
				configCwd: dir,
				systemPrompt: "child prompt",
				promptMode: "append" as const,
			};
			const host: ChildBridgeHost = {
				prompt: async () => {
					throw new Error("Reconnect fixture must not prompt");
				},
				getSessionFile: () => sessionFile,
				getTranscript: () => [],
				getFocus: () => ({
					cwd: dir,
					thinking: "off" as const,
					capabilities: { models: [], thinking: ["off"] as const, commands: [] },
				}),
				controlFocus: async () => {},
				steer: async () => {},
				abort: async () => {},
				shutdown: async () => {},
			};
			bridge = await startChildBridge(bootstrap, host);
			const client = new ChildRpcClient({
				socketPath: bootstrap.socketPath,
				childId: bootstrap.childId,
				token: TOKEN,
			});
			clients.push(client);
			await client.connect();
			client.disconnect();
			await vi.advanceTimersByTimeAsync(3_000);
			// The parent reconnects inside the grace window.
			await client.connect();
			await vi.advanceTimersByTimeAsync(6_000);
			const state = await client.state();
			expect(state.childId).toBe("child-reconnect");
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("child control endpoints", () => {
	const childId = "1b0e8a5e-9c3d-4f2a-8d7b-6c1f2e3a4b5c";
	const controlPipe = `\\\\.\\pipe\\pi-teams-${childId}\\control`;
	const terminalPipe = `\\\\.\\pipe\\pi-teams-${childId}\\terminal`;

	it("creates owner-only Unix sockets in one temporary control directory and cleans it up", () => {
		const endpoint = createControlEndpoints("endpoint-unix", { terminal: true });
		const controlDir = dirname(endpoint.socketPath);
		tempDir = controlDir;
		expect(controlDir.startsWith(join(tmpdir(), "pi-teams-"))).toBe(true);
		expect(endpoint.socketPath).toBe(join(controlDir, "control.sock"));
		expect(endpoint.terminalSocketPath).toBe(join(controlDir, "terminal.sock"));
		expect(statSync(controlDir).mode & 0o777).toBe(0o700);
		endpoint.cleanup();
		expect(() => statSync(controlDir)).toThrow();
		// The serialized-path cleanup helper stays idempotent after cleanup.
		expect(() => cleanupControlEndpointPath(endpoint.socketPath, currentPlatform())).not.toThrow();
	});

	it("creates named pipes on win32 without touching the filesystem", () => {
		const endpoint = createControlEndpoints(childId, { terminal: true, platform: "win32" });
		expect(endpoint.socketPath).toBe(controlPipe);
		expect(endpoint.terminalSocketPath).toBe(terminalPipe);
		expect(endpoint.socketPath.length).toBeLessThanOrEqual(256);
		expect(() => endpoint.cleanup()).not.toThrow();
		expect(() => cleanupControlEndpointPath(controlPipe, "win32")).not.toThrow();
		expect(createControlEndpoints(childId, { terminal: false, platform: "win32" }).terminalSocketPath).toBeUndefined();
	});

	it("keeps the Unix socket pathname rules unchanged per platform", () => {
		const unixPath = (bytes: number) => `/${"a".repeat(bytes - 1)}`;
		expect(() => validateControlEndpoints({ socketPath: unixPath(103) }, "darwin")).not.toThrow();
		expect(() => validateControlEndpoints({ socketPath: unixPath(104) }, "darwin")).toThrow(
			"Child socketPath must be absolute and fit in 103 UTF-8 bytes",
		);
		expect(() => validateControlEndpoints({ socketPath: unixPath(107) }, "linux")).not.toThrow();
		expect(() => validateControlEndpoints({ socketPath: unixPath(108) }, "linux")).toThrow(
			"Child socketPath must be absolute and fit in 107 UTF-8 bytes",
		);
		expect(() => validateControlEndpoints({ socketPath: "relative.sock" }, "linux")).toThrow();
		const socketPath = `/${"a".repeat(40)}/control.sock`;
		const terminalSocketPath = `/${"a".repeat(40)}/terminal.sock`;
		expect(() => validateControlEndpoints({ socketPath, terminalSocketPath }, "linux")).not.toThrow();
		for (const invalid of ["/elsewhere/terminal.sock", socketPath, "relative.sock", unixPath(108)]) {
			expect(() => validateControlEndpoints({ socketPath, terminalSocketPath: invalid }, "linux")).toThrow();
		}
	});

	it("accepts only the exact Windows pipe shape with one shared childId", () => {
		expect(() =>
			validateControlEndpoints({ socketPath: controlPipe, terminalSocketPath: terminalPipe }, "win32"),
		).not.toThrow();
		expect(() => validateControlEndpoints({ socketPath: controlPipe }, "win32")).not.toThrow();
		for (const invalid of [
			"/tmp/pi-teams.sock",
			"\\\\.\\pipe\\other-1b0e8a5e-9c3d-4f2a-8d7b-6c1f2e3a4b5c\\control",
			"\\\\.\\pipe\\pi-teams-not-a-uuid\\control",
			`${controlPipe}${"x".repeat(300)}`,
			terminalPipe,
		]) {
			expect(() => validateControlEndpoints({ socketPath: invalid }, "win32")).toThrow();
		}
		for (const invalid of [
			controlPipe,
			"\\\\.\\pipe\\pi-teams-2c1f9b6f-0d4e-5a3b-9e8c-7d2f3e4b5c6d\\terminal",
			"/tmp/terminal.sock",
		]) {
			expect(() =>
				validateControlEndpoints({ socketPath: controlPipe, terminalSocketPath: invalid }, "win32"),
			).toThrow();
		}
	});

	it("selects endpoint rules by platform rather than path shape", () => {
		expect(() => validateControlEndpoints({ socketPath: controlPipe }, "linux")).toThrow();
		expect(() => validateControlEndpoints({ socketPath: controlPipe }, "darwin")).toThrow();
		expect(isWindowsPipeEndpoint(controlPipe)).toBe(true);
		expect(isWindowsPipeEndpoint("/tmp/control.sock")).toBe(false);
		if (process.platform === "win32") return;
		const bootstrap = {
			childId: "endpoint-rules",
			token: TOKEN,
			socketPath: controlPipe,
			sessionDir: "/tmp/pi-teams-endpoint-rules",
			cwd: "/tmp/pi-teams-endpoint-rules",
			configCwd: "/tmp/pi-teams-endpoint-rules",
			systemPrompt: "",
			promptMode: "append" as const,
		};
		expect(() => parseChildBootstrap({ ...bootstrap, terminalSocketPath: terminalPipe })).toThrow();
	});
});
