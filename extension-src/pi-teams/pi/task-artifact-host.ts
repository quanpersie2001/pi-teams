import { createHash } from "node:crypto";
import { isAbsolute, relative, resolve, sep } from "node:path";
import {
	parseTaskArtifactManifestV1,
	type TaskArtifactHandoffPort,
	type TaskArtifactHandoffRequest,
	type TaskArtifactManifestV1,
} from "../domain/artifact-manifest.js";
import {
	assertRealArtifactRoot,
	isMissingArtifact,
	readArtifactNoFollow,
	sha256,
	writeArtifactOnce,
} from "./artifact-io.js";

const DEFAULT_MAX_ARTIFACT_BYTES = 16 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 64 * 1024;
const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export interface TaskArtifactHostOptions {
	/** Canonical `.pi/teams` directory; it must already exist and be a real directory. */
	root: string;
	teamId: string;
	assertWritable?: () => void;
	now?: () => number;
	maxArtifactBytes?: number;
}

function decodeUtf8(bytes: Buffer): string {
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch (error) {
		throw new Error("Task result artifact is not valid UTF-8", { cause: error });
	}
}

function sameVerification(
	a: TaskArtifactManifestV1["verification"],
	b: TaskArtifactManifestV1["verification"],
): boolean {
	return JSON.stringify(a ?? []) === JSON.stringify(b ?? []);
}

/** Create a task-scoped filesystem adapter. Only managed session result.md files are accepted as sources. */
export function createTaskArtifactHost(options: TaskArtifactHostOptions): TaskArtifactHandoffPort {
	const root = resolve(options.root);
	const teamId = options.teamId;
	const now = options.now ?? (() => Date.now());
	const maxArtifactBytes = options.maxArtifactBytes ?? DEFAULT_MAX_ARTIFACT_BYTES;
	if (!SAFE_SEGMENT.test(teamId)) throw new TypeError("Invalid task artifact team ID");
	if (!Number.isSafeInteger(maxArtifactBytes) || maxArtifactBytes < 0)
		throw new TypeError("Task artifact byte limit must be a non-negative safe integer");
	assertRealArtifactRoot(root, "Task artifact");

	function artifactDirectory(taskId: string, runId: string): string {
		if (!SAFE_SEGMENT.test(taskId)) throw new TypeError("Invalid task artifact task ID");
		if (typeof runId !== "string" || runId.length === 0 || runId.length > 4096)
			throw new TypeError("Invalid task artifact run ID");
		const runKey = createHash("sha256").update(runId).digest("hex");
		return `t/${teamId}/tasks/${taskId}/artifacts/${runKey}`;
	}

	function sourceRelativePath(sourcePath: string, runId: string): string {
		if (!isAbsolute(sourcePath)) throw new Error("Task result source must be an absolute managed sessions path");
		const absoluteSource = resolve(sourcePath);
		const relativeSource = relative(root, absoluteSource);
		if (
			!relativeSource ||
			relativeSource === ".." ||
			relativeSource.startsWith(`..${sep}`) ||
			isAbsolute(relativeSource)
		)
			throw new Error("Task result source is outside the managed teams root");
		const parts = relativeSource.split(sep);
		const runKey = createHash("sha256").update(runId).digest("hex");
		if (
			parts.length !== 5 ||
			parts[0] !== "sessions" ||
			parts.at(-3) !== "runs" ||
			parts.at(-2) !== runKey ||
			parts.at(-1) !== "result.md" ||
			parts.some((part) => !part || part === "." || part === "..")
		)
			throw new Error("Task result source is not the managed result.md for this run");
		return parts.join("/");
	}

	function readManifest(taskId: string, runId: string): TaskArtifactManifestV1 | undefined {
		const directory = artifactDirectory(taskId, runId);
		const manifestPath = `${directory}/manifest.json`;
		let bytes: Buffer;
		try {
			bytes = readArtifactNoFollow(root, manifestPath, MAX_MANIFEST_BYTES, "Task artifact");
		} catch (error) {
			if (isMissingArtifact(error)) return undefined;
			throw error;
		}
		let raw: unknown;
		try {
			raw = JSON.parse(decodeUtf8(bytes));
		} catch (error) {
			throw new Error(`Task artifact manifest is malformed: ${manifestPath}`, { cause: error });
		}
		const manifest = parseTaskArtifactManifestV1(raw);
		if (
			!manifest ||
			manifest.teamId !== teamId ||
			manifest.taskId !== taskId ||
			manifest.runId !== runId ||
			manifest.artifacts.length !== 1 ||
			manifest.artifacts[0]?.kind !== "result" ||
			manifest.artifacts[0]?.path !== `${directory}/result.md`
		)
			throw new Error(`Task artifact manifest identity or result path is invalid: ${manifestPath}`);
		return manifest;
	}

	function validateExisting(
		manifest: TaskArtifactManifestV1,
		request: TaskArtifactHandoffRequest,
		artifact: { path: string; sha256: string; bytes: number },
	): void {
		if (
			manifest.requirementRevision !== request.requirementRevision ||
			manifest.artifacts[0]?.path !== artifact.path ||
			manifest.artifacts[0]?.sha256 !== artifact.sha256 ||
			manifest.artifacts[0]?.bytes !== artifact.bytes ||
			!sameVerification(manifest.verification, request.verification)
		)
			throw new Error("Immutable task artifact manifest conflicts with this run's content or requirement snapshot");
		const stored = readArtifactNoFollow(root, artifact.path, maxArtifactBytes, "Task artifact");
		if (stored.length !== artifact.bytes || sha256(stored) !== artifact.sha256)
			throw new Error("Promoted task result failed its manifest digest check");
	}

	return {
		async promote(input: TaskArtifactHandoffRequest): Promise<TaskArtifactManifestV1> {
			options.assertWritable?.();
			if (!Number.isSafeInteger(input.requirementRevision) || input.requirementRevision < 1)
				throw new TypeError("Invalid task requirement revision for artifact handoff");
			const sourcePath = sourceRelativePath(input.sourcePath, input.runId);
			const source = readArtifactNoFollow(root, sourcePath, maxArtifactBytes, "Task artifact");
			const sourceHash = sha256(source);
			const directory = artifactDirectory(input.taskId, input.runId);
			const artifact = {
				kind: "result" as const,
				path: `${directory}/result.md`,
				sha256: sourceHash,
				bytes: source.byteLength,
			};
			const existing = readManifest(input.taskId, input.runId);
			if (existing) {
				validateExisting(existing, input, artifact);
				return existing;
			}
			writeArtifactOnce(root, artifact.path, source, sourceHash, maxArtifactBytes, "Task artifact");
			const createdAt = now();
			if (!Number.isSafeInteger(createdAt) || createdAt < 0)
				throw new Error("Invalid task artifact manifest timestamp");
			const manifest = parseTaskArtifactManifestV1({
				version: 1,
				teamId,
				taskId: input.taskId,
				runId: input.runId,
				requirementRevision: input.requirementRevision,
				createdAt,
				artifacts: [artifact],
				...(input.verification !== undefined ? { verification: input.verification } : {}),
			});
			if (!manifest) throw new Error("Could not construct a valid task artifact manifest");
			const serialized = Buffer.from(`${JSON.stringify(manifest, undefined, "\t")}\n`, "utf8");
			if (serialized.byteLength > MAX_MANIFEST_BYTES)
				throw new Error(`Task artifact manifest exceeds the ${MAX_MANIFEST_BYTES}-byte limit`);
			try {
				writeArtifactOnce(
					root,
					`${directory}/manifest.json`,
					serialized,
					sha256(serialized),
					MAX_MANIFEST_BYTES,
					"Task artifact",
				);
			} catch (error) {
				const concurrent = readManifest(input.taskId, input.runId);
				if (!concurrent) throw error;
				validateExisting(concurrent, input, artifact);
				return concurrent;
			}
			const published = readManifest(input.taskId, input.runId);
			if (!published) throw new Error("Task artifact manifest was not published");
			validateExisting(published, input, artifact);
			return published;
		},
		async read(taskId: string, runId: string) {
			const manifest = readManifest(taskId, runId);
			if (!manifest) return undefined;
			const artifact = manifest.artifacts[0];
			if (!artifact) throw new Error("Task artifact manifest has no result artifact");
			const bytes = readArtifactNoFollow(root, artifact.path, maxArtifactBytes, "Task artifact");
			if (bytes.length !== artifact.bytes || sha256(bytes) !== artifact.sha256)
				throw new Error("Promoted task result failed its manifest digest check");
			return { manifest, result: decodeUtf8(bytes) };
		},
	};
}
