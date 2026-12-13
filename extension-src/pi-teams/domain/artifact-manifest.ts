import type { TaskVerification } from "./task-board.js";

export interface TaskArtifactV1 {
	kind: "result" | "file";
	/** POSIX-style path relative to the `.pi/teams` root. */
	path: string;
	sha256: string;
	bytes: number;
}

/** Immutable, task-owned record of one execution's durable output. */
export interface TaskArtifactManifestV1 {
	version: 1;
	teamId: string;
	taskId: string;
	runId: string;
	requirementRevision: number;
	createdAt: number;
	artifacts: TaskArtifactV1[];
	/** Included only when structured verification evidence was supplied. */
	verification?: TaskVerification[];
}

export interface TaskArtifactHandoffRequest {
	taskId: string;
	runId: string;
	requirementRevision: number;
	sourcePath: string;
	verification?: TaskVerification[];
}

export interface TaskArtifactHandoffResult {
	manifest: TaskArtifactManifestV1;
	result: string;
}

/** Application port; the concrete filesystem adapter lives in pi/. */
export interface TaskArtifactHandoffPort {
	promote(input: TaskArtifactHandoffRequest): Promise<TaskArtifactManifestV1>;
	read(taskId: string, runId: string): Promise<TaskArtifactHandoffResult | undefined>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);
const isSafeRelativePath = (value: unknown): value is string =>
	typeof value === "string" &&
	value.length > 0 &&
	!value.startsWith("/") &&
	!value.includes("\\") &&
	value.split("/").every((segment) => segment.length > 0 && segment !== "." && segment !== "..");

export function parseTaskArtifactManifestV1(value: unknown): TaskArtifactManifestV1 | undefined {
	if (
		!isRecord(value) ||
		value.version !== 1 ||
		typeof value.teamId !== "string" ||
		typeof value.taskId !== "string" ||
		typeof value.runId !== "string" ||
		!Number.isSafeInteger(value.requirementRevision) ||
		(value.requirementRevision as number) < 1 ||
		!Number.isSafeInteger(value.createdAt) ||
		(value.createdAt as number) < 0 ||
		!Array.isArray(value.artifacts)
	)
		return undefined;
	const artifacts: TaskArtifactV1[] = [];
	for (const artifact of value.artifacts) {
		if (
			!isRecord(artifact) ||
			(artifact.kind !== "result" && artifact.kind !== "file") ||
			!isSafeRelativePath(artifact.path) ||
			typeof artifact.sha256 !== "string" ||
			!/^[a-f0-9]{64}$/.test(artifact.sha256) ||
			!Number.isSafeInteger(artifact.bytes) ||
			(artifact.bytes as number) < 0
		)
			return undefined;
		artifacts.push({
			kind: artifact.kind,
			path: artifact.path,
			sha256: artifact.sha256,
			bytes: artifact.bytes as number,
		});
	}
	if (new Set(artifacts.map((artifact) => artifact.path)).size !== artifacts.length) return undefined;
	let verification: TaskVerification[] | undefined;
	if (value.verification !== undefined) {
		if (!Array.isArray(value.verification)) return undefined;
		verification = [];
		for (const item of value.verification) {
			if (
				!isRecord(item) ||
				typeof item.check !== "string" ||
				(item.outcome !== "passed" && item.outcome !== "failed" && item.outcome !== "not_run") ||
				(item.evidence !== undefined && typeof item.evidence !== "string")
			)
				return undefined;
			verification.push({
				check: item.check,
				outcome: item.outcome,
				...(typeof item.evidence === "string" ? { evidence: item.evidence } : {}),
			});
		}
	}
	return {
		version: 1,
		teamId: value.teamId,
		taskId: value.taskId,
		runId: value.runId,
		requirementRevision: value.requirementRevision as number,
		createdAt: value.createdAt as number,
		artifacts,
		...(verification !== undefined ? { verification } : {}),
	};
}

export function isTaskArtifactManifestV1(value: unknown): value is TaskArtifactManifestV1 {
	return parseTaskArtifactManifestV1(value) !== undefined;
}
