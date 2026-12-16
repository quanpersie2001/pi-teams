import { win32 } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveWindowsPowerShellPath } from "../../extension-src/pi-teams/pi/windows-powershell.js";

afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

describe("Windows system PowerShell executable", () => {
	it("uses the absolute system fallback only when SystemRoot is absent", () => {
		vi.stubEnv("SystemRoot", undefined);
		expect(resolveWindowsPowerShellPath()).toBe("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
	});

	it.each([
		["D:\\Windows", "D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"],
		["D:/Windows/", "D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"],
		["C:\\Windows Folder", "C:\\Windows Folder\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"],
		[
			"C:\\系统\\Windows\u00a0Folder",
			"C:\\系统\\Windows\u00a0Folder\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
		],
	])("preserves legitimate absolute SystemRoot %s", (systemRoot, expected) => {
		vi.stubEnv("SystemRoot", systemRoot);
		expect(resolveWindowsPowerShellPath()).toBe(expected);
		expect(resolveWindowsPowerShellPath(systemRoot)).toBe(expected);
		expect(win32.isAbsolute(expected)).toBe(true);
	});

	it.each([
		"",
		"Windows",
		".\\Windows",
		"..\\Windows",
		"C:Windows",
		"C:",
		"\\Windows",
		"/Windows",
		" C:\\Windows",
		"\\\\server\\share\\Windows",
		"\\\\?\\C:\\Windows",
		'"C:\\Windows"',
		"C:\\Win*dows",
		"C:\\Windows:other",
		"C:\\Windows\n",
	])("rejects invalid or non-local/drive-absolute SystemRoot %j without fallback", (systemRoot) => {
		vi.stubEnv("SystemRoot", systemRoot);
		expect(() => resolveWindowsPowerShellPath()).toThrow(/absolute Windows drive path/);
		expect(() => resolveWindowsPowerShellPath(systemRoot)).toThrow(/absolute Windows drive path/);
	});

	it("rejects an embedded NUL in an explicitly supplied SystemRoot", () => {
		expect(() => resolveWindowsPowerShellPath("C:\\Windows\0")).toThrow(/absolute Windows drive path/);
	});

	it("never resolves a workspace powershell.exe through cwd or PATH", () => {
		vi.stubEnv("SystemRoot", "C:\\Windows");
		vi.stubEnv("PATH", "C:\\workspace;C:\\workspace\\bin");
		const cwd = vi.spyOn(process, "cwd").mockReturnValue("C:\\workspace");
		const executable = resolveWindowsPowerShellPath();
		expect(cwd).not.toHaveBeenCalled();
		expect(executable).toBe("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
		cwd.mockReturnValue("D:\\other-workspace");
		vi.stubEnv("PATH", "D:\\other-workspace");
		expect(resolveWindowsPowerShellPath()).toBe(executable);
	});
});
