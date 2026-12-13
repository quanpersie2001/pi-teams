import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentRegistryEntry, CompletedRunHistoryEntry } from "../../extension-src/pi-teams/app/run-registry.js";
import {
	createSubagentRunStore,
	historyFilePath,
	registryFilePath,
} from "../../extension-src/pi-teams/pi/registry-host.js";

const faults = vi.hoisted(() => ({ historyRename: false }));
vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	return {
		...actual,
		renameSync: (...args: Parameters<typeof actual.renameSync>) => {
			if (faults.historyRename && String(args[1]).endsWith("history.json"))
				throw new Error("injected history rename failure");
			return actual.renameSync(...args);
		},
	};
});
const roots: string[] = [];
afterEach(() => {
	faults.historyRename = false;
	vi.restoreAllMocks();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture() {
	const cwd = mkdtempSync(join(tmpdir(), "private-retirement-"));
	roots.push(cwd);
	mkdirSync(join(cwd, ".pi"));
	const store = createSubagentRunStore(cwd);
	const entry: AgentRegistryEntry = {
		id: "retired-original",
		type: "worker",
		description: "private source",
		backend: "process",
		status: "completed",
		owner: { kind: "conversation", sessionId: "actual-owner-override" },
		nativeWriterId: "native-writer",
		delivery: "none",
		startedAt: 1,
		completedAt: 2,
		cwd,
		configCwd: cwd,
		sessionFile: join(cwd, ".pi", "teams", "sessions", "child", "session.jsonl"),
		resultFile: join(cwd, ".pi", "teams", "sessions", "child", "runs", "result.md"),
		result: "PRIVATE INLINE CONTENT",
	};
	const history: CompletedRunHistoryEntry = { ...entry, completedAt: 2 };
	const grant = { id: entry.id, owner: entry.owner };
	store.writeOwnedRegistry?.("native-writer", [entry], [grant]);
	store.recordCompleted(history);
	const fence = join(
		cwd,
		".pi",
		"teams",
		".retired-runs-v1",
		`${createHash("sha256").update(entry.id).digest("hex")}.json`,
	);
	const expected = { registry: [entry], history: [history] };
	const retire = (verify = (_identity: typeof grant) => true) =>
		store.retirePrivateReferences?.("native-writer", [grant], expected, verify);
	return { cwd, store, entry, history, grant, fence, expected, retire };
}

describe("durable private-reference retirement", () => {
	it("fences every same-authority writer without confusing actual conversation owner and native emitter", () => {
		const fx = fixture();
		const foreign: AgentRegistryEntry = {
			...fx.entry,
			id: "untouched",
			nativeWriterId: "another-writer",
			owner: { kind: "conversation", sessionId: "foreign-owner" },
		};
		fx.store.writeOwnedRegistry?.("another-writer", [foreign], [{ id: foreign.id, owner: foreign.owner }]);
		fx.store.recordCompleted({ ...foreign, completedAt: 2 });
		expect(fx.retire()).toEqual([fx.entry.id]);
		expect(fx.store.isRetiredRun?.(fx.entry.id)).toBe(true);
		expect(fx.store.readRegistry()).toEqual([foreign]);
		expect(fx.store.readHistory()).toEqual([{ ...foreign, completedAt: 2 }]);
		expect(() => fx.store.recordCompleted(fx.history)).toThrow(/retired/);
		expect(() => fx.store.writeOwnedRegistry?.("native-writer", [fx.entry], [fx.grant])).toThrow(/retired/);
		expect(() => fx.store.writeOwnedRegistry?.("actual-owner-override", [fx.entry])).toThrow(/retired/);
		expect(() => fx.store.writeRegistry([fx.entry])).toThrow(/retired/);
		const serialized = readFileSync(fx.fence, "utf8");
		for (const secret of [fx.entry.id, fx.entry.sessionFile, fx.entry.resultFile, fx.entry.result])
			if (secret) expect(serialized).not.toContain(secret);
		expect(JSON.parse(serialized)).toMatchObject({ version: 1, runKey: expect.stringMatching(/^[a-f0-9]{64}$/) });
	});

	it("does not infer authorization from absent history or a writer stamp", () => {
		const fx = fixture();
		expect(() => fx.retire(() => false)).toThrow(/positive disposal/);
		expect(existsSync(fx.fence)).toBe(false);
		const emptyId = { id: "remember-disabled", owner: fx.entry.owner };
		expect(() =>
			fx.store.retirePrivateReferences?.("native-writer", [emptyId], { registry: [], history: [] }, () => false),
		).toThrow(/positive disposal/);
		expect(
			fx.store.retirePrivateReferences?.("native-writer", [emptyId], { registry: [], history: [] }, () => true),
		).toEqual([emptyId.id]);
		expect(() =>
			fx.store.recordCompleted({
				...fx.history,
				id: emptyId.id,
				owner: { kind: "conversation", sessionId: "different-owner" },
			}),
		).toThrow(/retired/);
	});

	it("revalidates exact snapshots before publishing a fence", () => {
		const fx = fixture();
		const changed = { ...fx.history, result: "a newer durable outcome" };
		fx.store.recordCompleted(changed);
		const verify = vi.fn(() => true);
		expect(() => fx.retire(verify)).toThrow(/snapshot is stale/);
		expect(verify).not.toHaveBeenCalled();
		expect(existsSync(fx.fence)).toBe(false);
		expect(fx.store.readHistory()).toEqual([changed]);
	});

	it.each([
		"handle",
		"recovery",
		"recovery-empty",
		"worktree",
		"released-worktree",
		"worktree-result",
		"extension",
		"duplicate",
		"opaque",
	])("protects %s data even when the external verifier says yes", (kind) => {
		const fx = fixture();
		const rows: unknown[] = [fx.entry];
		if (kind === "handle")
			rows[0] = {
				...fx.entry,
				handle: {
					kind: "process",
					childId: "child",
					token: "token",
					socketPath: "/tmp/socket",
					runDir: "/tmp/run",
					launcher: { kind: "headless", childId: "child" },
				},
			};
		if (kind === "recovery") rows[0] = { ...fx.entry, recoveryError: "unknown cleanup" };
		if (kind === "recovery-empty") rows[0] = { ...fx.entry, recoveryError: "" };
		if (kind === "worktree") rows[0] = { ...fx.entry, worktree: { baseRepo: "/repo", path: "/worktree" } };
		if (kind === "released-worktree")
			rows[0] = { ...fx.entry, worktree: { baseRepo: "/repo", path: "/worktree" }, worktreeReleased: true };
		if (kind === "worktree-result")
			rows[0] = {
				...fx.entry,
				worktreeResult: {
					branch: "kept",
					path: "/worktree",
					hasChanges: true,
					baseSha: "base",
					commitSha: "commit",
					commits: ["commit"],
				},
			};
		if (kind === "extension") rows[0] = { ...fx.entry, owner: { kind: "extension", id: "foreign-extension" } };
		if (kind === "duplicate") rows.push(fx.entry);
		if (kind === "opaque") rows[0] = { ...fx.entry, version: 99 };
		fx.expected.registry = rows as AgentRegistryEntry[];
		writeFileSync(registryFilePath(fx.cwd), JSON.stringify(rows));
		const before = readFileSync(registryFilePath(fx.cwd), "utf8");
		expect(() => fx.retire()).toThrow();
		expect(existsSync(fx.fence)).toBe(false);
		expect(readFileSync(registryFilePath(fx.cwd), "utf8")).toBe(before);
	});

	it("rejects reentrant or non-positive verification before mutation", () => {
		const fx = fixture();
		expect(() =>
			fx.retire(() => {
				fx.store.recordCompleted({ ...fx.history, id: "reentrant" });
				return true;
			}),
		).toThrow(/read-only/);
		expect(() => fx.retire(() => Promise.resolve(true) as unknown as boolean)).toThrow(/positive disposal/);
		expect(existsSync(fx.fence)).toBe(false);
	});

	it("keeps the durable fence across failed sanitation and safely retries exact leftover rows", () => {
		const fx = fixture();
		faults.historyRename = true;
		expect(() => fx.retire()).toThrow(/injected history rename/);
		expect(fx.store.isRetiredRun?.(fx.entry.id)).toBe(true);
		expect(fx.store.readHistory()).toEqual([]);
		expect(fx.store.readRegistry()).toEqual([]);
		expect(fx.store.readReferenceSnapshot?.().history).toEqual([fx.history]);
		expect(() => fx.store.recordCompleted(fx.history)).toThrow(/retired/);
		faults.historyRename = false;
		expect(fx.retire()).toEqual([fx.entry.id]);
		expect(fx.store.readReferenceSnapshot?.()).toEqual({ registry: [], history: [] });
	});

	it("does not sanitize foreign or changed rows that appear after the retirement fence", () => {
		const fx = fixture();
		fx.retire();
		const changed = {
			...fx.history,
			result: "UNKNOWN LATE DATA",
			owner: { kind: "conversation", sessionId: "foreign" },
		};
		writeFileSync(historyFilePath(fx.cwd), JSON.stringify([changed]));
		expect(fx.store.readHistory()).toEqual([]);
		expect(fx.store.readReferenceSnapshot?.().history).toEqual([changed]);
		expect(() => fx.retire()).toThrow(/conflicting history/);
		expect(JSON.parse(readFileSync(historyFilePath(fx.cwd), "utf8"))).toEqual([changed]);
	});

	it("treats opaque fence metadata as unknown rather than permitting ID reuse", () => {
		const fx = fixture();
		fx.retire();
		writeFileSync(fx.fence, '{"version":99}');
		expect(() => fx.store.isRetiredRun?.(fx.entry.id)).toThrow(/Opaque|incompatible/);
		expect(() => fx.store.recordCompleted(fx.history)).toThrow(/Opaque|incompatible/);
		expect(readFileSync(historyFilePath(fx.cwd), "utf8").trim()).toBe("[]");
	});
});
