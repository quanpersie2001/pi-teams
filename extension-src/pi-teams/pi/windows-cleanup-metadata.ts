import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, type Stats } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureWindowsPeerStorage } from "./windows-peer-acl.js";
import { resolveWindowsPowerShellPath } from "./windows-powershell.js";

const MAX_PATHS = 4096;

/** Resolves the static helper in both source and bundled installations. */
export function resolveWindowsCleanupMetadataScriptPath(moduleUrl = import.meta.url): string {
	for (const relative of [
		"./windows-cleanup-metadata.ps1",
		"../../extension-src/pi-teams/pi/windows-cleanup-metadata.ps1",
	]) {
		const path = fileURLToPath(new URL(relative, moduleUrl));
		if (existsSync(path)) return path;
	}
	throw new Error("Windows cleanup metadata helper is missing from this installation.");
}

function probe(path: string, mode: "Root" | "Batch" | "Probe", request: unknown = []): Record<string, unknown> {
	if (process.platform !== "win32") throw new Error("Windows metadata proof is unavailable.");
	const output = execFileSync(
		resolveWindowsPowerShellPath(),
		[
			"-NoLogo",
			"-NoProfile",
			"-NonInteractive",
			"-ExecutionPolicy",
			"Bypass",
			"-File",
			resolveWindowsCleanupMetadataScriptPath(),
			"-Path",
			path,
			"-Mode",
			mode,
		],
		{
			encoding: "utf8",
			timeout: 15_000,
			maxBuffer: 2 * 1024 * 1024,
			windowsHide: true,
			input: JSON.stringify(request),
		},
	);
	const value: unknown = JSON.parse(output.trim());
	if (typeof value !== "object" || value === null || Array.isArray(value))
		throw new Error("Invalid Windows metadata proof.");
	return value as Record<string, unknown>;
}

function fingerprint(stats: Stats): string {
	return `${stats.dev}:${stats.ino}:${stats.birthtimeMs}:${stats.ctimeMs}:${stats.mtimeMs}:${stats.size}:${stats.mode}`;
}

function directoryIdentity(path: string): string {
	const stats = lstatSync(path);
	if (!stats.isDirectory() || stats.isSymbolicLink()) throw new Error("Unsafe Windows metadata directory.");
	return `${stats.dev}:${stats.ino}:${stats.birthtimeMs}`;
}

/** Only .gc-v1 is provisioned; snapshots live only inside explicit synchronous scopes. */
export function createWindowsCleanupMetadataStorage(root: string): {
	prepare(): Promise<void>;
	captureExisting(): void;
	assertWritable(): void;
	withProof<T>(operation: () => T, paths?: readonly string[]): T;
	recordMetadataCreation(path: string, stats: Stats): void;
	isReparsePoint(path: string, stats: Stats): boolean | undefined;
} {
	const absoluteRoot = resolve(root);
	const gcDirectory = join(absoluteRoot, ".gc-v1");
	let prepared: { root: string; metadata: string } | undefined;
	type Creation = {
		path: string;
		dev: string;
		ino: string;
		birthtimeNs: string;
		mtimeNs: string;
		birthtimeMs: number;
		mtimeMs: number;
		size: number;
		directory: boolean;
		fingerprint: string;
	};
	let scope:
		| { paths: readonly string[]; observed: Map<string, string>; known: Set<string>; created: Map<string, Creation> }
		| undefined;
	const withinRoot = (path: string) => {
		const rel = relative(absoluteRoot, path);
		return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
	};
	const batch = (paths: readonly string[]) => {
		if (!prepared) throw new Error("Windows cleanup metadata storage is not prepared.");
		if (directoryIdentity(absoluteRoot) !== prepared.root || directoryIdentity(gcDirectory) !== prepared.metadata)
			throw new Error("Windows cleanup metadata root identity changed.");
		const beforeRoot = fingerprint(lstatSync(absoluteRoot));
		const beforeMetadata = fingerprint(lstatSync(gcDirectory));
		const created = [...(scope?.created.values() ?? [])];
		for (const entry of created) {
			if (fingerprint(lstatSync(entry.path)) !== entry.fingerprint)
				throw new Error("Fresh Windows metadata entry changed before proof.");
		}
		const evidence = probe(absoluteRoot, "Batch", { paths, created });
		for (const entry of created) {
			const after = lstatSync(entry.path, { bigint: true });
			if (
				String(after.dev) !== entry.dev ||
				String(after.ino) !== entry.ino ||
				String(after.birthtimeNs) !== entry.birthtimeNs ||
				String(after.mtimeNs) !== entry.mtimeNs ||
				after.isSymbolicLink() ||
				after.isDirectory() !== entry.directory ||
				(!entry.directory && Number(after.size) !== entry.size)
			)
				throw new Error("Fresh Windows metadata entry changed during proof.");
		}
		if (evidence.safe !== true || !Array.isArray(evidence.paths) || evidence.paths.length > MAX_PATHS)
			throw new Error("Invalid Windows metadata batch proof.");
		const observed = new Map<string, string>();
		for (const row of evidence.paths) {
			if (typeof row !== "object" || row === null) throw new Error("Invalid Windows path proof.");
			const entry = row as Record<string, unknown>;
			if (
				typeof entry.path !== "string" ||
				!isAbsolute(entry.path) ||
				!withinRoot(entry.path) ||
				entry.reparsePoint !== false ||
				typeof entry.directory !== "boolean" ||
				typeof entry.birthtimeMs !== "number" ||
				typeof entry.mtimeMs !== "number" ||
				typeof entry.size !== "number" ||
				!Number.isFinite(entry.birthtimeMs) ||
				!Number.isFinite(entry.mtimeMs) ||
				!Number.isSafeInteger(entry.size) ||
				entry.size < 0
			)
				throw new Error("Invalid Windows path proof.");
			const path = resolve(entry.path);
			if (observed.has(path)) throw new Error("Duplicate Windows path proof.");
			const stats = lstatSync(path);
			if (
				stats.isSymbolicLink() ||
				stats.isDirectory() !== entry.directory ||
				Math.abs(stats.birthtimeMs - entry.birthtimeMs) > 0.001 ||
				Math.abs(stats.mtimeMs - entry.mtimeMs) > 0.001 ||
				(!entry.directory && stats.size !== entry.size)
			)
				throw new Error("Windows path changed during proof.");
			observed.set(path, fingerprint(stats));
		}
		if (
			!observed.has(absoluteRoot) ||
			!observed.has(gcDirectory) ||
			fingerprint(lstatSync(absoluteRoot)) !== beforeRoot ||
			fingerprint(lstatSync(gcDirectory)) !== beforeMetadata ||
			directoryIdentity(absoluteRoot) !== prepared.root ||
			directoryIdentity(gcDirectory) !== prepared.metadata
		)
			throw new Error("Windows cleanup root changed during proof.");
		if (scope) scope.created.clear();
		return observed;
	};
	const assertWritable = () => {
		// Never reuse a scope's pre-callback ACL proof to authorize a mutation.
		if (scope) scope.observed = new Map();
		const observed = batch(scope?.paths ?? []);
		if (scope) {
			scope.observed = observed;
			for (const path of observed.keys()) scope.known.add(path);
		}
	};
	return {
		captureExisting() {
			prepared = undefined;
			scope = undefined;
			try {
				prepared = { root: directoryIdentity(absoluteRoot), metadata: directoryIdentity(gcDirectory) };
				// No creation receipts: Batch only proves the existing tree, never repairs it.
				batch([]);
			} catch (error) {
				prepared = undefined;
				throw error;
			}
		},
		async prepare() {
			prepared = undefined;
			const rootIdentity = directoryIdentity(absoluteRoot);
			if (probe(absoluteRoot, "Root").safe !== true || directoryIdentity(absoluteRoot) !== rootIdentity)
				throw new Error("Windows cleanup root proof failed.");
			if (!(await ensureWindowsPeerStorage(gcDirectory, undefined, { strictDescendantOwners: true })))
				throw new Error("Cannot prepare private Windows cleanup metadata storage.");
			if (directoryIdentity(absoluteRoot) !== rootIdentity) throw new Error("Windows cleanup root identity changed.");
			prepared = { root: rootIdentity, metadata: directoryIdentity(gcDirectory) };
			try {
				assertWritable();
			} catch (error) {
				prepared = undefined;
				throw error;
			}
		},
		assertWritable,
		recordMetadataCreation(path, stats) {
			const absolute = resolve(path);
			const rel = relative(gcDirectory, absolute);
			if (
				!scope ||
				!prepared ||
				!rel ||
				rel === ".." ||
				rel.startsWith(`..${sep}`) ||
				isAbsolute(rel) ||
				scope.known.has(absolute) ||
				scope.created.size >= MAX_PATHS ||
				stats.isSymbolicLink() ||
				(!stats.isFile() && !stats.isDirectory()) ||
				fingerprint(lstatSync(absolute)) !== fingerprint(stats)
			)
				throw new Error("Invalid freshly-created Windows metadata entry.");
			const current = lstatSync(absolute, { bigint: true });
			if (directoryIdentity(absoluteRoot) !== prepared.root || directoryIdentity(gcDirectory) !== prepared.metadata)
				throw new Error("Windows cleanup metadata root identity changed.");
			scope.known.add(absolute);
			scope.created.set(absolute, {
				path: absolute,
				dev: String(current.dev),
				ino: String(current.ino),
				birthtimeNs: String(current.birthtimeNs),
				mtimeNs: String(current.mtimeNs),
				birthtimeMs: stats.birthtimeMs,
				mtimeMs: stats.mtimeMs,
				size: stats.isFile() ? stats.size : 0,
				directory: stats.isDirectory(),
				fingerprint: fingerprint(stats),
			});
		},
		withProof<T>(operation: () => T, paths: readonly string[] = []): T {
			if (
				paths.length > MAX_PATHS ||
				paths.some((path) => !isAbsolute(path) || !withinRoot(path)) ||
				Buffer.byteLength(JSON.stringify(paths)) > 32 * 1024
			)
				throw new Error("Invalid Windows proof paths.");
			const previous = scope;
			// Nested scopes also re-prove; an inner mutation must not resurrect the outer snapshot.
			if (previous) {
				if (previous.created.size) assertWritable();
				previous.observed = new Map();
			}
			scope = undefined;
			try {
				const observed = batch(paths);
				scope = { paths: [...paths], observed, known: new Set(observed.keys()), created: new Map() };
				const result = operation();
				if (
					result !== null &&
					(typeof result === "object" || typeof result === "function") &&
					typeof Reflect.get(result, "then") === "function"
				)
					throw new TypeError("Windows proof scopes must be synchronous.");
				if (scope.created.size) assertWritable();
				return result;
			} finally {
				scope = previous;
			}
		},
		isReparsePoint(path, stats) {
			try {
				const absolute = resolve(path);
				const observed = scope?.observed.get(absolute);
				if (observed !== undefined && observed === fingerprint(stats) && observed === fingerprint(lstatSync(absolute)))
					return false;
				const value = probe(absolute, "Probe").reparsePoint;
				return typeof value === "boolean" ? value : undefined;
			} catch {
				return undefined;
			}
		},
	};
}
