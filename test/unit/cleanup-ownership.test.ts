import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type {
	CleanupOwnerIdentity,
	CleanupOwnershipOptions,
} from "../../extension-src/pi-teams/pi/cleanup-ownership.js";
import { createCleanupOwnership } from "../../extension-src/pi-teams/pi/cleanup-ownership.js";

const BOOT_ID = "6ba7b810-9dad-11d1-80b4-00c04fd430c8";
const OTHER_BOOT_ID = "6ba7b811-9dad-11d1-80b4-00c04fd430c8";
const SELF_NONCE = "11111111-1111-1111-1111-111111111111";
const OWNER_NONCE = "22222222-2222-2222-2222-222222222222";
const LIVE_BIRTH = "posix-utc:Tue Nov 17 12:00:00 2026";

function linuxOptions(overrides: Partial<CleanupOwnershipOptions> = {}) {
	return {
		platform: "linux" as const,
		pid: 100,
		readFile: vi.fn((_path: string, _maxBytes: number) => `${BOOT_ID}\n`),
		readlink: vi.fn((_path: string, _maxBytes: number) => "pid:[4026531836]"),
		probeBirth: vi.fn(async () => ({ state: "live" as const, birthId: LIVE_BIRTH })),
		createNonce: vi.fn(() => SELF_NONCE),
		...overrides,
	};
}

function ownerIdentity(hostId: string, overrides: Partial<CleanupOwnerIdentity> = {}): CleanupOwnerIdentity {
	return { pid: 200, birthId: LIVE_BIRTH, nonce: OWNER_NONCE, hostId, ...overrides };
}

function requireHostId(identity: { hostId: string } | undefined): string {
	if (!identity) throw new Error("Expected a scoped cleanup identity");
	return identity.hostId;
}

describe("project cleanup ownership adapter", () => {
	it("caches a hashed self identity scoped by Linux boot and PID namespace", async () => {
		const options = linuxOptions();
		const adapter = createCleanupOwnership(options);
		const first = await adapter.getSelfIdentity();
		const second = await adapter.getSelfIdentity();

		expect(first).toEqual(second);
		expect(first).toMatchObject({ pid: 100, birthId: LIVE_BIRTH, nonce: SELF_NONCE });
		expect(first?.hostId).toMatch(/^[0-9a-f]{64}$/);
		expect(first?.hostId).toBe(
			createHash("sha256")
				.update("pi-teams-cleanup-host-scope-v1\0linux\0boot:")
				.update(BOOT_ID)
				.update("\0pidns:4026531836")
				.digest("hex"),
		);
		expect(first?.hostId).not.toContain(BOOT_ID);
		expect(options.readFile).toHaveBeenCalledTimes(1);
		expect(options.readFile).toHaveBeenCalledWith("/proc/sys/kernel/random/boot_id", 128);
		expect(options.readlink).toHaveBeenCalledTimes(1);
		expect(options.readlink).toHaveBeenCalledWith("/proc/self/ns/pid", 128);
		expect(options.probeBirth).toHaveBeenCalledTimes(1);
		expect(options.probeBirth).toHaveBeenCalledWith(100, { platform: "linux" });
		expect(options.createNonce).toHaveBeenCalledTimes(1);
	});

	it("refuses malformed identities before returning a cached self or probing an owner", async () => {
		const options = linuxOptions();
		const adapter = createCleanupOwnership(options);
		const self = await adapter.getSelfIdentity();
		expect(Object.isFrozen(self)).toBe(true);
		const hostId = requireHostId(self);
		for (const invalid of [{ nonce: "bad" }, { nonce: "f".repeat(129) }, { birthId: "b".repeat(513) }])
			expect(await adapter.proveOwner(ownerIdentity(hostId, invalid))).toBe("unknown");
		expect(options.probeBirth).toHaveBeenCalledTimes(1);
		expect(await createCleanupOwnership(linuxOptions({ createNonce: () => "bad" })).getSelfIdentity()).toBeUndefined();
		expect(
			await createCleanupOwnership(
				linuxOptions({ probeBirth: async () => ({ state: "live", birthId: "b".repeat(513) }) }),
			).getSelfIdentity(),
		).toBeUndefined();
	});

	it("probes an owner only after a matching scope and does not probe foreign-scope PIDs", async () => {
		const options = linuxOptions();
		const adapter = createCleanupOwnership(options);
		const self = await adapter.getSelfIdentity();
		expect(self).toBeDefined();

		expect(await adapter.proveOwner(ownerIdentity(requireHostId(self)))).toBe("live");
		expect(await adapter.proveOwner(ownerIdentity("0".repeat(64)))).toBe("unknown");
		expect(options.probeBirth).toHaveBeenCalledTimes(2);
		expect(options.probeBirth).toHaveBeenLastCalledWith(200, { platform: "linux" });
	});

	it("returns unknown for legacy identities without hostId without probing their PID", async () => {
		const options = linuxOptions();
		const adapter = createCleanupOwnership(options);

		expect(await adapter.proveOwner({ pid: 200, birthId: LIVE_BIRTH, nonce: "legacy-nonce" })).toBe("unknown");
		expect(options.readFile).not.toHaveBeenCalled();
		expect(options.probeBirth).not.toHaveBeenCalled();
	});

	it("returns unknown when scope inputs are missing or fail", async () => {
		const missingBootOptions = linuxOptions({ readFile: vi.fn(() => undefined) });
		const missingBoot = createCleanupOwnership(missingBootOptions);
		expect(await missingBoot.getSelfIdentity()).toBeUndefined();
		expect(await missingBoot.proveOwner(ownerIdentity("1".repeat(64)))).toBe("unknown");
		expect(missingBootOptions.probeBirth).not.toHaveBeenCalled();

		const failedNamespaceOptions = linuxOptions({
			readlink: vi.fn(() => {
				throw new Error("scope read failed");
			}),
		});
		const failedNamespace = createCleanupOwnership(failedNamespaceOptions);
		expect(await failedNamespace.getSelfIdentity()).toBeUndefined();
		expect(await failedNamespace.proveOwner(ownerIdentity("1".repeat(64)))).toBe("unknown");
		expect(failedNamespaceOptions.probeBirth).not.toHaveBeenCalled();
	});

	it("distinguishes dead, matching-live, PID-reused, and unknown process probes", async () => {
		const probeBirth = vi
			.fn()
			.mockResolvedValueOnce({ state: "live" as const, birthId: LIVE_BIRTH })
			.mockResolvedValueOnce({ state: "dead" as const })
			.mockResolvedValueOnce({ state: "live" as const, birthId: LIVE_BIRTH })
			.mockResolvedValueOnce({ state: "live" as const, birthId: "posix-utc:reused-pid" })
			.mockResolvedValueOnce({ state: "unknown" as const })
			.mockRejectedValueOnce(new Error("probe failed"));
		const adapter = createCleanupOwnership(linuxOptions({ probeBirth }));
		const self = await adapter.getSelfIdentity();
		expect(self).toBeDefined();
		const identity = ownerIdentity(requireHostId(self));

		expect(await adapter.proveOwner(identity)).toBe("dead");
		expect(await adapter.proveOwner(identity)).toBe("live");
		expect(await adapter.proveOwner(identity)).toBe("dead");
		expect(await adapter.proveOwner(identity)).toBe("unknown");
		expect(await adapter.proveOwner(identity)).toBe("unknown");
	});

	it("does not guess scope or probe PIDs on unsupported Windows by default", async () => {
		const readFile = vi.fn();
		const readlink = vi.fn();
		const scopeCommandRunner = { run: vi.fn(async () => BOOT_ID) };
		const probeBirth = vi.fn(async () => ({ state: "live" as const, birthId: LIVE_BIRTH }));
		const adapter = createCleanupOwnership({
			platform: "win32",
			pid: 100,
			readFile,
			readlink,
			scopeCommandRunner,
			probeBirth,
		});

		expect(await adapter.getSelfIdentity()).toBeUndefined();
		expect(await adapter.proveOwner(ownerIdentity("2".repeat(64)))).toBe("unknown");
		expect(readFile).not.toHaveBeenCalled();
		expect(readlink).not.toHaveBeenCalled();
		expect(scopeCommandRunner.run).not.toHaveBeenCalled();
		expect(probeBirth).not.toHaveBeenCalled();
	});

	it("uses a bounded sysctl command for the macOS boot-session scope", async () => {
		const scopeCommandRunner = {
			run: vi.fn(async () => `${OTHER_BOOT_ID}\n`),
		};
		const probeBirth = vi.fn(async () => ({ state: "live" as const, birthId: LIVE_BIRTH }));
		const adapter = createCleanupOwnership({
			platform: "darwin",
			pid: 100,
			scopeCommandRunner,
			probeBirth,
			createNonce: () => SELF_NONCE,
		});

		const self = await adapter.getSelfIdentity();
		expect(self).toMatchObject({ pid: 100, birthId: LIVE_BIRTH, nonce: SELF_NONCE });
		expect(self?.hostId).toMatch(/^[0-9a-f]{64}$/);
		expect(scopeCommandRunner.run).toHaveBeenCalledTimes(1);
		expect(scopeCommandRunner.run).toHaveBeenCalledWith("sysctl", ["-n", "kern.bootsessionuuid"], {
			timeoutMs: 1_000,
			maxOutputBytes: 256,
		});
	});

	it("keeps failed macOS scope commands unknown", async () => {
		const scopeCommandRunner = {
			run: vi.fn(async () => {
				throw new Error("sysctl timed out");
			}),
		};
		const probeBirth = vi.fn(async () => ({ state: "live" as const, birthId: LIVE_BIRTH }));
		const adapter = createCleanupOwnership({ platform: "darwin", scopeCommandRunner, probeBirth });

		expect(await adapter.getSelfIdentity()).toBeUndefined();
		expect(probeBirth).not.toHaveBeenCalled();
	});

	it("treats a different PID namespace as foreign", async () => {
		const localOptions = linuxOptions();
		const local = createCleanupOwnership(localOptions);
		const localSelf = await local.getSelfIdentity();
		expect(localSelf).toBeDefined();

		const otherOptions = linuxOptions({
			readlink: vi.fn(() => "pid:[4026531837]"),
		});
		const otherSelf = await createCleanupOwnership(otherOptions).getSelfIdentity();
		expect(otherSelf).toBeDefined();
		expect(otherSelf?.hostId).not.toBe(localSelf?.hostId);
		expect(await local.proveOwner(ownerIdentity(requireHostId(otherSelf)))).toBe("unknown");
		expect(localOptions.probeBirth).toHaveBeenCalledTimes(1);
	});
});
