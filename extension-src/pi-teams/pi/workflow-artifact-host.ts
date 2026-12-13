import { createHash } from "node:crypto";
import { isAbsolute, relative, resolve, sep } from "node:path";
import {
	parseWorkflowArtifactManifestV1,
	parseWorkflowArtifactRunIdentity,
	type WorkflowArtifactHandoffPort,
	type WorkflowArtifactHandoffRequest,
	type WorkflowArtifactHandoffResult,
	type WorkflowArtifactManifestV1,
	type WorkflowArtifactTerminalStatus,
} from "../domain/workflow-artifact.js";
import {
	assertRealArtifactRoot,
	isMissingArtifact,
	readArtifactNoFollow,
	sha256,
	writeArtifactOnce,
} from "./artifact-io.js";

const DEFAULT_MAX_ARTIFACT_BYTES = 16 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 64 * 1024;
const TERMINAL_STATUSES: readonly WorkflowArtifactTerminalStatus[] = ["completed", "stopped", "aborted", "error"];

export interface WorkflowArtifactHostOptions {
	/** Existing project-owned `.pi/teams` root. */
	root: string;
	assertWritable?: () => void;
	now?: () => number;
	maxArtifactBytes?: number;
}

export interface WorkflowArtifactHost extends WorkflowArtifactHandoffPort {
	readSync(runId: string): WorkflowArtifactHandoffResult | undefined;
}

function decodeUtf8(bytes: Buffer): string {
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch (error) {
		throw new Error("Workflow result artifact is not valid UTF-8", { cause: error });
	}
}

function validateRunId(runId: string): void {
	if (typeof runId !== "string" || runId.length === 0 || runId.length > 4096)
		throw new TypeError("Invalid workflow artifact run ID");
}

function timestamp(value: number): boolean {
	return Number.isSafeInteger(value) && value >= 0;
}

function workflowDirectory(runId: string): string {
	validateRunId(runId);
	const runKey = createHash("sha256").update(runId).digest("hex");
	return `artifacts/workflows/v1/${runKey}`;
}

/** The only accepted source is the exact managed result file for this run. */
function sourceRelativePath(root: string, sourcePath: string, runId: string): string {
	if (!isAbsolute(sourcePath)) throw new Error("Workflow result source must be an absolute managed sessions path");
	const absoluteSource = resolve(sourcePath);
	const relativeSource = relative(root, absoluteSource);
	if (!relativeSource || relativeSource === ".." || relativeSource.startsWith(`..${sep}`) || isAbsolute(relativeSource))
		throw new Error("Workflow result source is outside the managed teams root");
	const parts = relativeSource.split(sep);
	const runKey = createHash("sha256").update(runId).digest("hex");
	if (
		parts.length !== 5 ||
		parts[0] !== "sessions" ||
		parts[2] !== "runs" ||
		parts[3] !== runKey ||
		parts[4] !== "result.md" ||
		parts.some((part) => !part || part === "." || part === "..")
	)
		throw new Error("Workflow result source is not the managed result.md for this run");
	return parts.join("/");
}

function validateRequest(input: WorkflowArtifactHandoffRequest): void {
	validateRunId(input.runId);
	if (typeof input.sessionId !== "string" || input.sessionId.length === 0 || input.sessionId.length > 4096)
		throw new TypeError("Invalid workflow artifact session ID");
	if (typeof input.teamId !== "string" || input.teamId.length === 0 || input.teamId.length > 256)
		throw new TypeError("Invalid workflow artifact team ID");
	if (!TERMINAL_STATUSES.includes(input.status)) throw new TypeError("Workflow artifact status must be terminal");
	if (!timestamp(input.startedAt) || !timestamp(input.completedAt) || input.completedAt < input.startedAt)
		throw new TypeError("Invalid workflow artifact run timestamps");
	if (!parseWorkflowArtifactRunIdentity(input.run))
		throw new TypeError("Invalid workflow artifact run identity metadata");
	if (typeof input.sourcePath !== "string") throw new TypeError("Invalid workflow artifact source path");
}

/** Create a write-once filesystem adapter for project-owned workflow output. */
export function createWorkflowArtifactHost(options: WorkflowArtifactHostOptions): WorkflowArtifactHost {
	const root = resolve(options.root);
	const now = options.now ?? (() => Date.now());
	const maxArtifactBytes = options.maxArtifactBytes ?? DEFAULT_MAX_ARTIFACT_BYTES;
	if (!Number.isSafeInteger(maxArtifactBytes) || maxArtifactBytes < 0)
		throw new TypeError("Workflow artifact byte limit must be a non-negative safe integer");
	assertRealArtifactRoot(root, "Workflow artifact");

	function readManifest(runId: string): WorkflowArtifactManifestV1 | undefined {
		const directory = workflowDirectory(runId);
		const manifestPath = `${directory}/manifest.json`;
		let bytes: Buffer;
		try {
			bytes = readArtifactNoFollow(root, manifestPath, MAX_MANIFEST_BYTES, "Workflow artifact manifest");
		} catch (error) {
			if (isMissingArtifact(error)) return undefined;
			throw error;
		}
		let raw: unknown;
		try {
			raw = JSON.parse(decodeUtf8(bytes));
		} catch (error) {
			throw new Error(`Workflow artifact manifest is malformed: ${manifestPath}`, { cause: error });
		}
		const manifest = parseWorkflowArtifactManifestV1(raw);
		if (!manifest || manifest.runId !== runId || manifest.artifact.path !== `${directory}/result.md`)
			throw new Error(`Workflow artifact manifest identity or result path is invalid: ${manifestPath}`);
		return manifest;
	}

	function validateExisting(
		manifest: WorkflowArtifactManifestV1,
		input: WorkflowArtifactHandoffRequest,
		artifact: WorkflowArtifactManifestV1["artifact"],
	): void {
		if (
			manifest.runId !== input.runId ||
			manifest.sessionId !== input.sessionId ||
			manifest.teamId !== input.teamId ||
			manifest.status !== input.status ||
			JSON.stringify(manifest.run) !== JSON.stringify(parseWorkflowArtifactRunIdentity(input.run)) ||
			manifest.startedAt !== input.startedAt ||
			manifest.completedAt !== input.completedAt ||
			manifest.origin !== "managed-result-file" ||
			manifest.artifact.path !== artifact.path ||
			manifest.artifact.sha256 !== artifact.sha256 ||
			manifest.artifact.bytes !== artifact.bytes
		)
			throw new Error("Immutable workflow artifact conflicts with this run's identity or result content");
		const stored = readArtifactNoFollow(root, artifact.path, maxArtifactBytes, "Workflow artifact");
		if (stored.length !== artifact.bytes || sha256(stored) !== artifact.sha256)
			throw new Error("Promoted workflow result failed its manifest digest check");
	}

	function readSync(runId: string): WorkflowArtifactHandoffResult | undefined {
		const manifest = readManifest(runId);
		if (!manifest) return undefined;
		const bytes = readArtifactNoFollow(root, manifest.artifact.path, maxArtifactBytes, "Workflow artifact");
		if (bytes.length !== manifest.artifact.bytes || sha256(bytes) !== manifest.artifact.sha256)
			throw new Error("Workflow result failed its manifest digest check");
		return { manifest, result: decodeUtf8(bytes) };
	}

	return {
		async promote(input: WorkflowArtifactHandoffRequest): Promise<WorkflowArtifactManifestV1> {
			options.assertWritable?.();
			validateRequest(input);
			const sourcePath = sourceRelativePath(root, input.sourcePath, input.runId);
			const source = readArtifactNoFollow(root, sourcePath, maxArtifactBytes, "Workflow result source");
			decodeUtf8(source);
			const directory = workflowDirectory(input.runId);
			const artifact = {
				kind: "result" as const,
				path: `${directory}/result.md`,
				sha256: sha256(source),
				bytes: source.byteLength,
			};
			const existing = readManifest(input.runId);
			if (existing) {
				validateExisting(existing, input, artifact);
				return existing;
			}
			const createdAt = now();
			if (!timestamp(createdAt)) throw new Error("Invalid workflow artifact manifest timestamp");
			const manifest = parseWorkflowArtifactManifestV1({
				version: 1,
				runId: input.runId,
				sessionId: input.sessionId,
				teamId: input.teamId,
				status: input.status,
				run: parseWorkflowArtifactRunIdentity(input.run),
				startedAt: input.startedAt,
				completedAt: input.completedAt,
				createdAt,
				origin: "managed-result-file",
				artifact,
			});
			if (!manifest) throw new Error("Could not construct a valid workflow artifact manifest");
			const serialized = Buffer.from(`${JSON.stringify(manifest, undefined, "\t")}\n`, "utf8");
			if (serialized.byteLength > MAX_MANIFEST_BYTES)
				throw new Error(`Workflow artifact manifest exceeds the ${MAX_MANIFEST_BYTES}-byte limit`);
			writeArtifactOnce(root, artifact.path, source, artifact.sha256, maxArtifactBytes, "Workflow artifact");
			try {
				writeArtifactOnce(
					root,
					`${directory}/manifest.json`,
					serialized,
					sha256(serialized),
					MAX_MANIFEST_BYTES,
					"Workflow artifact manifest",
				);
			} catch (error) {
				const concurrent = readManifest(input.runId);
				if (!concurrent) throw error;
				validateExisting(concurrent, input, artifact);
				return concurrent;
			}
			const published = readManifest(input.runId);
			if (!published) throw new Error("Workflow artifact manifest was not published");
			validateExisting(published, input, artifact);
			return published;
		},
		readSync,
		async read(runId: string) {
			return readSync(runId);
		},
	};
}
