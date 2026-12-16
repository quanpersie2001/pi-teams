import { win32 } from "node:path";

/** Resolve the system executable without cwd/PATH lookup; SystemRoot is trusted process configuration. */
export function resolveWindowsPowerShellPath(systemRoot = process.env.SystemRoot ?? "C:\\Windows"): string {
	// A rooted path without a drive (or a drive-relative path) still depends on process state on Windows.
	if (
		!win32.isAbsolute(systemRoot) ||
		!/^[a-z]:[\\/]/i.test(systemRoot) ||
		/[<>:"|?*]/.test(systemRoot.slice(2)) ||
		[...systemRoot].some((character) => character.charCodeAt(0) < 32)
	)
		throw new TypeError("SystemRoot must be an absolute Windows drive path.");
	return win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}
