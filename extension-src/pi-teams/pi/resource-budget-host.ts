import { createHash, randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	fsyncSync,
	lstatSync,
	opendirSync,
	openSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
	type SessionResourceBudgetCheckpoint,
	type SessionResourceBudgetStore,
	validateSessionResourceBudgetCheckpoint,
} from "../app/session-resource-budget.js";
import { assertRealArtifactRoot, isMissingArtifact, readArtifactNoFollow, sha256 } from "./artifact-io.js";
import { teamsArtifactDir } from "./registry-host.js";
import { withRunStoreLock } from "./run-store-lock.js";

const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_PROJECT_FILES = 128;
const PREFIX = "resource-budget-";

export interface NativeResourceBudgetHostOptions {
	configCwd: string;
	sessionId: string;
	teamId: string;
	assertWritable(): void;
	getHostId(): string | undefined;
}

/** Exact native session/team envelope; no private paths, outcomes or arbitrary filesystem targets. */
export function createNativeResourceBudgetHost(options: NativeResourceBudgetHostOptions): SessionResourceBudgetStore {
	if (!options.sessionId || !options.teamId) throw new Error("Native budget requires a session and team identity.");
	const root = teamsArtifactDir(options.configCwd);
	const key = createHash("sha256")
		.update(JSON.stringify([options.sessionId, options.teamId]))
		.digest("hex");
	const name = `${PREFIX}${key}.json`;
	const path = join(root, name);
	let observed: string | undefined;
	let loaded = false;
	const guard = () => {
		options.assertWritable();
		assertRealArtifactRoot(root, "Budget");
	};
	const locked = <T>(operation: () => T): T => {
		guard();
		return withRunStoreLock(
			root,
			() => {
				guard();
				const value = operation();
				guard();
				return value;
			},
			{ getHostId: options.getHostId },
		);
	};
	const read = (): { checkpoint: SessionResourceBudgetCheckpoint; hash: string } | undefined => {
		try {
			const info = lstatSync(path);
			if (info.nlink !== 1 || (process.platform !== "win32" && (info.mode & 0o077) !== 0))
				throw new Error("Native budget metadata permissions/links are unsafe.");
			const bytes = readArtifactNoFollow(root, name, MAX_FILE_BYTES, "Budget");
			const raw: unknown = JSON.parse(bytes.toString("utf8"));
			if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Opaque budget metadata.");
			const value = raw as Record<string, unknown>;
			if (
				Object.keys(value).sort().join(",") !== "checkpoint,sessionId,teamId,version" ||
				value.version !== 1 ||
				value.sessionId !== options.sessionId ||
				value.teamId !== options.teamId
			)
				throw new Error("Unsupported or foreign budget envelope; preserving metadata.");
			return { checkpoint: validateSessionResourceBudgetCheckpoint(value.checkpoint), hash: sha256(bytes) };
		} catch (error) {
			if (isMissingArtifact(error)) return undefined;
			throw error;
		}
	};
	const checkCapacity = () => {
		const dir = opendirSync(root);
		try {
			let entries = 0;
			let files = 0;
			for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
				if (++entries > 8192) throw new Error("Budget project inventory exceeds its bound.");
				if (entry.name.startsWith(PREFIX) && entry.name.endsWith(".json") && ++files >= MAX_PROJECT_FILES)
					throw new Error("Budget envelope capacity reached; no history was discarded.");
			}
		} finally {
			dir.closeSync();
		}
	};
	return {
		load: () =>
			locked(() => {
				const current = read();
				observed = current?.hash;
				loaded = true;
				return current?.checkpoint;
			}),
		persist: (checkpoint) =>
			locked(() => {
				const current = read();
				if (!loaded) throw new Error("Load the budget checkpoint before persisting it.");
				if (!current) checkCapacity();
				const validated = validateSessionResourceBudgetCheckpoint(checkpoint);
				const body = Buffer.from(
					`${JSON.stringify({ version: 1, sessionId: options.sessionId, teamId: options.teamId, checkpoint: validated })}\n`,
				);
				if (body.length > MAX_FILE_BYTES) throw new Error("Budget checkpoint exceeds its byte bound.");
				const hash = sha256(body);
				if (hash === current?.hash) {
					observed = hash;
					loaded = true;
					return;
				}
				if (current?.hash !== observed) throw new Error("Budget checkpoint changed since it was loaded.");
				const temporary = join(root, `.${name}.${randomUUID()}.tmp`);
				let fd: number | undefined;
				try {
					fd = openSync(
						temporary,
						constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
						0o600,
					);
					writeFileSync(fd, body);
					fsyncSync(fd);
					closeSync(fd);
					fd = undefined;
					guard();
					renameSync(temporary, path);
					const directoryFd = openSync(root, constants.O_RDONLY);
					try {
						fsyncSync(directoryFd);
					} finally {
						closeSync(directoryFd);
					}
					observed = hash;
					loaded = true;
				} finally {
					if (fd !== undefined) closeSync(fd);
					try {
						unlinkSync(temporary);
					} catch {
						// Preserve any unremovable temporary receipt; never mask the failed commit.
					}
				}
			}),
	};
}
