import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	childSessionMetadata,
	childSessionStats,
	nativeSessionUsageSourceId,
} from "../../extension-src/pi-teams/pi/child-session-stats.js";

const usage = (n: number, cost: unknown = n / 100) => ({
	input: n,
	output: n * 2,
	cacheRead: n * 3,
	cacheWrite: n * 4,
	cost: { total: cost },
});

describe("native child session stats", () => {
	it("includes all native entries, not just the current branch or assignment", () => {
		const entries = [
			{ type: "message", message: { role: "user" } },
			{ type: "message", message: { role: "assistant", content: [{ type: "toolCall" }], usage: usage(1) } },
			{ type: "message", message: { role: "toolResult", usage: usage(2) } },
			{ type: "usage", usage: usage(3) },
			{ type: "compaction", usage: usage(4) },
			{ type: "branch_summary", usage: usage(5) },
		];
		expect(childSessionStats(entries)).toEqual({
			userMessages: 1,
			assistantMessages: 1,
			toolCalls: 1,
			toolResults: 1,
			totalMessages: 3,
			tokens: { input: 15, output: 30, cacheRead: 45, cacheWrite: 60, total: 150 },
			cost: expect.closeTo(0.15),
		});
		// Reloading the same native log preserves cumulative cold-continuation totals.
		expect(childSessionStats(JSON.parse(JSON.stringify(entries)))).toEqual(childSessionStats(entries));
		expect(childSessionStats([])?.tokens.total).toBe(0);
		expect(childSessionStats([])).not.toHaveProperty("cost");
		expect(childSessionStats([{ type: "message", message: { role: "user" } }])).not.toHaveProperty("cost");
		expect(childSessionStats([{ type: "usage", usage: usage(0, 0) }])?.cost).toBe(0);
	});

	it.each([undefined, Number.NaN, Number.POSITIVE_INFINITY, -1, "0.5"])(
		"omits incomplete/invalid recorded cost %s",
		(cost) => {
			const invalid = usage(2, cost);
			if (cost === undefined) delete (invalid as { cost?: unknown }).cost;
			expect(
				childSessionStats([
					{ type: "usage", usage: usage(1) },
					{ type: "compaction", usage: invalid },
				]),
			).not.toHaveProperty("cost");
		},
	);

	it("keeps absent native stats unavailable", () => {
		expect(childSessionStats(undefined)).toBeUndefined();
	});
});

describe("native budget snapshot identity and availability", () => {
	it.skipIf(process.platform === "win32")(
		"uses the same source for file aliases and before/after first persistence",
		() => {
			const root = mkdtempSync(join(tmpdir(), "native-source-key-"));
			try {
				const file = join(root, "native.jsonl");
				const before = nativeSessionUsageSourceId("sdk", file);
				writeFileSync(file, "");
				const alias = join(root, "alias.jsonl");
				symlinkSync(file, alias);
				expect(nativeSessionUsageSourceId("sdk", file)).toBe(before);
				expect(nativeSessionUsageSourceId("sdk", alias)).toBe(before);
				const aliasDir = join(root, "alias-dir");
				symlinkSync(root, aliasDir);
				const planned = join(aliasDir, "not-created", "nested", "future.jsonl");
				const plannedId = nativeSessionUsageSourceId("sdk", planned);
				mkdirSync(join(root, "not-created", "nested"), { recursive: true });
				writeFileSync(planned, "");
				expect(nativeSessionUsageSourceId("sdk", join(root, "not-created", "nested", "future.jsonl"))).toBe(plannedId);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		},
	);

	it("keys a source by native session and file, never by assignment", () => {
		const id = nativeSessionUsageSourceId("sdk-session", "/private/native/session.jsonl");
		expect(id).toMatch(/^native:[a-f0-9]{64}$/);
		expect(id).not.toContain("private");
		expect(nativeSessionUsageSourceId("sdk-session", "/private/native/./session.jsonl")).toBe(id);
		expect(nativeSessionUsageSourceId("other-session", "/private/native/session.jsonl")).not.toBe(id);
		expect(nativeSessionUsageSourceId("sdk-session", "/private/native/clone.jsonl")).not.toBe(id);
		const entries = [{ type: "usage", usage: usage(2) }];
		const before = childSessionMetadata(entries, "sdk-session", "/private/native/session.jsonl");
		expect(
			childSessionMetadata(JSON.parse(JSON.stringify(entries)), "sdk-session", "/private/native/session.jsonl"),
		).toEqual(before);
		expect(before?.sessionUsage).toMatchObject({
			sourceId: id,
			tokensComplete: true,
			inputTokens: 2,
			outputTokens: 4,
			cost: 0.02,
		});
	});
	it.each([
		[undefined, undefined],
		["", "/x"],
		["sdk", "relative.jsonl"],
		["sdk", "/bad\0path"],
		["x".repeat(257), "/x"],
	])("does not fabricate a source identity for %s / %s", (id, file) => {
		expect(nativeSessionUsageSourceId(id, file)).toBeUndefined();
		expect(childSessionMetadata([], id, file)?.sessionUsage).not.toHaveProperty("sourceId");
	});
	it("distinguishes a known empty native billing ledger from unavailable billing", () => {
		expect(childSessionMetadata(undefined)).toBeUndefined();
		const empty = childSessionMetadata([
			{ type: "message", message: { role: "user" } },
			{ type: "message", message: { role: "toolResult" } },
		]);
		expect(empty?.sessionUsage).toMatchObject({ cost: 0, tokensComplete: true });
		expect(empty).not.toHaveProperty("stats");
		for (const entry of [
			{ type: "usage" },
			{ type: "compaction" },
			{ type: "branch_summary" },
			{ type: "message", message: { role: "assistant" } },
		]) {
			const metadata = childSessionMetadata([entry]);
			expect(metadata?.sessionUsage?.tokensComplete).toBe(false);
			expect(metadata?.sessionUsage).not.toHaveProperty("cost");
		}
	});
	it.each([undefined, -1, 1.5, Number.NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
		"marks invalid native token counters %s unavailable",
		(input) => {
			const metadata = childSessionMetadata([{ type: "usage", usage: { ...usage(1), input } }]);
			expect(metadata?.sessionUsage?.tokensComplete).toBe(false);
			expect(metadata?.sessionUsage).not.toHaveProperty("cost");
		},
	);
	it.each([{ type: "future_billing" }, { type: "message" }, { type: "message", message: { role: "future_provider" } }])(
		"does not label opaque native billing as an empty free ledger: %j",
		(entry) => {
			const metadata = childSessionMetadata([entry]);
			expect(metadata?.sessionUsage?.tokensComplete).toBe(false);
			expect(metadata?.sessionUsage).not.toHaveProperty("cost");
		},
	);
	it.each(["aborted", "error"])("does not treat %s zero/partial billing as complete", (stopReason) => {
		const metadata = childSessionMetadata([
			{ type: "message", message: { role: "assistant", stopReason, usage: usage(0, 0) } },
		]);
		expect(metadata?.sessionUsage?.tokensComplete).toBe(false);
		expect(metadata?.sessionUsage).not.toHaveProperty("cost");
	});
	it("rejects aggregate counter overflow without losing the native source identity", () => {
		const metadata = childSessionMetadata(
			[
				{
					type: "usage",
					usage: { input: Number.MAX_SAFE_INTEGER, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 1 } },
				},
			],
			"sdk",
			"/native/file",
		);
		expect(metadata?.sessionUsage?.sourceId).toMatch(/^native:/);
		expect(metadata?.sessionUsage?.tokensComplete).toBe(false);
		expect(metadata?.sessionUsage).not.toHaveProperty("cost");
	});
});
