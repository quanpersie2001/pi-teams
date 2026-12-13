export type WorkflowArtifactTerminalStatus = "completed" | "stopped" | "aborted" | "error";

/** Lightweight metadata for historical output lookup; deliberately not a cold-resume record. */
export interface WorkflowArtifactRunIdentity {
	type: string;
	description: string;
	teammateName?: string;
}

export interface WorkflowArtifactV1 {
	kind: "result";
	/** POSIX-style path relative to the project-owned artifact root. */
	path: string;
	sha256: string;
	bytes: number;
}

/** Immutable project-owned output receipt, with no session/process bootstrap state. */
export interface WorkflowArtifactManifestV1 {
	version: 1;
	runId: string;
	sessionId: string;
	teamId: string;
	status: WorkflowArtifactTerminalStatus;
	run: WorkflowArtifactRunIdentity;
	startedAt: number;
	completedAt: number;
	createdAt: number;
	origin: "managed-result-file";
	artifact: WorkflowArtifactV1;
}

export interface WorkflowArtifactHandoffRequest {
	runId: string;
	sessionId: string;
	teamId: string;
	status: WorkflowArtifactTerminalStatus;
	run: WorkflowArtifactRunIdentity;
	startedAt: number;
	completedAt: number;
	/** Absolute path to sessions/<dir>/runs/<sha256(runId)>/result.md. */
	sourcePath: string;
}

export interface WorkflowArtifactHandoffResult {
	manifest: WorkflowArtifactManifestV1;
	/** Complete UTF-8 result from the managed result file, never an inline preview. */
	result: string;
}

/** Workflow-owned output port; read lookup depends only on the stable run ID. */
export interface WorkflowArtifactHandoffPort {
	promote(input: WorkflowArtifactHandoffRequest): Promise<WorkflowArtifactManifestV1>;
	read(runId: string): Promise<WorkflowArtifactHandoffResult | undefined>;
	readSync?(runId: string): WorkflowArtifactHandoffResult | undefined;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);
const hasExactKeys = (
	value: Record<string, unknown>,
	required: readonly string[],
	optional: readonly string[] = [],
) => {
	const keys = Object.keys(value);
	return (
		required.every((key) => Object.hasOwn(value, key)) &&
		keys.every((key) => required.includes(key) || optional.includes(key))
	);
};
const isBoundedText = (value: unknown, maxLength: number, nonEmpty = true): value is string =>
	typeof value === "string" && value.length <= maxLength && (!nonEmpty || value.length > 0);
const isTimestamp = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const TERMINAL_STATUSES: readonly WorkflowArtifactTerminalStatus[] = ["completed", "stopped", "aborted", "error"];

export function parseWorkflowArtifactRunIdentity(value: unknown): WorkflowArtifactRunIdentity | undefined {
	if (
		!isRecord(value) ||
		!hasExactKeys(value, ["type", "description"], ["teammateName"]) ||
		!isBoundedText(value.type, 256) ||
		!isBoundedText(value.description, 4096, false) ||
		(value.teammateName !== undefined && !isBoundedText(value.teammateName, 128))
	)
		return undefined;
	return {
		type: value.type,
		description: value.description,
		...(typeof value.teammateName === "string" ? { teammateName: value.teammateName } : {}),
	};
}

export function parseWorkflowArtifactManifestV1(value: unknown): WorkflowArtifactManifestV1 | undefined {
	if (
		!isRecord(value) ||
		!hasExactKeys(value, [
			"version",
			"runId",
			"sessionId",
			"teamId",
			"status",
			"run",
			"startedAt",
			"completedAt",
			"createdAt",
			"origin",
			"artifact",
		]) ||
		value.version !== 1 ||
		!isBoundedText(value.runId, 4096) ||
		!isBoundedText(value.sessionId, 4096) ||
		!isBoundedText(value.teamId, 256) ||
		!TERMINAL_STATUSES.includes(value.status as WorkflowArtifactTerminalStatus) ||
		!isTimestamp(value.startedAt) ||
		!isTimestamp(value.completedAt) ||
		value.completedAt < value.startedAt ||
		!isTimestamp(value.createdAt) ||
		value.origin !== "managed-result-file"
	)
		return undefined;
	const run = parseWorkflowArtifactRunIdentity(value.run);
	const artifact = value.artifact;
	if (
		!run ||
		!isRecord(artifact) ||
		!hasExactKeys(artifact, ["kind", "path", "sha256", "bytes"]) ||
		artifact.kind !== "result" ||
		typeof artifact.path !== "string" ||
		artifact.path.length === 0 ||
		artifact.path.startsWith("/") ||
		artifact.path.includes("\\") ||
		artifact.path.split("/").some((part) => !part || part === "." || part === "..") ||
		typeof artifact.sha256 !== "string" ||
		!/^[a-f0-9]{64}$/.test(artifact.sha256) ||
		!Number.isSafeInteger(artifact.bytes) ||
		(artifact.bytes as number) < 0
	)
		return undefined;
	return {
		version: 1,
		runId: value.runId,
		sessionId: value.sessionId,
		teamId: value.teamId,
		status: value.status as WorkflowArtifactTerminalStatus,
		run,
		startedAt: value.startedAt,
		completedAt: value.completedAt,
		createdAt: value.createdAt,
		origin: "managed-result-file",
		artifact: {
			kind: "result",
			path: artifact.path,
			sha256: artifact.sha256,
			bytes: artifact.bytes as number,
		},
	};
}
