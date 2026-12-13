import {
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CausalTraceService } from "../../extension-src/pi-teams/app/causal-trace-service.js";
import {
	assertProjectCleanupCatalog,
	emptyProjectCleanupCatalog,
	type ProjectCleanupCatalogV1,
} from "../../extension-src/pi-teams/domain/project-cleanup.js";
import type {
	CleanupOwnershipAdapter,
	ScopedCleanupIdentity,
} from "../../extension-src/pi-teams/pi/cleanup-ownership.js";
import { createNativeTraceProjectLock } from "../../extension-src/pi-teams/pi/native-trace-lock.js";
import { createOwnedCausalTraceSink } from "../../extension-src/pi-teams/pi/trace-owned-host.js";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const creator = (pid: number): ScopedCleanupIdentity => ({
	pid,
	birthId: `birth-${pid}`,
	hostId: "a".repeat(64),
	nonce: "11111111-1111-1111-1111-111111111111",
});
function fixture() {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "trace-owned-")));
	roots.push(root);
	const teamsRoot = join(root, ".pi", "teams");
	mkdirSync(teamsRoot, { recursive: true, mode: 0o700 });
	const directory = join(teamsRoot, "traces", "v1");
	let timeOffset = 0;
	let catalogAvailable = true;
	let catalog: ProjectCleanupCatalogV1 = { ...emptyProjectCleanupCatalog("root"), generation: 1 };
	const prove = vi.fn<CleanupOwnershipAdapter["proveOwner"]>(async () => "dead");
	function scope(sessionId: string, pid: number, retentionSeconds = 1, applyCollection = true, onGuard?: () => void) {
		const identity = creator(pid);
		let writable = true;
		const guard = () => {
			onGuard?.();
			if (!writable) throw new Error("retired scope");
		};
		const ownership: CleanupOwnershipAdapter = { getSelfIdentity: async () => identity, proveOwner: prove };
		const lock = createNativeTraceProjectLock({ teamsRoot, assertWritable: guard, ownership });
		const sink = createOwnedCausalTraceSink({
			teamsRoot,
			sessionId,
			sourceId: `native:${"f".repeat(64)}`,
			maxProjectBytes: 16 * 1024 * 1024,
			retentionSeconds,
			now: () => Date.now() + timeOffset,
			applyCollection,
			assertWritable: guard,
			ownership,
			lock,
			authority: {
				leaseId: `lease-${pid}`,
				identity,
				withCatalog: async (operation) => {
					if (!catalogAvailable) throw new Error("catalog unavailable");
					assertProjectCleanupCatalog(catalog);
					return operation(catalog);
				},
			},
		});
		const service = new CausalTraceService({ sessionId, sink });
		return {
			service,
			retire: () => {
				writable = false;
			},
		};
	}
	return {
		teamsRoot,
		directory,
		scope,
		prove,
		setCatalog: (value: ProjectCleanupCatalogV1) => {
			assertProjectCleanupCatalog(value);
			catalog = value;
		},
		getCatalog: () => catalog,
		unavailableCatalog: () => {
			catalogAvailable = false;
		},
		age: () => {
			timeOffset = 10_000;
		},
		files: () => readdirSync(directory),
	};
}
async function writeScope(scope: ReturnType<ReturnType<typeof fixture>["scope"]>) {
	expect(await scope.service.append({ event: "run.queued", runId: "managed-run" })).toMatchObject({
		status: "written",
	});
	await scope.service.dispose();
}
function serializedPage(page: Record<string, unknown>) {
	const json = JSON.stringify(page);
	const bytes = Buffer.alloc(4096, " ");
	bytes.write(json);
	return bytes;
}
function catalogWithUnit(options: {
	sessionId: string;
	pid: number;
	phase?: "active" | "disposed_retained";
	pinExpiresAt?: number;
}): ProjectCleanupCatalogV1 {
	const leaseId = `lease-${options.pid}`;
	const createdAt = options.pinExpiresAt === undefined ? undefined : options.pinExpiresAt - 100_000;
	return {
		...emptyProjectCleanupCatalog("root"),
		generation: 2,
		sessions: [
			{
				leaseId,
				sessionId: options.sessionId,
				teamId: "team",
				identity: creator(options.pid),
				state: "ended",
				createdAt: 0,
			},
		],
		units: [
			{
				childId: `child-${options.pid}`,
				leaseId,
				sessionId: options.sessionId,
				teamId: "team",
				sessionDirId: "sdk-session-dir",
				runIds: ["run"],
				phase: options.phase ?? "disposed_retained",
				runDirRemoved: false,
				sessionDirRemoved: false,
				updatedAt: Date.now(),
				pins:
					options.pinExpiresAt === undefined || createdAt === undefined
						? []
						: [
								{
									pinId: "pin",
									owner: "user",
									path: "sessions/sdk-session-dir/artifacts/output.json",
									createdAt,
									expiresAt: options.pinExpiresAt,
								},
							],
			},
		],
		transactions: [],
	};
}
describe("native owned trace retention", () => {
	it("binds unique scope files and fixed owner pages without paths or content, then collects only aged positively dead scopes", async () => {
		const fx = fixture();
		await writeScope(fx.scope("old-sdk", 101));
		const old = fx.files();
		expect(old.filter((name) => name.endsWith(".owner.json"))).toHaveLength(1);
		const page = readFileSync(join(fx.directory, old.find((name) => name.endsWith(".owner.json")) ?? "missing"));
		expect(page.length).toBe(4096);
		expect(page.toString()).not.toContain(fx.teamsRoot);
		fx.age();
		await writeScope(fx.scope("new-sdk", 102));
		for (const name of old) expect(fx.files()).not.toContain(name);
		expect(fx.prove).toHaveBeenCalledWith(creator(101));
	});
	it("uses only the actual original disposed scope witness for zero-retention end cleanup", async () => {
		const fx = fixture();
		await writeScope(fx.scope("zero-sdk", 101, 0));
		expect(fx.files()).toEqual([]);
		expect(fx.prove).not.toHaveBeenCalled();
	});
	it.each(["preparation", "first append"] as const)(
		"rolls back a still-exact owner-only page after failed %s",
		async (failure) => {
			const fx = fixture();
			let injected = false;
			const onGuard = () => {
				if (injected) return;
				let names: string[];
				try {
					names = readdirSync(fx.directory);
				} catch {
					return;
				}
				const hasTraceLock = names.some((name) => name.endsWith(".jsonl.lock"));
				const hasMarker = names.some((name) => name.includes(".jsonl.active."));
				const hasTrace = names.some((name) => name.endsWith(".jsonl"));
				const ownerName = names.find((name) => name.endsWith(".owner.json"));
				let pageHasMarker = false;
				if (ownerName) {
					try {
						pageHasMarker = Boolean(JSON.parse(readFileSync(join(fx.directory, ownerName), "utf8")).marker);
					} catch {
						return;
					}
				}
				if (hasTraceLock && !hasTrace && (failure === "preparation" ? !hasMarker : hasMarker && pageHasMarker)) {
					injected = true;
					throw new Error("injected owned trace failure");
				}
			};
			const scope = fx.scope("failed-sdk", 101, 1, true, onGuard);
			expect(await scope.service.append({ event: "run.queued", runId: "managed-run" })).toMatchObject({
				status: "dropped",
				reason: "sink_failure",
			});
			expect(injected).toBe(true);
			await scope.service.dispose();
			expect(fx.files()).toEqual([]);
		},
	);
	it.each(["trace", "marker"] as const)(
		"preserves an owner-only page when failed preparation leaves unknown %s state",
		async (unknownState) => {
			const fx = fixture();
			let injected = false;
			const onGuard = () => {
				if (injected) return;
				let names: string[];
				try {
					names = readdirSync(fx.directory);
				} catch {
					return;
				}
				if (
					names.some((name) => name.endsWith(".jsonl.lock")) &&
					!names.some((name) => name.includes(".jsonl.active."))
				) {
					injected = true;
					throw new Error("injected owned trace failure");
				}
			};
			const scope = fx.scope("failed-sdk", 101, 1, true, onGuard);
			expect(await scope.service.append({ event: "run.queued", runId: "managed-run" })).toMatchObject({
				status: "dropped",
				reason: "sink_failure",
			});
			expect(injected).toBe(true);
			const ownerName = fx.files().find((name) => name.endsWith(".owner.json"));
			if (!ownerName) throw new Error("Missing owner page");
			const key = ownerName.slice(0, -".owner.json".length);
			const unknownName =
				unknownState === "trace" ? `${key}.jsonl` : `${key}.jsonl.active.999.22222222-2222-2222-2222-222222222222`;
			writeFileSync(join(fx.directory, unknownName), "opaque unknown state", { mode: 0o600 });
			await scope.service.dispose();
			expect(fx.files()).toContain(ownerName);
			expect(fx.files()).toContain(unknownName);
		},
	);
	it("does not roll back a changed page after failed preparation", async () => {
		const fx = fixture();
		let injected = false;
		const onGuard = () => {
			if (injected) return;
			let names: string[];
			try {
				names = readdirSync(fx.directory);
			} catch {
				return;
			}
			if (
				names.some((name) => name.endsWith(".jsonl.lock")) &&
				!names.some((name) => name.includes(".jsonl.active."))
			) {
				injected = true;
				throw new Error("injected owned trace failure");
			}
		};
		const scope = fx.scope("failed-sdk", 101, 1, true, onGuard);
		expect(await scope.service.append({ event: "run.queued", runId: "managed-run" })).toMatchObject({
			status: "dropped",
			reason: "sink_failure",
		});
		expect(injected).toBe(true);
		const ownerName = fx.files().find((name) => name.endsWith(".owner.json"));
		if (!ownerName) throw new Error("Missing owner page");
		const ownerPath = join(fx.directory, ownerName);
		const page = JSON.parse(readFileSync(ownerPath, "utf8")) as Record<string, unknown>;
		page.sourceId = `native:${"e".repeat(64)}`;
		writeFileSync(ownerPath, serializedPage(page));
		await scope.service.dispose();
		expect(fx.files()).toContain(ownerName);
	});
	it.each(["replacement", "same-inode mutation"] as const)(
		"protects a %s owner page even when scope and lease remain valid",
		async (change) => {
			const fx = fixture();
			const scope = fx.scope("zero-sdk", 101, 0);
			expect(await scope.service.append({ event: "run.queued", runId: "managed-run" })).toMatchObject({
				status: "written",
			});
			const ownerName = fx.files().find((name) => name.endsWith(".owner.json"));
			const traceName = fx.files().find((name) => name.endsWith(".jsonl"));
			if (!ownerName || !traceName) throw new Error("Missing owned trace files");
			const ownerPath = join(fx.directory, ownerName);
			const originalIdentity = lstatSync(ownerPath);
			const page = JSON.parse(readFileSync(ownerPath, "utf8")) as Record<string, unknown>;
			page.sourceId = `native:${"e".repeat(64)}`;
			const bytes = serializedPage(page);
			if (change === "replacement") {
				const replacementPath = join(fx.directory, "replacement-owner.tmp");
				writeFileSync(replacementPath, bytes, { mode: 0o600 });
				renameSync(replacementPath, ownerPath);
				expect(lstatSync(ownerPath).ino).not.toBe(originalIdentity.ino);
			} else {
				writeFileSync(ownerPath, bytes);
				expect(lstatSync(ownerPath).ino).toBe(originalIdentity.ino);
			}
			await scope.service.dispose();
			expect(fx.files()).toContain(ownerName);
			expect(fx.files()).toContain(traceName);
		},
	);
	it("does not apply retention in contained native mode", async () => {
		const fx = fixture();
		await writeScope(fx.scope("contained", 101, 0, false));
		expect(fx.files().filter((name) => name.endsWith(".jsonl"))).toHaveLength(1);
	});
	it.each(["live", "unknown"] as const)(
		"protects %s old writers instead of deriving death from page or age",
		async (proof) => {
			const fx = fixture();
			await writeScope(fx.scope("old-sdk", 101));
			const old = fx.files();
			fx.age();
			fx.prove.mockResolvedValue(proof);
			await writeScope(fx.scope("new-sdk", 102));
			for (const name of old) expect(fx.files()).toContain(name);
		},
	);
	it("protects active/reopened SDK leases even with a positive dead old process", async () => {
		const fx = fixture();
		await writeScope(fx.scope("reopened", 101));
		const old = fx.files();
		fx.age();
		fx.setCatalog({
			...fx.getCatalog(),
			sessions: [
				{
					leaseId: "replacement",
					sessionId: "reopened",
					teamId: "team",
					identity: creator(103),
					state: "active",
					createdAt: Date.now(),
				},
			],
		});
		await writeScope(fx.scope("new-sdk", 102));
		for (const name of old) expect(fx.files()).toContain(name);
		expect(fx.prove).not.toHaveBeenCalled();
	});
	it("protects corrupt owner pages, legacy traces and replaced trace inodes", async () => {
		const fx = fixture();
		await writeScope(fx.scope("corrupt", 101));
		const corruptPage = fx.files().find((name) => name.endsWith(".owner.json"));
		if (!corruptPage) throw new Error("Missing page");
		writeFileSync(join(fx.directory, corruptPage), "{".padEnd(4096, " "), { mode: 0o600 });
		await writeScope(fx.scope("changed-inode", 103));
		const changed = fx.files().find((name) => name.endsWith(".jsonl") && !corruptPage.startsWith(name.slice(0, -6)));
		if (!changed) throw new Error("Missing trace");
		const bytes = readFileSync(join(fx.directory, changed));
		renameSync(join(fx.directory, changed), join(fx.teamsRoot, "original-debug-file"));
		writeFileSync(join(fx.directory, changed), bytes, { mode: 0o600 });
		const legacy = `${"b".repeat(64)}.jsonl`;
		writeFileSync(join(fx.directory, legacy), "opaque legacy", { mode: 0o600 });
		const protectedNames = fx.files();
		fx.age();
		await writeScope(fx.scope("new-sdk", 102));
		for (const name of protectedNames) expect(fx.files()).toContain(name);
	});
	it.each(["pin", "unresolved-unit", "catalog-unknown", "foreign-owner"])(
		"protects %s instead of treating metadata or absence as authority",
		async (blocker) => {
			const fx = fixture();
			await writeScope(fx.scope("old-sdk", 101));
			const old = fx.files();
			fx.age();
			if (blocker === "catalog-unknown") fx.unavailableCatalog();
			else if (blocker === "foreign-owner") {
				const name = old.find((entry) => entry.endsWith(".owner.json"));
				if (!name) throw new Error("Missing owner");
				const page = JSON.parse(readFileSync(join(fx.directory, name), "utf8"));
				page.identity.hostId = "b".repeat(64);
				writeFileSync(join(fx.directory, name), JSON.stringify(page).padEnd(4096, " "));
			} else {
				fx.setCatalog(
					catalogWithUnit({
						sessionId: "old-sdk",
						pid: 101,
						phase: blocker === "pin" ? "disposed_retained" : "active",
						...(blocker === "pin" ? { pinExpiresAt: Date.now() + 100_000 } : {}),
					}),
				);
			}
			await writeScope(fx.scope("new-sdk", 102));
			for (const name of old) expect(fx.files()).toContain(name);
			expect(fx.prove).not.toHaveBeenCalled();
		},
	);
	it.each(["expired", "unrelated-session"] as const)(
		"does not let an %s catalog pin retain an unrelated old trace",
		async (kind) => {
			const fx = fixture();
			await writeScope(fx.scope("old-sdk", 101));
			const old = fx.files();
			fx.age();
			fx.setCatalog(
				catalogWithUnit({
					sessionId: kind === "expired" ? "old-sdk" : "other-sdk",
					pid: kind === "expired" ? 101 : 103,
					pinExpiresAt: kind === "expired" ? Date.now() - 1 : Date.now() + 100_000,
				}),
			);
			await writeScope(fx.scope("new-sdk", 102));
			for (const name of old) expect(fx.files()).not.toContain(name);
			expect(fx.prove).toHaveBeenCalledWith(creator(101));
		},
	);
	it("protects a stalled old-owner proof and never acts when it eventually resolves", async () => {
		const fx = fixture();
		await writeScope(fx.scope("old-sdk", 101));
		const old = fx.files();
		fx.age();
		const proof = Promise.withResolvers<"dead">();
		fx.prove.mockImplementation(() => proof.promise);
		await writeScope(fx.scope("new-sdk", 102));
		proof.resolve("dead");
		await new Promise<void>((resolve) => setImmediate(resolve));
		for (const name of old) expect(fx.files()).toContain(name);
	});
	it("does not collect an owned trace moved from another canonical project", async () => {
		const foreign = fixture();
		await writeScope(foreign.scope("foreign-sdk", 101));
		const local = fixture();
		await writeScope(local.scope("local-first", 102));
		const moved = foreign.files();
		for (const name of moved) renameSync(join(foreign.directory, name), join(local.directory, name));
		local.age();
		await writeScope(local.scope("local-next", 103));
		for (const name of moved) expect(local.files()).toContain(name);
	});
	it("bounds a startup pass to eight fresh owner probes and sixteen file removals", async () => {
		const fx = fixture();
		for (let index = 0; index < 9; index++) await writeScope(fx.scope(`old-sdk-${index}`, 101 + index, 604800));
		const old = fx.files();
		expect(old).toHaveLength(18);
		fx.age();
		fx.prove.mockClear();
		await writeScope(fx.scope("new-sdk", 200));
		const remainingOld = old.filter((name) => fx.files().includes(name));
		expect(fx.prove.mock.calls.length).toBeLessThanOrEqual(8);
		expect(old.length - remainingOld.length).toBeLessThanOrEqual(16);
		expect(remainingOld.length).toBeGreaterThanOrEqual(2);
	});
	it("keeps same-SDK scopes isolated instead of rebinding a prior writer's file", async () => {
		const fx = fixture();
		await writeScope(fx.scope("same-sdk", 101));
		const first = fx.files().find((name) => name.endsWith(".jsonl"));
		await writeScope(fx.scope("same-sdk", 101));
		expect(fx.files().filter((name) => name.endsWith(".jsonl"))).toHaveLength(2);
		expect(fx.files()).toContain(first);
	});
});
