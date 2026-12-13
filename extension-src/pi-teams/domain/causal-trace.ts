/** Versioned, allowlisted metadata for local causal traces. Never add payload or free-form text fields here. */
export const CAUSAL_TRACE_VERSION = 1 as const;
export const DEFAULT_CAUSAL_TRACE_MAX_BYTES_PER_SESSION = 1024 * 1024;
export const DEFAULT_CAUSAL_TRACE_MAX_RECORDS_PER_SESSION = 4096;
export const MAX_CAUSAL_TRACE_PENDING_RECORDS = 128;
export const MAX_CAUSAL_TRACE_RECORD_BYTES = 4096;
export const MAX_CAUSAL_TRACE_ID_LENGTH = 128;
export const MAX_CAUSAL_TRACE_PATH_LENGTH = 256;

export const CAUSAL_TRACE_EVENTS = [
	"session.opened",
	"session.closed",
	"run.queued",
	"run.started",
	"run.settled",
	"task.reserved",
	"task.attempt_bound",
	"task.status_changed",
	"message.sent",
	"message.received",
	"artifact.created",
	"membership.changed",
] as const;
export type CausalTraceEventKind = (typeof CAUSAL_TRACE_EVENTS)[number];

export const CAUSAL_TRACE_REASON_CODES = [
	"accepted",
	"rejected",
	"completed",
	"cancelled",
	"stopped",
	"failed",
	"reservation_conflict",
	"review_requested",
	"timeout",
	"idle_timeout",
	"shutdown",
] as const;
export type CausalTraceReasonCode = (typeof CAUSAL_TRACE_REASON_CODES)[number];

/** Input accepted from a host. Unknown keys are discarded and never serialized. */
export interface CausalTraceEventInput {
	event: CausalTraceEventKind;
	teamId?: string;
	taskId?: string;
	requirementRevision?: number;
	reservationId?: string;
	attempt?: number;
	runId?: string;
	parentRunId?: string;
	workerName?: string;
	membershipId?: string;
	messageId?: string;
	artifactId?: string;
	artifactPath?: string;
	reasonCode?: CausalTraceReasonCode;
	taskStatus?: "pending" | "in_progress" | "in_review" | "completed" | "cancelled";
	membershipState?: "idle" | "busy" | "released" | "shutdown";
}

/** The only persisted record shape; version 1 is append-only and metadata-only. */
export interface CausalTraceRecordV1 extends CausalTraceEventInput {
	version: typeof CAUSAL_TRACE_VERSION;
	sequence: number;
	timestamp: number;
	sessionId: string;
}

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const RELATIVE_PATH_SEGMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const EVENT_SET: ReadonlySet<string> = new Set(CAUSAL_TRACE_EVENTS);
const REASON_SET: ReadonlySet<string> = new Set(CAUSAL_TRACE_REASON_CODES);
const INPUT_FIELDS = [
	"event",
	"teamId",
	"taskId",
	"requirementRevision",
	"reservationId",
	"attempt",
	"runId",
	"parentRunId",
	"workerName",
	"membershipId",
	"messageId",
	"artifactId",
	"artifactPath",
	"reasonCode",
	"taskStatus",
	"membershipState",
] as const;
const RECORD_FIELDS = new Set<string>(["version", "sequence", "timestamp", "sessionId", ...INPUT_FIELDS]);

type Metadata = Record<string, unknown>;

function isPlainRecord(value: unknown): value is Metadata {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	try {
		const prototype = Object.getPrototypeOf(value);
		return prototype === Object.prototype || prototype === null;
	} catch {
		return false;
	}
}

function readDataProperty(source: Metadata, key: string): { present: boolean; value?: unknown } {
	try {
		const descriptor = Object.getOwnPropertyDescriptor(source, key);
		if (!descriptor) return { present: false };
		if (!("value" in descriptor)) throw new TypeError("Invalid causal trace metadata");
		return { present: true, value: descriptor.value };
	} catch {
		throw new TypeError("Invalid causal trace metadata");
	}
}

export function validateCausalTraceId(value: unknown): string {
	if (typeof value !== "string" || value.length > MAX_CAUSAL_TRACE_ID_LENGTH || !ID_PATTERN.test(value))
		throw new TypeError("Invalid causal trace metadata");
	return value;
}

function validatePositiveInteger(value: unknown): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
		throw new TypeError("Invalid causal trace metadata");
	return value;
}

function validateTimestamp(value: unknown): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
		throw new TypeError("Invalid causal trace metadata");
	return value;
}

/** Validate and normalize a relative pointer rooted at the canonical `.pi/teams` directory. */
export function validateCausalTraceArtifactPath(value: unknown): string {
	if (typeof value !== "string" || value.length > MAX_CAUSAL_TRACE_PATH_LENGTH || value.length === 0)
		throw new TypeError("Invalid causal trace metadata");
	if (value.startsWith("/") || value.includes("\\") || value.includes(":") || value.includes("\0"))
		throw new TypeError("Invalid causal trace metadata");
	const segments = value.split("/");
	if (segments.some((segment) => segment === "." || segment === ".." || !RELATIVE_PATH_SEGMENT_PATTERN.test(segment)))
		throw new TypeError("Invalid causal trace metadata");
	return value;
}

function copyOptionalId(target: CausalTraceEventInput, key: keyof CausalTraceEventInput, value: unknown): void {
	(target as unknown as Metadata)[key] = validateCausalTraceId(value);
}

/** Build a record from a host event while dropping every non-contract property. */
export function createCausalTraceRecord(
	input: unknown,
	context: { sessionId: string; sequence: number; timestamp: number },
): CausalTraceRecordV1 {
	if (!isPlainRecord(input)) throw new TypeError("Invalid causal trace metadata");
	const sessionId = validateCausalTraceId(context.sessionId);
	const sequence = validatePositiveInteger(context.sequence);
	const timestamp = validateTimestamp(context.timestamp);
	const eventValue = readDataProperty(input, "event");
	if (!eventValue.present || typeof eventValue.value !== "string" || !EVENT_SET.has(eventValue.value))
		throw new TypeError("Invalid causal trace metadata");

	const event = eventValue.value as CausalTraceEventKind;
	const result: CausalTraceRecordV1 = {
		version: CAUSAL_TRACE_VERSION,
		sequence,
		timestamp,
		sessionId,
		event,
	};
	for (const key of INPUT_FIELDS) {
		if (key === "event") continue;
		const field = readDataProperty(input, key);
		if (!field.present) continue;
		switch (key) {
			case "teamId":
			case "taskId":
			case "reservationId":
			case "runId":
			case "parentRunId":
			case "membershipId":
			case "messageId":
			case "artifactId":
				copyOptionalId(result, key, field.value);
				break;
			case "workerName":
				if (typeof field.value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(field.value))
					throw new TypeError("Invalid causal trace metadata");
				result.workerName = field.value;
				break;
			case "requirementRevision":
				result.requirementRevision = validatePositiveInteger(field.value);
				break;
			case "attempt":
				result.attempt = validatePositiveInteger(field.value);
				break;
			case "artifactPath":
				result.artifactPath = validateCausalTraceArtifactPath(field.value);
				break;
			case "taskStatus":
				if (
					field.value !== "pending" &&
					field.value !== "in_progress" &&
					field.value !== "in_review" &&
					field.value !== "completed" &&
					field.value !== "cancelled"
				)
					throw new TypeError("Invalid causal trace metadata");
				result.taskStatus = field.value;
				break;
			case "membershipState":
				if (
					field.value !== "idle" &&
					field.value !== "busy" &&
					field.value !== "released" &&
					field.value !== "shutdown"
				)
					throw new TypeError("Invalid causal trace metadata");
				result.membershipState = field.value;
				break;
			case "reasonCode":
				if (typeof field.value !== "string" || !REASON_SET.has(field.value))
					throw new TypeError("Invalid causal trace metadata");
				result.reasonCode = field.value as CausalTraceReasonCode;
				break;
		}
	}

	if (result.taskStatus !== undefined && result.taskId === undefined)
		throw new TypeError("Invalid causal trace metadata");
	if (result.membershipState !== undefined && result.workerName === undefined)
		throw new TypeError("Invalid causal trace metadata");
	if (event === "task.attempt_bound" && (!result.taskId || !result.runId || !result.reservationId))
		throw new TypeError("Invalid causal trace metadata");
	if (result.requirementRevision !== undefined && result.taskId === undefined)
		throw new TypeError("Invalid causal trace metadata");
	if ((result.reservationId !== undefined || result.attempt !== undefined) && result.taskId === undefined)
		throw new TypeError("Invalid causal trace metadata");
	if ((result.workerName === undefined) !== (result.membershipId === undefined))
		throw new TypeError("Invalid causal trace metadata");
	if (result.parentRunId !== undefined && result.runId === undefined)
		throw new TypeError("Invalid causal trace metadata");
	if ((event === "run.queued" || event === "run.started" || event === "run.settled") && result.runId === undefined)
		throw new TypeError("Invalid causal trace metadata");
	if ((event === "task.reserved" || event === "task.status_changed") && result.taskId === undefined)
		throw new TypeError("Invalid causal trace metadata");
	if ((event === "message.sent" || event === "message.received") && result.messageId === undefined)
		throw new TypeError("Invalid causal trace metadata");
	if (event === "artifact.created" && result.artifactId === undefined && result.artifactPath === undefined)
		throw new TypeError("Invalid causal trace metadata");
	if (event === "membership.changed" && result.workerName === undefined)
		throw new TypeError("Invalid causal trace metadata");
	return result;
}

/** Strict parser for existing JSONL rows; unknown persisted fields fail closed. */
export function parseCausalTraceRecord(value: unknown): CausalTraceRecordV1 {
	if (!isPlainRecord(value)) throw new TypeError("Invalid causal trace record");
	try {
		for (const key of Object.keys(value))
			if (!RECORD_FIELDS.has(key)) throw new TypeError("Invalid causal trace record");
		const version = readDataProperty(value, "version");
		const sequence = readDataProperty(value, "sequence");
		const timestamp = readDataProperty(value, "timestamp");
		const sessionId = readDataProperty(value, "sessionId");
		if (
			!version.present ||
			version.value !== CAUSAL_TRACE_VERSION ||
			!sequence.present ||
			!timestamp.present ||
			!sessionId.present
		)
			throw new TypeError("Invalid causal trace record");
		const input: Metadata = {};
		for (const key of INPUT_FIELDS) {
			const field = readDataProperty(value, key);
			if (field.present) Object.defineProperty(input, key, { value: field.value, enumerable: true });
		}
		return createCausalTraceRecord(input, {
			sessionId: validateCausalTraceId(sessionId.value),
			sequence: validatePositiveInteger(sequence.value),
			timestamp: validateTimestamp(timestamp.value),
		});
	} catch {
		throw new TypeError("Invalid causal trace record");
	}
}
