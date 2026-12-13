import { describe, expect, it } from "vitest";
import {
	assertChildState,
	CHILD_RUN_INDEX_MAX_IDS,
	ChildProtocolError,
	type ChildState,
	decodeChildFrame,
	encodeChildFrame,
	parseChildRequest,
	parseChildRunIndexFinality,
} from "../../extension-src/pi-teams/domain/child-protocol.js";
import { boundedToolResult } from "../../extension-src/pi-teams/domain/transcript.js";
import { childSessionMetadata } from "../../extension-src/pi-teams/pi/child-session-stats.js";

const validState: ChildState = {
	childId: "child-a",
	pid: process.pid,
	execution: "idle",
	transcript: {
		items: [{ kind: "user", timestamp: 1, text: "hello" }],
		cursor: 1,
		offset: 0,
		truncated: false,
	},
	seq: 0,
};

describe("child protocol framing", () => {
	it("encodes UTF-8 JSON as one newline-delimited frame", () => {
		const frame = encodeChildFrame({ id: "r1", value: "é" });
		expect(frame.at(-1)).toBe(10);
		expect(frame.byteLength).toBe(Buffer.byteLength('{"id":"r1","value":"é"}\n'));
		expect(decodeChildFrame(frame.subarray(0, -1))).toEqual({ id: "r1", value: "é" });
	});

	it("rejects oversized and non-serializable frames and malformed JSON", () => {
		expect(() => encodeChildFrame({ value: "é" }, 10)).toThrowError(ChildProtocolError);
		expect(() => decodeChildFrame(Buffer.from("{"))).toThrowError(ChildProtocolError);
		const cyclic: Record<string, unknown> = {};
		cyclic.self = cyclic;
		expect(() => encodeChildFrame(cyclic)).toThrowError(ChildProtocolError);
	});

	it("accepts only a known RPC method and an object params envelope", () => {
		expect(parseChildRequest({ id: "q1", method: "state", params: {} })).toEqual({
			id: "q1",
			method: "state",
			params: {},
		});
		expect(() => parseChildRequest({ id: "q2", method: "spawn", params: {} })).toThrowError(ChildProtocolError);
		expect(() => parseChildRequest({ id: "q3", method: "state", params: [] })).toThrowError(ChildProtocolError);
		expect(parseChildRequest({ id: "q4", method: "quiesce_run_index", params: {} }).method).toBe("quiesce_run_index");
	});

	it("strictly parses and freezes authenticated child run-index finality", () => {
		const source = {
			version: 1,
			childId: "child-a",
			pid: process.pid,
			finalSeq: 4,
			state: "complete",
			runIds: ["run-a", "run-b"],
		};
		const finality = parseChildRunIndexFinality(source, "child-a");
		source.runIds.push("later-mutation");
		expect(finality.runIds).toEqual(["run-a", "run-b"]);
		expect(Object.isFrozen(finality)).toBe(true);
		expect(Object.isFrozen(finality.runIds)).toBe(true);
		expect(() => parseChildRunIndexFinality({ ...source, childId: "child-b" }, "child-a")).toThrow(/identity/);
		expect(() => parseChildRunIndexFinality({ ...source, runIds: ["run-a", "run-a"] }, "child-a")).toThrow(/sorted/);
		expect(() => parseChildRunIndexFinality({ ...source, runIds: ["run-b", "run-a"] }, "child-a")).toThrow(/sorted/);
		expect(() =>
			parseChildRunIndexFinality(
				{ ...source, runIds: Array.from({ length: CHILD_RUN_INDEX_MAX_IDS + 1 }, (_, i) => `r${i}`) },
				"child-a",
			),
		).toThrow(/too many/);
		expect(() => parseChildRunIndexFinality({ ...source, pid: 0 }, "child-a")).toThrow(/pid/);
		expect(() => parseChildRunIndexFinality({ ...source, finalSeq: -1 }, "child-a")).toThrow(/sequence/);
		expect(() => parseChildRunIndexFinality({ ...source, extra: true }, "child-a")).toThrow(/unexpected/);
		expect(
			parseChildRunIndexFinality(
				{ ...source, state: "incomplete", reason: "run_id_overflow", runIds: ["run-a", "run-b"] },
				"child-a",
			).state,
		).toBe("incomplete");
		expect(() => parseChildRunIndexFinality({ ...source, state: "incomplete" }, "child-a")).toThrowError(
			ChildProtocolError,
		);
	});
});

describe("child state validation", () => {
	it("accepts a bounded transcript snapshot with absolute cursor offsets", () => {
		expect(assertChildState(validState, "child-a")).toEqual(validState);
	});

	it("rejects identity and inconsistent transcript offsets", () => {
		expect(() => assertChildState(validState, "child-b")).toThrowError(ChildProtocolError);
		expect(() =>
			assertChildState({ ...validState, transcript: { ...validState.transcript, offset: 1 } }, "child-a"),
		).toThrowError(ChildProtocolError);
	});
	it("roundtrips native session stats with unavailable billing and validates model reasoning", () => {
		const state = {
			...validState,
			focus: {
				cwd: "/child",
				thinking: "off",
				model: { provider: "native", id: "selected", name: "Native selected", reasoning: false },
				...childSessionMetadata([{ type: "usage", usage: { input: 3, output: 2, cacheRead: 1, cacheWrite: 0 } }]),
				capabilities: { models: [], thinking: ["off"], commands: [] },
			},
		};
		expect(assertChildState(JSON.parse(JSON.stringify(state)), "child-a").focus?.sessionUsage).not.toHaveProperty(
			"cost",
		);
		// Old v2 parents ignore additive fields but require cost whenever legacy stats exists.
		expect(state.focus).not.toHaveProperty("stats");
		const billed = childSessionMetadata([{ type: "usage", usage: { input: 1, cost: { total: 0 } } }]);
		expect(billed?.stats?.cost).toBe(0);
		expect(() =>
			assertChildState(
				{ ...state, focus: { ...state.focus, stats: { ...billed?.stats, cost: undefined } } },
				"child-a",
			),
		).toThrowError(ChildProtocolError);
		for (const cost of [-1, NaN, Infinity]) {
			expect(() =>
				assertChildState(
					{ ...state, focus: { ...state.focus, sessionUsage: { ...state.focus.sessionUsage, cost } } },
					"child-a",
				),
			).toThrowError(ChildProtocolError);
		}
		expect(() =>
			assertChildState(
				{ ...state, focus: { ...state.focus, model: { ...state.focus.model, reasoning: "yes" } } },
				"child-a",
			),
		).toThrowError(ChildProtocolError);
		for (const input of [-1, NaN, Infinity]) {
			expect(() =>
				assertChildState(
					{
						...state,
						focus: { ...state.focus, sessionUsage: { ...state.focus.sessionUsage, inputTokens: input } },
					},
					"child-a",
				),
			).toThrowError(ChildProtocolError);
		}
	});

	it("validates additive native budget identity/coverage while accepting legacy absence", () => {
		const usage = { scope: "session", inputTokens: 1, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
		const withUsage = (value: unknown) => ({
			...validState,
			focus: {
				cwd: "/child",
				thinking: "off",
				sessionUsage: value,
				capabilities: { models: [], thinking: ["off"], commands: [] },
			},
		});
		expect(() => assertChildState(withUsage(usage), "child-a")).not.toThrow();
		expect(() =>
			assertChildState(withUsage({ ...usage, sourceId: `native:${"a".repeat(64)}`, tokensComplete: true }), "child-a"),
		).not.toThrow();
		for (const invalid of [
			{ sourceId: "/private/path" },
			{ sourceId: "native:short" },
			{ tokensComplete: "yes" },
			{ tokensComplete: true, inputTokens: 1.5 },
		])
			expect(() => assertChildState(withUsage({ ...usage, ...invalid }), "child-a")).toThrow(ChildProtocolError);
	});

	it("validates focus capabilities and streamed transcript identity", () => {
		const focused: ChildState = {
			...validState,
			transcript: {
				items: [{ kind: "assistant", timestamp: 2, id: "run:1:0", revision: 1, partial: true, text: "par" }],
				cursor: 1,
				offset: 0,
				truncated: false,
			},
			focus: {
				cwd: "/tmp/child",
				thinking: "high",
				capabilities: { models: [], thinking: ["high"], commands: ["model", "thinking"] },
			},
		};
		expect(assertChildState(focused, "child-a")).toEqual(focused);
		expect(() =>
			assertChildState(
				{
					...focused,
					focus: {
						...focused.focus,
						capabilities: { models: [], thinking: ["instant"], commands: ["model"] },
					},
				},
				"child-a",
			),
		).toThrowError(ChildProtocolError);
		expect(() =>
			assertChildState(
				{
					...focused,
					transcript: {
						...focused.transcript,
						items: [{ kind: "assistant", timestamp: 2, partial: true, text: "missing identity" }],
					},
				},
				"child-a",
			),
		).toThrowError(ChildProtocolError);
	});
});

it("frames bounded structured results with explicit image/detail truncation", () => {
	const projected = boundedToolResult(
		[
			{ type: "image", data: "A".repeat(1_000_000), mimeType: "image/png" },
			{ type: "text", text: "😀".repeat(100_000) },
		],
		{ diff: "😀".repeat(100_000) },
	);
	const state = {
		...validState,
		transcript: { ...validState.transcript, items: [{ kind: "toolResult", timestamp: 1, ...projected }] },
	};
	const frame = encodeChildFrame({ id: "state", ok: true, result: state });
	expect(frame.byteLength).toBeLessThan(100_000);
	expect(projected.metadata?.resultTruncated).toBe(true);
	expect(projected.result.some((block) => block.type === "image")).toBe(false);
	expect(assertChildState((decodeChildFrame(frame) as { result: unknown }).result, "child-a")).toEqual(state);
});
