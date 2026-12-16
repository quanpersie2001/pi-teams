import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type {
	CleanupOwnerIdentity,
	CleanupOwnershipOptions,
} from "../../extension-src/pi-teams/pi/cleanup-ownership.js";
import { createCleanupOwnership } from "../../extension-src/pi-teams/pi/cleanup-ownership.js";
import { resolveWindowsPowerShellPath } from "../../extension-src/pi-teams/pi/windows-powershell.js";

const BOOT_ID = "6ba7b810-9dad-11d1-80b4-00c04fd430c8";
const OTHER_BOOT_ID = "6ba7b811-9dad-11d1-80b4-00c04fd430c8";
const SELF_NONCE = "11111111-1111-1111-1111-111111111111";
const OWNER_NONCE = "22222222-2222-2222-2222-222222222222";
const LIVE_BIRTH = "posix-utc:Tue Nov 17 12:00:00 2026";
const WINDOWS_BOOT_TICKS = "639000000000000000";
const WINDOWS_BIRTH = "win32-utc:1794916800000";

function windowsOptions(
	output = JSON.stringify({ machineGuid: BOOT_ID, bootUtcTicks: WINDOWS_BOOT_TICKS }),
	overrides: Partial<CleanupOwnershipOptions> = {},
) {
	return {
		platform: "win32" as const,
		pid: 100,
		scopeCommandRunner: { run: vi.fn(async () => output) },
		probeBirth: vi.fn(async () => ({ state: "live" as const, birthId: WINDOWS_BIRTH })),
		createNonce: vi.fn(() => SELF_NONCE),
		...overrides,
	};
}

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

	it("caches a Windows machine/boot hash and uses a bounded trusted-module read-only probe", async () => {
		const readFile = vi.fn();
		const readlink = vi.fn();
		const processCommandRunner = { run: vi.fn() };
		const options = windowsOptions(undefined, { readFile, readlink, processCommandRunner });
		const adapter = createCleanupOwnership(options);
		const [first, second] = await Promise.all([adapter.getSelfIdentity(), adapter.getSelfIdentity()]);

		expect(second).toBe(first);
		expect(Object.isFrozen(first)).toBe(true);
		expect(first).toEqual({
			pid: 100,
			birthId: WINDOWS_BIRTH,
			nonce: SELF_NONCE,
			hostId: createHash("sha256")
				.update(`pi-teams-cleanup-host-scope-v1\0win32\0machine:${BOOT_ID}\0boot-utc-ticks:${WINDOWS_BOOT_TICKS}`)
				.digest("hex"),
		});
		expect(readFile).not.toHaveBeenCalled();
		expect(readlink).not.toHaveBeenCalled();
		expect(options.scopeCommandRunner.run).toHaveBeenCalledTimes(1);
		expect(options.scopeCommandRunner.run).toHaveBeenCalledWith(
			resolveWindowsPowerShellPath(),
			["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", expect.any(String)],
			{ timeoutMs: 5_000, maxOutputBytes: 256 },
		);
		const script = vi.mocked(options.scopeCommandRunner.run).mock.calls[0]?.[1][4];
		expect(script).toContain("$ErrorActionPreference = 'Stop'");
		expect(script).toContain("$env:PSModulePath = [IO.Path]::Combine($PSHOME, 'Modules')");
		expect(script).toContain(
			"Import-Module -Name ([IO.Path]::Combine($env:PSModulePath, 'CimCmdlets', 'CimCmdlets.psd1'))",
		);
		expect(script).toContain("[Microsoft.Win32.RegistryView]::Registry64");
		expect(script).toContain("$base.OpenSubKey('SOFTWARE\\Microsoft\\Cryptography', $false)");
		expect(script).toContain("GetValue('MachineGuid')");
		expect(script).toContain("CimCmdlets\\Get-CimInstance -ClassName Win32_OperatingSystem -Property LastBootUpTime");
		expect(script).toContain("$os.Count -ne 1");
		expect(script).toContain("LastBootUpTime -isnot [datetime]");
		expect(script).toContain("ToUniversalTime().Ticks.ToString([Globalization.CultureInfo]::InvariantCulture)");
		expect(options.probeBirth).toHaveBeenCalledExactlyOnceWith(100, {
			platform: "win32",
			runner: processCommandRunner,
		});
		expect(options.createNonce).toHaveBeenCalledTimes(1);
	});

	it("shares Windows scope across adapters and canonicalizes GUID casing", async () => {
		const first = await createCleanupOwnership(windowsOptions()).getSelfIdentity();
		const second = await createCleanupOwnership(
			windowsOptions(JSON.stringify({ machineGuid: BOOT_ID.toUpperCase(), bootUtcTicks: WINDOWS_BOOT_TICKS }), {
				pid: 101,
				createNonce: () => OWNER_NONCE,
			}),
		).getSelfIdentity();
		expect(requireHostId(second)).toBe(requireHostId(first));
	});

	it.each([
		{ machineGuid: OTHER_BOOT_ID, bootUtcTicks: WINDOWS_BOOT_TICKS },
		{ machineGuid: BOOT_ID, bootUtcTicks: "639000000000000001" },
	])("does not probe Windows PIDs from a different machine or boot: %j", async (scope) => {
		const options = windowsOptions();
		const local = createCleanupOwnership(options);
		const self = await local.getSelfIdentity();
		const foreign = await createCleanupOwnership(windowsOptions(JSON.stringify(scope))).getSelfIdentity();
		expect(requireHostId(foreign)).not.toBe(requireHostId(self));
		expect(await local.proveOwner(ownerIdentity(requireHostId(foreign)))).toBe("unknown");
		expect(options.probeBirth).toHaveBeenCalledTimes(1);
	});

	it("preserves Windows birth proof outcomes and forwards the process runner", async () => {
		const probeBirth = vi
			.fn()
			.mockResolvedValueOnce({ state: "live", birthId: WINDOWS_BIRTH })
			.mockResolvedValueOnce({ state: "live", birthId: WINDOWS_BIRTH })
			.mockResolvedValueOnce({ state: "dead" })
			.mockResolvedValueOnce({ state: "live", birthId: "win32-utc:1794916800001" })
			.mockResolvedValueOnce({ state: "unknown" })
			.mockResolvedValueOnce({ state: "live", birthId: "" })
			.mockRejectedValueOnce(new Error("CIM failed"));
		const processCommandRunner = { run: vi.fn() };
		const adapter = createCleanupOwnership(windowsOptions(undefined, { probeBirth, processCommandRunner }));
		const identity = ownerIdentity(requireHostId(await adapter.getSelfIdentity()), { birthId: WINDOWS_BIRTH });
		for (const expected of ["live", "dead", "dead", "unknown", "unknown", "unknown"])
			expect(await adapter.proveOwner(identity)).toBe(expected);
		expect(probeBirth).toHaveBeenCalledTimes(7);
		expect(probeBirth).toHaveBeenLastCalledWith(200, { platform: "win32", runner: processCommandRunner });
	});

	it.each([
		"",
		"{",
		"null",
		"true",
		"[]",
		JSON.stringify([{ machineGuid: BOOT_ID, bootUtcTicks: WINDOWS_BOOT_TICKS }]),
		JSON.stringify(Array(2).fill({ machineGuid: BOOT_ID, bootUtcTicks: WINDOWS_BOOT_TICKS })),
		JSON.stringify({ machineGuid: BOOT_ID }),
		JSON.stringify({ bootUtcTicks: WINDOWS_BOOT_TICKS }),
		JSON.stringify({ machineGuid: BOOT_ID, bootUtcTicks: WINDOWS_BOOT_TICKS, extra: true }),
		...[
			null,
			123,
			"",
			"bad",
			`{${BOOT_ID}}`,
			` ${BOOT_ID}`,
			`${BOOT_ID}\n`,
			"00000000-0000-0000-0000-000000000000",
		].map((machineGuid) => JSON.stringify({ machineGuid, bootUtcTicks: WINDOWS_BOOT_TICKS })),
		...[null, 123, "", "0", "-1", "+1", "01", "1.0", "1e3", " 1", "1\n", "3155378976000000000", "9".repeat(20)].map(
			(bootUtcTicks) => JSON.stringify({ machineGuid: BOOT_ID, bootUtcTicks }),
		),
		JSON.stringify({ machineGuid: BOOT_ID, bootUtcTicks: WINDOWS_BOOT_TICKS }).padEnd(257),
		JSON.stringify({ machineGuid: BOOT_ID, bootUtcTicks: WINDOWS_BOOT_TICKS }).padEnd(256, "\u2003"),
	])("fails closed for malformed or oversized Windows scope %j", async (output) => {
		const options = windowsOptions(output);
		const adapter = createCleanupOwnership(options);
		expect(await adapter.getSelfIdentity()).toBeUndefined();
		expect(await adapter.getSelfIdentity()).toBeUndefined();
		expect(await adapter.proveOwner(ownerIdentity("2".repeat(64)))).toBe("unknown");
		expect(options.scopeCommandRunner.run).toHaveBeenCalledTimes(1);
		expect(options.probeBirth).not.toHaveBeenCalled();
		expect(options.createNonce).not.toHaveBeenCalled();
	});

	it.each(["1", "3155378975999999999"])(
		"accepts Windows tick boundary %s without precision loss",
		async (bootUtcTicks) => {
			const output = JSON.stringify({ machineGuid: BOOT_ID, bootUtcTicks }).padEnd(256);
			const self = await createCleanupOwnership(windowsOptions(output)).getSelfIdentity();
			expect(requireHostId(self)).toBe(
				createHash("sha256")
					.update(`pi-teams-cleanup-host-scope-v1\0win32\0machine:${BOOT_ID}\0boot-utc-ticks:${bootUtcTicks}`)
					.digest("hex"),
			);
		},
	);

	it("caches failed Windows scope probes without probing PIDs", async () => {
		const scopeCommandRunner = {
			run: vi.fn(async () => {
				throw new Error("PowerShell unavailable or CIM timed out");
			}),
		};
		const options = windowsOptions(undefined, { scopeCommandRunner });
		const adapter = createCleanupOwnership(options);
		expect(await adapter.proveOwner(ownerIdentity("2".repeat(64)))).toBe("unknown");
		expect(await adapter.getSelfIdentity()).toBeUndefined();
		expect(scopeCommandRunner.run).toHaveBeenCalledTimes(1);
		expect(options.probeBirth).not.toHaveBeenCalled();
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
