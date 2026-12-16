import { execFile } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LauncherCommandRunner } from "../../extension-src/pi-teams/domain/process-launcher.js";
import { probeProcessBirth } from "../../extension-src/pi-teams/pi/process-launchers.js";
import { resolveWindowsPowerShellPath } from "../../extension-src/pi-teams/pi/windows-powershell.js";

vi.mock("node:child_process", async (importOriginal) => ({
	...(await importOriginal<typeof import("node:child_process")>()),
	execFile: vi.fn(),
}));
afterEach(() => vi.resetAllMocks());

function runner(stdout: string): LauncherCommandRunner {
	return { run: vi.fn(async () => ({ stdout, stderr: "" })) };
}

describe("read-only host process birth proof", () => {
	it("allows bounded cold Windows CIM startup without increasing POSIX probe timeouts", async () => {
		vi.mocked(execFile).mockImplementation(((_command, _args, _options, callback) => {
			callback(null, JSON.stringify({ CreationDate: "2026-11-17T12:00:00Z", CommandLine: "" }), "");
		}) as typeof execFile);
		expect(await probeProcessBirth(123, { platform: "win32", isAlive: () => true })).toMatchObject({ state: "live" });
		expect(execFile).toHaveBeenLastCalledWith(
			resolveWindowsPowerShellPath(),
			expect.any(Array),
			expect.objectContaining({ timeout: 5_000 }),
			expect.any(Function),
		);
		await probeProcessBirth(123, { platform: "linux", isAlive: () => true });
		expect(execFile).toHaveBeenLastCalledWith(
			"ps",
			expect.any(Array),
			expect.objectContaining({ timeout: 1_000 }),
			expect.any(Function),
		);
	});
	it("requires a valid PID and never probes an absent or unproved process", async () => {
		const commands = runner("");
		await expect(probeProcessBirth(0, { runner: commands })).rejects.toThrow(/Invalid process identity PID/);
		expect(await probeProcessBirth(123, { runner: commands, isAlive: () => false })).toEqual({ state: "dead" });
		expect(await probeProcessBirth(123, { runner: commands, isAlive: () => undefined })).toEqual({ state: "unknown" });
		expect(commands.run).not.toHaveBeenCalled();
	});

	it("uses stable UTC/C-locale POSIX start identity without changing launcher control semantics", async () => {
		const commands = runner("\n Tue Nov 17 12:00:00 2026\n");
		expect(await probeProcessBirth(123, { runner: commands, platform: "darwin", isAlive: () => true })).toEqual({
			state: "live",
			birthId: "posix-utc:Tue Nov 17 12:00:00 2026",
		});
		expect(commands.run).toHaveBeenCalledWith("ps", ["-p", "123", "-o", "lstart="], {
			env: expect.objectContaining({ LC_ALL: "C", TZ: "UTC" }),
		});
	});

	it("keeps a failed or empty process-start probe unknown", async () => {
		const commands = runner("");
		expect(await probeProcessBirth(123, { runner: commands, platform: "linux", isAlive: () => true })).toEqual({
			state: "unknown",
		});
		commands.run = async () => {
			throw new Error("probe unavailable");
		};
		expect(await probeProcessBirth(123, { runner: commands, platform: "linux", isAlive: () => true })).toEqual({
			state: "unknown",
		});
	});

	it("normalizes Windows CIM dates rather than comparing local timezone formatting", async () => {
		const timestamp = Date.parse("2026-11-17T12:00:00Z");
		for (const creationDate of ["2026-11-17T12:00:00Z", "2026-11-17T19:00:00+07:00", `/Date(${timestamp})/`]) {
			const commands = runner(JSON.stringify([{ CreationDate: creationDate, CommandLine: "not exported" }]));
			expect(await probeProcessBirth(123, { runner: commands, platform: "win32", isAlive: () => true })).toEqual({
				state: "live",
				birthId: `win32-utc:${timestamp}`,
			});
		}
	});

	it("does not treat ambiguous Windows dates or unavailable CIM as a verified identity", async () => {
		for (const stdout of ["null", "{", JSON.stringify({ CreationDate: "11/17/2026 12:00:00" })]) {
			expect(await probeProcessBirth(123, { runner: runner(stdout), platform: "win32", isAlive: () => true })).toEqual({
				state: "unknown",
			});
		}
	});
});
