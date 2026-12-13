import { execFileSync } from "node:child_process";
import {
	chmodSync,
	closeSync,
	constants,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CleanupOwnerProof } from "../../extension-src/pi-teams/domain/project-cleanup.js";
import type {
	CleanupOwnershipAdapter,
	ScopedCleanupIdentity,
} from "../../extension-src/pi-teams/pi/cleanup-ownership.js";
import { createNativeTraceProjectLock } from "../../extension-src/pi-teams/pi/native-trace-lock.js";
import { withRunStoreLock } from "../../extension-src/pi-teams/pi/run-store-lock.js";

const ioHooks = vi.hoisted(() => ({
	lstat: undefined as ((path: string) => Promise<import("node:fs").Stats> | undefined) | undefined,
	open: undefined as ((path: string, flags: number) => Promise<FileHandle> | undefined) | undefined,
	beforeSyncOpen: undefined as ((path: string, flags: number) => void) | undefined,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		lstat: (path: string) => ioHooks.lstat?.(path) ?? actual.lstat(path),
		open: (path: string, flags: number, ...rest: unknown[]) =>
			ioHooks.open?.(path, flags) ?? Reflect.apply(actual.open, actual, [path, flags, ...rest]),
	};
});
vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	return {
		...actual,
		openSync: (path: string, flags: number, ...rest: unknown[]) => {
			ioHooks.beforeSyncOpen?.(path, flags);
			return Reflect.apply(actual.openSync, actual, [path, flags, ...rest]);
		},
	};
});

const SELF_IDENTITY: ScopedCleanupIdentity = {
	pid: 101,
	birthId: "self-birth-id",
	nonce: "11111111-1111-1111-1111-111111111111",
	hostId: "a".repeat(64),
};
const OTHER_IDENTITY: ScopedCleanupIdentity = {
	pid: 202,
	birthId: "owner-birth-id",
	nonce: "22222222-2222-2222-2222-222222222222",
	hostId: SELF_IDENTITY.hostId,
};
const FOREIGN_IDENTITY: ScopedCleanupIdentity = { ...OTHER_IDENTITY, hostId: "b".repeat(64) };
const OWNER_TOKEN = "33333333-3333-3333-3333-333333333333";
const REPLACEMENT_TOKEN = "44444444-4444-4444-4444-444444444444";
const lockRoots: string[] = [];

function fixture() {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-teams-native-trace-lock-")));
	const piPath = join(root, ".pi");
	const teamsRoot = join(piPath, "teams");
	mkdirSync(teamsRoot, { recursive: true, mode: 0o700 });
	chmodSync(piPath, 0o700);
	chmodSync(teamsRoot, 0o700);
	lockRoots.push(root);
	return { root, piPath, teamsRoot, lockPath: join(teamsRoot, ".causal-trace-native.lock") };
}

afterEach(() => {
	ioHooks.lstat = undefined;
	ioHooks.open = undefined;
	ioHooks.beforeSyncOpen = undefined;
	for (const root of lockRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function ownership(
	proveOwner: (identity: Parameters<CleanupOwnershipAdapter["proveOwner"]>[0]) => Promise<CleanupOwnerProof>,
) {
	return {
		getSelfIdentity: vi.fn(async () => ({ ...SELF_IDENTITY })),
		proveOwner: vi.fn(proveOwner),
	} satisfies CleanupOwnershipAdapter;
}

function serializedRecord(token: string, identity: ScopedCleanupIdentity = OTHER_IDENTITY, version = 1): string {
	return JSON.stringify({ token, version, identity });
}

function writeLock(path: string, contents: string): void {
	writeFileSync(path, contents, { encoding: "utf8", mode: 0o600 });
	chmodSync(path, 0o600);
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((resolvePromise) => {
		resolve = resolvePromise;
	});
	return { promise, resolve };
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("native trace project lock", () => {
	it.skipIf(process.platform === "win32")(
		"bounds an async regular-file to FIFO replacement without entering the operation",
		async () => {
			const fx = fixture();
			writeLock(fx.lockPath, serializedRecord(OWNER_TOKEN));
			const lock = createNativeTraceProjectLock({
				teamsRoot: fx.teamsRoot,
				assertWritable: () => {},
				ownership: ownership(async () => "live"),
			});
			let swapped = false;
			let keeper: number | undefined;
			const operation = vi.fn(async () => {});
			ioHooks.open = (path) => {
				if (path === fx.lockPath && !swapped) {
					swapped = true;
					unlinkSync(path);
					execFileSync("mkfifo", ["-m", "600", path]);
				}
				return undefined;
			};
			const started = performance.now();
			const attempt = lock.withLock(operation).then(
				() => "entered",
				() => "refused",
			);
			let result: string | undefined;
			try {
				result = await Promise.race([attempt, delay(700).then(() => undefined)]);
			} finally {
				// Release a pre-fix blocked open so RED runs cannot strand a libuv worker or the test process.
				if (swapped && result === undefined) keeper = openSync(fx.lockPath, constants.O_RDWR | constants.O_NONBLOCK);
				await attempt;
				if (keeper !== undefined) closeSync(keeper);
			}
			expect(result).toBe("refused");
			expect(performance.now() - started).toBeLessThan(700);
			expect(operation).not.toHaveBeenCalled();
			expect(lstatSync(fx.lockPath).isFIFO()).toBe(true);
		},
	);
	it.skipIf(process.platform === "win32")(
		"uses nonblocking reads for a FIFO replacement in the synchronous revalidation window",
		async () => {
			const fx = fixture();
			writeLock(fx.lockPath, serializedRecord(OWNER_TOKEN));
			const lock = createNativeTraceProjectLock({
				teamsRoot: fx.teamsRoot,
				assertWritable: () => {},
				ownership: ownership(async () => "dead"),
			});
			let keeper: number | undefined;
			let readFlags: number | undefined;
			ioHooks.beforeSyncOpen = (path, flags) => {
				if (path !== fx.lockPath || (flags & constants.O_CREAT) !== 0 || readFlags !== undefined) return;
				readFlags = flags;
				unlinkSync(path);
				execFileSync("mkfifo", ["-m", "600", path]);
				keeper = openSync(path, constants.O_RDWR | constants.O_NONBLOCK);
			};
			const operation = vi.fn(async () => {});
			try {
				await expect(lock.withLock(operation)).rejects.toThrow("unavailable");
			} finally {
				if (keeper !== undefined) closeSync(keeper);
			}
			expect((readFlags ?? 0) & constants.O_NONBLOCK).not.toBe(0);
			expect(operation).not.toHaveBeenCalled();
			expect(lstatSync(fx.lockPath).isFIFO()).toBe(true);
		},
	);
	it("times out a stalled open and closes a late handle without consuming it or entering", async () => {
		const fx = fixture();
		writeLock(fx.lockPath, serializedRecord(OWNER_TOKEN));
		const lock = createNativeTraceProjectLock({
			teamsRoot: fx.teamsRoot,
			assertWritable: () => {},
			ownership: ownership(async () => "dead"),
		});
		const opening = deferred<FileHandle>();
		const close = vi.fn(async () => {});
		const stat = vi.fn();
		ioHooks.open = (path) => (path === fx.lockPath ? opening.promise : undefined);
		const operation = vi.fn(async () => {});
		const attempt = lock.withLock(operation).then(
			() => "entered",
			() => "refused",
		);
		const result = await Promise.race([attempt, delay(700).then(() => undefined)]);
		opening.resolve({ close, stat } as unknown as FileHandle);
		await attempt;
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(result).toBe("refused");
		expect(close).toHaveBeenCalledTimes(1);
		expect(stat).not.toHaveBeenCalled();
		expect(operation).not.toHaveBeenCalled();
		expect(readFileSync(fx.lockPath, "utf8")).toBe(serializedRecord(OWNER_TOKEN));
	});

	it("shares the acquisition deadline across slow root metadata reads", async () => {
		const fx = fixture();
		const adapter = ownership(async () => "live");
		const lock = createNativeTraceProjectLock({
			teamsRoot: fx.teamsRoot,
			assertWritable: () => {},
			ownership: adapter,
		});
		const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
		ioHooks.lstat = (path) =>
			path === fx.piPath || path === fx.teamsRoot
				? new Promise((resolve) => setTimeout(() => resolve(actual.lstat(path)), 90))
				: undefined;
		const operation = vi.fn(async () => {});
		const started = performance.now();
		await expect(lock.withLock(operation)).rejects.toThrow("unavailable");
		expect(performance.now() - started).toBeLessThan(700);
		expect(operation).not.toHaveBeenCalled();
		expect(adapter.getSelfIdentity).not.toHaveBeenCalled();
	});
	it("bounds a stalled descriptor read and closes it without late mutation", async () => {
		const fx = fixture();
		writeLock(fx.lockPath, serializedRecord(OWNER_TOKEN));
		const lock = createNativeTraceProjectLock({
			teamsRoot: fx.teamsRoot,
			assertWritable: () => {},
			ownership: ownership(async () => "dead"),
		});
		const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
		const reading = deferred<{ bytesRead: number; buffer: Buffer }>();
		let closes = 0;
		ioHooks.open = (path, flags) =>
			path !== fx.lockPath
				? undefined
				: actual.open(path, flags).then(
						(handle) =>
							new Proxy(handle, {
								get(target, property) {
									if (property === "read") return () => reading.promise;
									if (property === "close")
										return () => {
											closes++;
											return target.close();
										};
									const value = Reflect.get(target, property, target);
									return typeof value === "function" ? value.bind(target) : value;
								},
							}),
					);
		const operation = vi.fn(async () => {});
		const attempt = lock.withLock(operation).then(
			() => "entered",
			() => "refused",
		);
		const result = await Promise.race([attempt, delay(700).then(() => undefined)]);
		reading.resolve({ bytesRead: 0, buffer: Buffer.alloc(0) });
		await attempt;
		expect(result).toBe("refused");
		expect(closes).toBe(1);
		expect(operation).not.toHaveBeenCalled();
		expect(readFileSync(fx.lockPath, "utf8")).toBe(serializedRecord(OWNER_TOKEN));
	});
	it("accepts a readable non-writable project .pi parent without changing its mode", async () => {
		const fx = fixture();
		chmodSync(fx.piPath, 0o755);
		const lock = createNativeTraceProjectLock({
			teamsRoot: fx.teamsRoot,
			assertWritable: () => {},
			ownership: ownership(async () => "live"),
		});
		await expect(lock.withLock(async () => "ok")).resolves.toBe("ok");
		if (process.platform !== "win32") expect(lstatSync(fx.piPath).mode & 0o777).toBe(0o755);
	});

	it("serializes separate instances for the full awaited operation", async () => {
		const { teamsRoot } = fixture();
		const sharedOwnership = ownership(async () => "live");
		const firstLock = createNativeTraceProjectLock({ teamsRoot, assertWritable: () => {}, ownership: sharedOwnership });
		const secondLock = createNativeTraceProjectLock({
			teamsRoot,
			assertWritable: () => {},
			ownership: sharedOwnership,
		});
		const firstStarted = deferred<void>();
		const releaseFirst = deferred<void>();
		const order: string[] = [];

		const first = firstLock.withLock(async () => {
			order.push("first-start");
			firstStarted.resolve();
			await releaseFirst.promise;
			order.push("first-end");
		});
		await firstStarted.promise;
		const second = secondLock.withLock(async () => {
			order.push("second");
		});
		await delay(25);
		expect(order).toEqual(["first-start"]);
		releaseFirst.resolve();
		await Promise.all([first, second]);
		expect(order).toEqual(["first-start", "first-end", "second"]);
		expect(existsSync(join(teamsRoot, ".causal-trace-native.lock"))).toBe(false);
	});

	it("preserves live, unknown, foreign, legacy, newer, and corrupt lock records", async () => {
		const rows: Array<{
			name: string;
			contents: string;
			proof: CleanupOwnerProof;
			shouldProbe: boolean;
		}> = [
			{ name: "live", contents: serializedRecord(OWNER_TOKEN), proof: "live", shouldProbe: true },
			{ name: "unknown", contents: serializedRecord(OWNER_TOKEN), proof: "unknown", shouldProbe: true },
			{
				name: "foreign scope",
				contents: serializedRecord(OWNER_TOKEN, FOREIGN_IDENTITY),
				proof: "dead",
				shouldProbe: false,
			},
			{
				name: "legacy missing host scope",
				contents: JSON.stringify({
					token: OWNER_TOKEN,
					version: 1,
					identity: { ...OTHER_IDENTITY, hostId: undefined },
				}),
				proof: "dead",
				shouldProbe: false,
			},
			{
				name: "newer version",
				contents: serializedRecord(OWNER_TOKEN, OTHER_IDENTITY, 2),
				proof: "dead",
				shouldProbe: false,
			},
			{
				name: "unknown identity field",
				contents: JSON.stringify({ version: 1, token: OWNER_TOKEN, identity: { ...OTHER_IDENTITY, future: true } }),
				proof: "dead",
				shouldProbe: false,
			},
			{ name: "corrupt", contents: "{corrupt", proof: "dead", shouldProbe: false },
		];

		for (const row of rows) {
			const { teamsRoot, lockPath } = fixture();
			writeLock(lockPath, row.contents);
			const proveOwner = vi.fn(async () => row.proof);
			const adapter = ownership(proveOwner);
			const lock = createNativeTraceProjectLock({ teamsRoot, assertWritable: () => {}, ownership: adapter });
			const operation = vi.fn(async () => undefined);
			const startedAt = performance.now();
			await expect(lock.withLock(operation)).rejects.toThrow("Native causal trace storage is unavailable");
			expect(performance.now() - startedAt).toBeLessThan(700);
			expect(operation).not.toHaveBeenCalled();
			expect(readFileSync(lockPath, "utf8")).toBe(row.contents);
			expect(proveOwner).toHaveBeenCalledTimes(row.shouldProbe ? 1 : 0);
		}
	});

	it("refuses replacement between construction and the first operation", async () => {
		const fx = fixture();
		const lock = createNativeTraceProjectLock({
			teamsRoot: fx.teamsRoot,
			assertWritable: () => {},
			ownership: ownership(async () => "live"),
		});
		renameSync(fx.teamsRoot, join(fx.piPath, "original-teams"));
		mkdirSync(fx.teamsRoot, { mode: 0o700 });
		const operation = vi.fn(async () => {});
		await expect(lock.withLock(operation)).rejects.toThrow("unavailable");
		expect(operation).not.toHaveBeenCalled();
	});
	it("pins the root and ownership methods when the capability is constructed", async () => {
		const fx = fixture();
		const adapter = ownership(async () => "live");
		const originalProof = adapter.proveOwner;
		const lock = createNativeTraceProjectLock({
			teamsRoot: fx.teamsRoot,
			assertWritable: () => {},
			ownership: adapter,
		});
		adapter.proveOwner = vi.fn(async () => "dead");
		writeLock(fx.lockPath, serializedRecord(OWNER_TOKEN));
		await expect(lock.withLock(async () => {})).rejects.toThrow("unavailable");
		expect(originalProof).toHaveBeenCalledTimes(1);
		expect(adapter.proveOwner).not.toHaveBeenCalled();
		unlinkSync(fx.lockPath);
		renameSync(fx.teamsRoot, join(fx.piPath, "original-teams"));
		mkdirSync(fx.teamsRoot, { mode: 0o700 });
		const operation = vi.fn(async () => {});
		await expect(lock.withLock(operation)).rejects.toThrow("unavailable");
		expect(operation).not.toHaveBeenCalled();
	});
	it("rolls back an own short partial JSON prefix after a write failure", async () => {
		const fx = fixture();
		let interrupted = false;
		const lock = createNativeTraceProjectLock({
			teamsRoot: fx.teamsRoot,
			ownership: ownership(async () => "live"),
			assertWritable: () => {
				if (existsSync(fx.lockPath) && !interrupted) {
					const contents = readFileSync(fx.lockPath, "utf8");
					if (contents.length > 5) {
						writeFileSync(fx.lockPath, contents.slice(0, 5));
						interrupted = true;
					}
				}
				if (interrupted) throw new Error("write interrupted");
			},
		});
		await expect(lock.withLock(async () => {})).rejects.toThrow("unavailable");
		expect(existsSync(fx.lockPath)).toBe(false);
	});
	it("fences concurrent dead-owner claimers without holding the metadata gate during awaited work", async () => {
		for (let round = 0; round < 3; round++) {
			const fx = fixture();
			writeLock(fx.lockPath, serializedRecord(OWNER_TOKEN));
			const adapter = ownership(async (identity) => (identity.pid === OTHER_IDENTITY.pid ? "dead" : "live"));
			let active = 0,
				maximum = 0;
			const locks = Array.from({ length: 3 }, () =>
				createNativeTraceProjectLock({ teamsRoot: fx.teamsRoot, assertWritable: () => {}, ownership: adapter }),
			);
			await Promise.all(
				locks.map((lock) =>
					lock.withLock(async () => {
						active++;
						maximum = Math.max(maximum, active);
						expect(
							withRunStoreLock(fx.teamsRoot, () => "short unrelated metadata write", {
								getHostId: () => SELF_IDENTITY.hostId,
							}),
						).toBe("short unrelated metadata write");
						await delay(5);
						active--;
					}),
				),
			);
			expect(maximum).toBe(1);
			expect(existsSync(fx.lockPath)).toBe(false);
		}
	});
	it("recovers a same-host lock only after positive dead proof", async () => {
		const { teamsRoot, lockPath } = fixture();
		const oldContents = serializedRecord(OWNER_TOKEN);
		writeLock(lockPath, oldContents);
		const adapter = ownership(async () => "dead");
		const lock = createNativeTraceProjectLock({ teamsRoot, assertWritable: () => {}, ownership: adapter });
		const operation = vi.fn(async () => "completed");

		await expect(lock.withLock(operation)).resolves.toBe("completed");
		expect(adapter.proveOwner).toHaveBeenCalledTimes(1);
		expect(adapter.proveOwner).toHaveBeenCalledWith(OTHER_IDENTITY);
		expect(operation).toHaveBeenCalledTimes(1);
		expect(existsSync(lockPath)).toBe(false);
	});

	it("preserves a replacement installed while dead-owner proof is pending", async () => {
		const { teamsRoot, lockPath } = fixture();
		writeLock(lockPath, serializedRecord(OWNER_TOKEN));
		const proofStarted = deferred<void>();
		const finishProof = deferred<CleanupOwnerProof>();
		const adapter = ownership(async () => {
			proofStarted.resolve();
			return finishProof.promise;
		});
		const lock = createNativeTraceProjectLock({ teamsRoot, assertWritable: () => {}, ownership: adapter });
		const operation = vi.fn(async () => undefined);
		const attempt = lock.withLock(operation);
		await proofStarted.promise;
		const replacement = serializedRecord(REPLACEMENT_TOKEN);
		unlinkSync(lockPath);
		writeLock(lockPath, replacement);
		finishProof.resolve("dead");

		await expect(attempt).rejects.toThrow("Native causal trace storage is unavailable");
		expect(operation).not.toHaveBeenCalled();
		expect(readFileSync(lockPath, "utf8")).toBe(replacement);
		expect(adapter.proveOwner).toHaveBeenCalledTimes(1);
	});

	it("refuses a waiting operation when captured authority is revoked", async () => {
		const { teamsRoot, lockPath } = fixture();
		writeLock(lockPath, serializedRecord(OWNER_TOKEN));
		const proofStarted = deferred<void>();
		const finishProof = deferred<CleanupOwnerProof>();
		const adapter = ownership(async () => {
			proofStarted.resolve();
			return finishProof.promise;
		});
		let writable = true;
		const lock = createNativeTraceProjectLock({
			teamsRoot,
			assertWritable: () => {
				if (!writable) throw new Error("revoked");
			},
			ownership: adapter,
		});
		const operation = vi.fn(async () => undefined);
		const attempt = lock.withLock(operation);
		await proofStarted.promise;
		writable = false;
		finishProof.resolve("live");

		await expect(attempt).rejects.toThrow("Native causal trace storage is unavailable");
		expect(operation).not.toHaveBeenCalled();
		expect(readFileSync(lockPath, "utf8")).toBe(serializedRecord(OWNER_TOKEN));
	});

	it("refuses a waiting operation when the captured teams root is replaced", async () => {
		const { piPath, teamsRoot, lockPath } = fixture();
		writeLock(lockPath, serializedRecord(OWNER_TOKEN));
		const proofStarted = deferred<void>();
		const finishProof = deferred<CleanupOwnerProof>();
		const adapter = ownership(async () => {
			proofStarted.resolve();
			return finishProof.promise;
		});
		const lock = createNativeTraceProjectLock({ teamsRoot, assertWritable: () => {}, ownership: adapter });
		const operation = vi.fn(async () => undefined);
		const attempt = lock.withLock(operation);
		await proofStarted.promise;
		const displacedRoot = join(piPath, "teams-displaced");
		renameSync(teamsRoot, displacedRoot);
		mkdirSync(teamsRoot, { mode: 0o700 });
		chmodSync(teamsRoot, 0o700);
		finishProof.resolve("live");

		await expect(attempt).rejects.toThrow("Native causal trace storage is unavailable");
		expect(operation).not.toHaveBeenCalled();
		expect(readFileSync(join(displacedRoot, ".causal-trace-native.lock"), "utf8")).toBe(serializedRecord(OWNER_TOKEN));
		expect(existsSync(lockPath)).toBe(false);
	});

	it("rolls back a partially created own file and preserves replacement on release", async () => {
		const partialFixture = fixture();
		const partialAdapter = ownership(async () => "live");
		const partialLock = createNativeTraceProjectLock({
			teamsRoot: partialFixture.teamsRoot,
			assertWritable: () => {
				if (existsSync(partialFixture.lockPath)) throw new Error("revoked after exclusive create");
			},
			ownership: partialAdapter,
		});
		await expect(partialLock.withLock(async () => undefined)).rejects.toThrow(
			"Native causal trace storage is unavailable",
		);
		expect(existsSync(partialFixture.lockPath)).toBe(false);

		const replacementFixture = fixture();
		const adapter = ownership(async () => "live");
		const lock = createNativeTraceProjectLock({
			teamsRoot: replacementFixture.teamsRoot,
			assertWritable: () => {},
			ownership: adapter,
		});
		const replacement = serializedRecord(REPLACEMENT_TOKEN);
		await lock.withLock(async () => {
			unlinkSync(replacementFixture.lockPath);
			writeLock(replacementFixture.lockPath, replacement);
		});
		expect(readFileSync(replacementFixture.lockPath, "utf8")).toBe(replacement);
		expect(lstatSync(replacementFixture.lockPath).nlink).toBe(1);
	});
});
