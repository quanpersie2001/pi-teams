import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProjectCleanupService } from "../../extension-src/pi-teams/app/project-cleanup-service.js";
import { ProjectCleanupHostAdapter } from "../../extension-src/pi-teams/pi/cleanup-host.js";
import {
	createWindowsCleanupMetadataStorage,
	resolveWindowsCleanupMetadataScriptPath,
} from "../../extension-src/pi-teams/pi/windows-cleanup-metadata.js";
import { ensureWindowsPeerStorage } from "../../extension-src/pi-teams/pi/windows-peer-acl.js";
import { resolveWindowsPowerShellPath } from "../../extension-src/pi-teams/pi/windows-powershell.js";

vi.mock("node:child_process", () => ({ execFileSync: vi.fn() }));
vi.mock("../../extension-src/pi-teams/pi/windows-peer-acl.js", () => ({ ensureWindowsPeerStorage: vi.fn() }));
const roots: string[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	vi.resetAllMocks();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture() {
	vi.spyOn(process, "platform", "get").mockReturnValue("win32");
	const temp = realpathSync(mkdtempSync(join(tmpdir(), "windows-cleanup-metadata-")));
	roots.push(temp);
	const root = join(temp, ".pi", "teams");
	mkdirSync(root, { recursive: true });
	vi.mocked(execFileSync).mockImplementation((_command, args, options) => {
		if (!args) throw new Error("Missing helper arguments");
		const mode = args[args.indexOf("-Mode") + 1];
		if (mode === "Probe")
			return JSON.stringify({ reparsePoint: lstatSync(args[args.indexOf("-Path") + 1]).isSymbolicLink() });
		if (mode !== "Batch") return JSON.stringify({ safe: true });
		const paths = new Map<string, unknown>();
		const observe = (path: string, recurse: boolean) => {
			if (!existsSync(path) || paths.has(path)) return;
			const stats = lstatSync(path);
			paths.set(path, {
				path,
				reparsePoint: stats.isSymbolicLink(),
				directory: stats.isDirectory(),
				birthtimeMs: stats.birthtimeMs,
				mtimeMs: stats.mtimeMs,
				size: stats.size,
			});
			if (recurse && stats.isDirectory()) for (const name of readdirSync(path)) observe(join(path, name), true);
		};
		observe(root, false);
		observe(join(root, ".gc-v1"), true);
		const request = JSON.parse(String(options?.input ?? "{}")) as {
			paths: string[];
			created: { path: string; dev: string; ino: string }[];
		};
		for (const receipt of request.created) {
			const stats = lstatSync(receipt.path, { bigint: true });
			if (String(stats.dev) !== receipt.dev || String(stats.ino) !== receipt.ino)
				throw new Error("native receipt identity mismatch");
		}
		for (const path of request.paths) {
			let current = path;
			while (current !== root) {
				observe(current, current === path);
				current = dirname(current);
			}
		}
		return JSON.stringify({ safe: true, paths: [...paths.values()] });
	});
	vi.mocked(ensureWindowsPeerStorage).mockImplementation(async (path) => {
		mkdirSync(path, { recursive: true });
		return true;
	});
	return { root, cwd: temp, storage: createWindowsCleanupMetadataStorage(root) };
}

describe("Windows metadata storage proof", () => {
	it("resolves the packaged static helper", () => {
		expect(resolveWindowsCleanupMetadataScriptPath(pathToFileURL(resolve("dist/extensions/pi-teams.js")).href)).toBe(
			resolve("extension-src/pi-teams/pi/windows-cleanup-metadata.ps1"),
		);
	});
	it("requires preparation and provisions only the metadata leaf with bounded static commands", async () => {
		const { root, storage } = fixture();
		expect(() => storage.assertWritable()).toThrow("not prepared");
		await storage.prepare();
		expect(ensureWindowsPeerStorage).toHaveBeenCalledExactlyOnceWith(join(root, ".gc-v1"), undefined, {
			strictDescendantOwners: true,
		});
		vi.mocked(execFileSync).mockClear();
		storage.assertWritable();
		expect(execFileSync).toHaveBeenCalledTimes(1);
		for (const [command, args, options] of vi.mocked(execFileSync).mock.calls) {
			expect(command).toBe(resolveWindowsPowerShellPath());
			expect(args).toContain("-File");
			expect(args).not.toContain("-Command");
			expect(options).toMatchObject({ timeout: 15_000, maxBuffer: 2 * 1024 * 1024, windowsHide: true });
		}
	});
	it("captures existing metadata with a fresh read-only Batch and no provisioning", () => {
		const { root, storage } = fixture();
		mkdirSync(join(root, ".gc-v1"));
		writeFileSync(join(root, ".gc-v1", "existing"), "unchanged");
		storage.captureExisting();
		expect(ensureWindowsPeerStorage).not.toHaveBeenCalled();
		expect(execFileSync).toHaveBeenCalledTimes(1);
		const [, args, options] = vi.mocked(execFileSync).mock.calls[0];
		expect(args?.[args.indexOf("-Mode") + 1]).toBe("Batch");
		expect(JSON.parse(String(options?.input))).toEqual({ paths: [], created: [] });
		expect(readFileSync(join(root, ".gc-v1", "existing"), "utf8")).toBe("unchanged");
		storage.withProof(() => expect(storage.isReparsePoint(root, lstatSync(root))).toBe(false));
	});
	it("fails closed for missing or invalid existing directories without creating them", () => {
		const { root, storage } = fixture();
		for (const invalid of ["missing-metadata", "file-metadata", "missing-root", "file-root"]) {
			rmSync(root, { recursive: true, force: true });
			if (invalid === "file-root") writeFileSync(root, "not a directory");
			else if (invalid !== "missing-root") {
				mkdirSync(root);
				if (invalid === "file-metadata") writeFileSync(join(root, ".gc-v1"), "not a directory");
			}
			expect(() => storage.captureExisting()).toThrow();
			expect(() => storage.assertWritable()).toThrow("not prepared");
		}
		expect(ensureWindowsPeerStorage).not.toHaveBeenCalled();
		expect(execFileSync).not.toHaveBeenCalled();
	});
	it("clears an earlier capture after unsafe, partial or failed ACL/reparse proof", () => {
		const { root, storage } = fixture();
		mkdirSync(join(root, ".gc-v1"));
		const native = vi.mocked(execFileSync).getMockImplementation();
		if (!native) throw new Error("Missing simulated native helper");
		for (const output of ['{"safe":false}', '{"safe":true,"paths":[]}', "invalid-json"]) {
			vi.mocked(execFileSync).mockImplementation(native);
			storage.captureExisting();
			vi.mocked(execFileSync).mockReturnValue(output);
			expect(() => storage.captureExisting()).toThrow();
			vi.mocked(execFileSync).mockImplementation(native);
			expect(() => storage.withProof(() => {})).toThrow("not prepared");
		}
		storage.captureExisting();
		vi.mocked(execFileSync).mockImplementation(() => {
			throw new Error("ACL proof failed");
		});
		expect(() => storage.captureExisting()).toThrow("ACL proof failed");
		expect(() => storage.assertWritable()).toThrow("not prepared");
		expect(ensureWindowsPeerStorage).not.toHaveBeenCalled();
	});
	it("fails before provisioning when root/ancestor/owner/write-ACE proof fails", async () => {
		const { storage } = fixture();
		for (const output of ['{"safe":false}', "{}", "garbage"]) {
			vi.mocked(execFileSync).mockReturnValue(output);
			await expect(storage.prepare()).rejects.toThrow();
		}
		expect(ensureWindowsPeerStorage).not.toHaveBeenCalled();
	});
	it("rejects failed provisioning and freshly revoked ACLs", async () => {
		const { storage } = fixture();
		vi.mocked(ensureWindowsPeerStorage).mockResolvedValueOnce(false);
		await expect(storage.prepare()).rejects.toThrow();
		expect(() => storage.assertWritable()).toThrow();
		await storage.prepare();
		vi.mocked(execFileSync).mockImplementation(() => {
			throw new Error("revoked ACL / timeout");
		});
		expect(() => storage.assertWritable()).toThrow();
	});
	it("rejects replaced roots and metadata directories", async () => {
		const { root, storage } = fixture();
		await storage.prepare();
		renameSync(join(root, ".gc-v1"), join(root, "old-gc"));
		mkdirSync(join(root, ".gc-v1"));
		expect(() => storage.assertWritable()).toThrow("identity changed");
		await storage.prepare();
		renameSync(root, `${root}-old`);
		mkdirSync(root);
		expect(() => storage.assertWritable()).toThrow("identity changed");
	});
	it("requires actual attributes, returns unknown on errors, and never trusts Node stats alone", () => {
		const { root, storage } = fixture();
		const stats = lstatSync(root);
		vi.mocked(execFileSync).mockReturnValue('{"reparsePoint":true}');
		expect(storage.isReparsePoint(root, stats)).toBe(true);
		vi.mocked(execFileSync).mockReturnValue('{"reparsePoint":false}');
		expect(storage.isReparsePoint(root, stats)).toBe(false);
		vi.mocked(execFileSync).mockReturnValue("{}");
		expect(storage.isReparsePoint(root, stats)).toBeUndefined();
		vi.mocked(execFileSync).mockImplementation(() => {
			throw new Error("probe failed");
		});
		expect(storage.isReparsePoint(root, stats)).toBeUndefined();
	});
	it.skipIf(process.platform === "win32")("rejects symlink roots before provisioning", async () => {
		const { root } = fixture();
		symlinkSync(root, `${root}-link`, "dir");
		await expect(createWindowsCleanupMetadataStorage(`${root}-link`).prepare()).rejects.toThrow();
		expect(ensureWindowsPeerStorage).not.toHaveBeenCalled();
	});
	it("reuses only exact observed identities inside synchronous scopes", async () => {
		const { root, storage } = fixture();
		await storage.prepare();
		vi.mocked(execFileSync).mockClear();
		storage.withProof(() => {
			expect(storage.isReparsePoint(root, lstatSync(root))).toBe(false);
			expect(storage.isReparsePoint(root, lstatSync(root))).toBe(false);
		});
		expect(execFileSync).toHaveBeenCalledTimes(1);
		storage.isReparsePoint(root, lstatSync(root));
		expect(execFileSync).toHaveBeenCalledTimes(2);
		storage.withProof(() => {
			const added = join(root, ".gc-v1", "new-file");
			writeFileSync(added, "new");
			const before = vi.mocked(execFileSync).mock.calls.length;
			expect(storage.isReparsePoint(added, lstatSync(added))).toBe(false);
			expect(execFileSync).toHaveBeenCalledTimes(before + 1);
		});
		expect(() => storage.withProof(() => Promise.resolve())).toThrow("synchronous");
		const before = vi.mocked(execFileSync).mock.calls.length;
		storage.isReparsePoint(root, lstatSync(root));
		expect(execFileSync).toHaveBeenCalledTimes(before + 1);
	});
	it("batches registration, catalog read and reconciliation within twenty native commands", async () => {
		const { root, cwd, storage } = fixture();
		const identity = { pid: process.pid, birthId: "birth", nonce: randomUUID() };
		const host = new ProjectCleanupHostAdapter({
			configCwd: cwd,
			platform: "win32",
			getLockIdentity: () => identity,
			assertMetadataWritable: storage.assertWritable,
			withMetadataProof: storage.withProof,
			recordMetadataCreation: storage.recordMetadataCreation,
			isReparsePoint: storage.isReparsePoint,
		});
		const service = new ProjectCleanupService({ host, evidence: {} });
		await storage.prepare();
		const prepareCount =
			vi.mocked(execFileSync).mock.calls.length + vi.mocked(ensureWindowsPeerStorage).mock.calls.length;
		vi.mocked(execFileSync).mockClear();
		await service.registerSession({ sessionId: "session", teamId: "team", identity, exclusive: true });
		const registerCount = vi.mocked(execFileSync).mock.calls.length;
		await host.readCatalog();
		await host.readCatalog(); // Controller reconcile performs one more catalog read.
		const count = prepareCount + vi.mocked(execFileSync).mock.calls.length;
		expect({ prepareCount, registerCount, count }).toEqual({ prepareCount: 3, registerCount: 14, count: 19 });
		expect(count).toBeLessThanOrEqual(20);
		const catalogPath = join(root, ".gc-v1", "catalog.v1.json");
		const original = readFileSync(catalogPath, "utf8");
		await expect(
			host.transact(() => {
				vi.mocked(execFileSync).mockImplementation(() => {
					throw new Error("revoked ACL");
				});
				return { value: undefined, changed: true };
			}),
		).rejects.toThrow("revoked ACL");
		expect(readFileSync(catalogPath, "utf8")).toBe(original);
	});
	it("batches optional runtime subtrees rather than probing each measured child", async () => {
		const { root, cwd, storage } = fixture();
		await storage.prepare();
		const run = join(root, "sessions", "child");
		mkdirSync(join(run, "nested"), { recursive: true });
		for (let i = 0; i < 20; i++) writeFileSync(join(run, "nested", `${i}.txt`), "data");
		const host = new ProjectCleanupHostAdapter({
			configCwd: cwd,
			platform: "win32",
			getLockIdentity: () => undefined,
			assertMetadataWritable: storage.assertWritable,
			withMetadataProof: storage.withProof,
			recordMetadataCreation: storage.recordMetadataCreation,
			isReparsePoint: storage.isReparsePoint,
		});
		vi.mocked(execFileSync).mockClear();
		expect((await host.inspectDirectory({ kind: "runDir", childId: "child" }))?.bytes).toBe(80);
		expect(execFileSync).toHaveBeenCalledTimes(1);
	});
	it("rejects partial, unsafe and oversized batch evidence without retaining a snapshot", async () => {
		const { root, storage } = fixture();
		await storage.prepare();
		const native = vi.mocked(execFileSync).getMockImplementation();
		if (!native) throw new Error("Missing simulated native helper");
		for (const transform of [
			(value: Record<string, unknown>) => ({ ...value, paths: undefined }),
			(value: Record<string, unknown>) => ({ ...value, paths: [] }),
			(value: Record<string, unknown>) => ({ ...value, paths: Array(4097).fill({}) }),
			(value: Record<string, unknown>) => ({
				...value,
				paths: (value.paths as Record<string, unknown>[]).map((row) => ({ ...row, reparsePoint: true })),
			}),
			(value: Record<string, unknown>) => ({
				...value,
				paths: (value.paths as Record<string, unknown>[]).map((row) => ({ ...row, birthtimeMs: -1 })),
			}),
		]) {
			vi.mocked(execFileSync).mockImplementation((...args) => {
				const value = JSON.parse(String(native(...args))) as Record<string, unknown>;
				return JSON.stringify(transform(value));
			});
			const operation = vi.fn();
			expect(() => storage.withProof(operation)).toThrow();
			expect(operation).not.toHaveBeenCalled();
		}
		vi.mocked(execFileSync).mockImplementation(native);
		storage.withProof(() => {
			const before = vi.mocked(execFileSync).mock.calls.length;
			mkdirSync(join(root, "changed"));
			expect(storage.isReparsePoint(root, lstatSync(root))).toBe(false);
			expect(execFileSync).toHaveBeenCalledTimes(before + 1);
		});
		expect(() => storage.withProof(() => {}, [dirname(root)])).toThrow("Invalid Windows proof paths");
	});
	it("limits creation receipts to new scoped entries and flushes them before returning", async () => {
		const { root, storage } = fixture();
		await storage.prepare();
		const existing = join(root, ".gc-v1", "existing");
		writeFileSync(existing, "old");
		expect(() => storage.recordMetadataCreation(existing, lstatSync(existing))).toThrow();
		vi.mocked(execFileSync).mockClear();
		storage.withProof(() => {
			expect(() => storage.recordMetadataCreation(existing, lstatSync(existing))).toThrow();
			const path = join(root, ".gc-v1", "new");
			writeFileSync(path, "new", { flag: "wx" });
			storage.recordMetadataCreation(path, lstatSync(path));
		});
		expect(execFileSync).toHaveBeenCalledTimes(2); // Entry proof and final repair+proof.
		const request = JSON.parse(String(vi.mocked(execFileSync).mock.calls[1][2]?.input));
		const stats = lstatSync(join(root, ".gc-v1", "new"), { bigint: true });
		expect(request.created).toMatchObject([{ dev: String(stats.dev), ino: String(stats.ino) }]);
		storage.withProof(() => {});
		const next = JSON.parse(String(vi.mocked(execFileSync).mock.lastCall?.[2]?.input));
		expect(next.created).toEqual([]);
	});
	it("rejects changed receipts and discards receipts after failed operations", async () => {
		const { root, storage } = fixture();
		await storage.prepare();
		const created = join(root, ".gc-v1", "created");
		expect(() =>
			storage.withProof(() => {
				writeFileSync(created, "new", { flag: "wx" });
				storage.recordMetadataCreation(created, lstatSync(created));
				writeFileSync(created, "changed");
			}),
		).toThrow("changed before proof");
		storage.withProof(() => {});
		const next = JSON.parse(String(vi.mocked(execFileSync).mock.lastCall?.[2]?.input));
		expect(next.created).toEqual([]);
	});
});
