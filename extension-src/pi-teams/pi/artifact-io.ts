import { createHash, randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	fsyncSync,
	linkSync,
	lstatSync,
	mkdirSync,
	openSync,
	readSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";

export function sha256(bytes: Buffer): string {
	return createHash("sha256").update(bytes).digest("hex");
}

function safeArtifactSegments(path: string, label = "Artifact"): string[] {
	if (!path || path.startsWith("/") || path.includes("\\")) throw new Error(`Unsafe ${label.toLowerCase()} path`);
	const parts = path.split("/");
	if (parts.some((part) => !part || part === "." || part === ".."))
		throw new Error(`Unsafe ${label.toLowerCase()} path`);
	return parts;
}

export function isMissingArtifact(error: unknown): boolean {
	return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function syncDirectory(path: string): void {
	let fd: number | undefined;
	try {
		fd = openSync(path, constants.O_RDONLY);
		fsyncSync(fd);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (!new Set(["EINVAL", "ENOTSUP", "EOPNOTSUPP", "EBADF", "EISDIR", "EPERM"]).has(code ?? "")) throw error;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

function ensureRealDirectory(path: string, label: string): void {
	let created = false;
	try {
		mkdirSync(path, { mode: 0o700 });
		created = true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}
	const info = lstatSync(path);
	if (!info.isDirectory() || info.isSymbolicLink())
		throw new Error(`${label} path component is not a real directory: ${path}`);
	if (created) syncDirectory(dirname(path));
}

function ensureRelativeDirectory(root: string, relativePath: string, label: string): string {
	let current = root;
	for (const part of safeArtifactSegments(relativePath, label)) {
		current = resolve(current, part);
		ensureRealDirectory(current, label);
	}
	return current;
}

export function assertRealArtifactRoot(root: string, label = "Artifact"): void {
	const info = lstatSync(root);
	if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`${label} root must be a real directory`);
}

function readFdBounded(fd: number, maxBytes: number, label: string): Buffer {
	const before = fstatSync(fd);
	if (!before.isFile()) throw new Error(`${label} is not a regular file`);
	if (before.size > maxBytes) throw new Error(`${label} exceeds the ${maxBytes}-byte limit`);
	const chunks: Buffer[] = [];
	let total = 0;
	for (;;) {
		const remaining = maxBytes + 1 - total;
		const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, remaining));
		const count = readSync(fd, chunk, 0, chunk.length, null);
		if (count === 0) break;
		total += count;
		if (total > maxBytes) throw new Error(`${label} exceeds the ${maxBytes}-byte limit`);
		chunks.push(chunk.subarray(0, count));
	}
	const after = fstatSync(fd);
	if (
		total !== before.size ||
		after.size !== before.size ||
		after.mtimeMs !== before.mtimeMs ||
		after.ctimeMs !== before.ctimeMs
	)
		throw new Error(`${label} changed while it was being read`);
	return Buffer.concat(chunks, total);
}

export function readArtifactNoFollow(root: string, relativePath: string, maxBytes: number, label = "Artifact"): Buffer {
	const parts = safeArtifactSegments(relativePath, label);
	let current = root;
	for (const part of parts.slice(0, -1)) {
		current = resolve(current, part);
		const info = lstatSync(current);
		if (!info.isDirectory() || info.isSymbolicLink())
			throw new Error(`${label} path contains a non-directory or symlink`);
	}
	const file = resolve(current, parts.at(-1) as string);
	const before = lstatSync(file);
	if (!before.isFile() || before.isSymbolicLink()) throw new Error(`${label} is not a regular file`);
	const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
	try {
		const opened = fstatSync(fd);
		if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino)
			throw new Error(`${label} changed during no-follow open`);
		return readFdBounded(fd, maxBytes, label);
	} finally {
		closeSync(fd);
	}
}

export function writeArtifactOnce(
	root: string,
	relativePath: string,
	bytes: Buffer,
	expectedHash: string,
	maxBytes: number,
	label = "Artifact",
): void {
	if (bytes.byteLength > maxBytes) throw new Error(`${label} exceeds the ${maxBytes}-byte limit`);
	const parts = safeArtifactSegments(relativePath, label);
	const directory = ensureRelativeDirectory(root, parts.slice(0, -1).join("/"), label);
	const target = resolve(directory, parts.at(-1) as string);
	const temporary = resolve(directory, `.${parts.at(-1)}.${randomUUID()}.tmp`);
	let fd: number | undefined;
	try {
		fd = openSync(
			temporary,
			constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
			0o600,
		);
		writeFileSync(fd, bytes);
		fsyncSync(fd);
		closeSync(fd);
		fd = undefined;
		try {
			linkSync(temporary, target);
			syncDirectory(directory);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			const existing = readArtifactNoFollow(root, relativePath, maxBytes, label);
			if (existing.length !== bytes.length || sha256(existing) !== expectedHash)
				throw new Error(`Immutable ${label.toLowerCase()} already exists with different content: ${relativePath}`);
		}
	} finally {
		if (fd !== undefined) closeSync(fd);
		rmSync(temporary, { force: true });
	}
}
