import { createHash } from "node:crypto";
import { lstatSync, opendirSync } from "node:fs";
import { join } from "node:path";
import type { AgentOwner } from "../domain/delivery.js";
import { isMissingArtifact, readArtifactNoFollow, sha256, writeArtifactOnce } from "./artifact-io.js";

const DIRECTORY = ".retired-runs-v1";
const MAX_FENCES = 16_384;
const MAX_FENCE_BYTES = 2_048;
const HEX = /^[a-f0-9]{64}$/;
export type RetirementRowSource = "registry" | "history";
export interface PrivateRunFence {
	version: 1;
	runKey: string;
	ownerKey: string;
	writerKey: string;
	registryHash?: string;
	historyHash?: string;
}

export function retirementDigest(value: unknown): string {
	const serialized = JSON.stringify(value);
	if (serialized === undefined) throw new Error("Retirement identity cannot be serialized.");
	return createHash("sha256").update(serialized).digest("hex");
}

/** Bounded, write-once intent, not a user-visible run or collection grant. */
export class PrivateRunRetirementFences {
	constructor(private readonly root: string) {}

	/** Operation-local only: an unused retirement directory adds no per-row filesystem reads. */
	reader(): (runId: string) => PrivateRunFence | undefined {
		try {
			const stats = lstatSync(join(this.root, DIRECTORY));
			if (!stats.isDirectory() || stats.isSymbolicLink())
				throw new Error("Retirement directory is not a plain directory.");
		} catch (error) {
			if (isMissingArtifact(error)) return () => undefined;
			throw error;
		}
		const entries = new Map<string, PrivateRunFence | undefined>();
		return (id) => {
			if (!entries.has(id)) entries.set(id, this.read(id));
			return entries.get(id);
		};
	}

	read(runId: string): PrivateRunFence | undefined {
		const runKey = sha256(Buffer.from(runId));
		let bytes: Buffer;
		try {
			bytes = readArtifactNoFollow(this.root, `${DIRECTORY}/${runKey}.json`, MAX_FENCE_BYTES, "Retirement fence");
		} catch (error) {
			if (isMissingArtifact(error)) return undefined;
			throw error;
		}
		const value: unknown = JSON.parse(bytes.toString("utf8"));
		if (typeof value !== "object" || value === null || Array.isArray(value))
			throw new Error("Invalid retirement fence.");
		const row = value as Record<string, unknown>;
		const keys = Object.keys(row);
		if (
			row.version !== 1 ||
			row.runKey !== runKey ||
			typeof row.ownerKey !== "string" ||
			!HEX.test(row.ownerKey) ||
			typeof row.writerKey !== "string" ||
			!HEX.test(row.writerKey) ||
			keys.some(
				(key) => !["version", "runKey", "ownerKey", "writerKey", "registryHash", "historyHash"].includes(key),
			) ||
			["registryHash", "historyHash"].some(
				(key) => Object.hasOwn(row, key) && (typeof row[key] !== "string" || !HEX.test(row[key] as string)),
			)
		)
			throw new Error("Opaque or incompatible retirement fence; writes remain blocked.");
		return row as unknown as PrivateRunFence;
	}

	matches(fence: PrivateRunFence, writerId: string, owner: AgentOwner): boolean {
		return (
			fence.ownerKey ===
				retirementDigest(
					owner.kind === "conversation" ? [owner.kind, owner.sessionId] : [owner.kind, owner.id, owner.ref ?? null],
				) && fence.writerKey === retirementDigest(writerId)
		);
	}

	assertCapacity(additional: number): void {
		if (additional === 0) return;
		let directory: ReturnType<typeof opendirSync>;
		try {
			const path = join(this.root, DIRECTORY);
			const stats = lstatSync(path);
			if (!stats.isDirectory() || stats.isSymbolicLink())
				throw new Error("Retirement directory is not a plain directory.");
			directory = opendirSync(path);
		} catch (error) {
			if (isMissingArtifact(error)) {
				if (additional <= MAX_FENCES) return;
				throw new Error("Project retirement fence capacity reached; private data remains protected.");
			}
			throw error;
		}
		try {
			let count = 0;
			while (directory.readSync()) {
				if (++count + additional > MAX_FENCES)
					throw new Error("Project retirement fence capacity reached; private data remains protected.");
			}
		} finally {
			directory.closeSync();
		}
	}

	publish(
		runId: string,
		writerId: string,
		owner: AgentOwner,
		hashes: Partial<Record<RetirementRowSource, string>>,
	): void {
		const fence: PrivateRunFence = {
			version: 1,
			runKey: sha256(Buffer.from(runId)),
			ownerKey: retirementDigest(
				owner.kind === "conversation" ? [owner.kind, owner.sessionId] : [owner.kind, owner.id, owner.ref ?? null],
			),
			writerKey: retirementDigest(writerId),
			...(hashes.registry ? { registryHash: hashes.registry } : {}),
			...(hashes.history ? { historyHash: hashes.history } : {}),
		};
		const bytes = Buffer.from(`${JSON.stringify(fence)}\n`);
		writeArtifactOnce(
			this.root,
			`${DIRECTORY}/${fence.runKey}.json`,
			bytes,
			sha256(bytes),
			MAX_FENCE_BYTES,
			"Retirement fence",
		);
	}

	assertIncoming(rows: readonly unknown[]): void {
		const read = this.reader();
		for (const raw of rows) {
			const id = this.rowId(raw);
			if (id !== undefined && read(id))
				throw new Error(`Run ${id} is retired; private references cannot be republished.`);
		}
	}

	/** Only the exact rows authorized before the durable fence can be removed. */
	sanitize(rows: readonly unknown[], source: RetirementRowSource): unknown[] {
		const read = this.reader();
		return rows.filter((row) => {
			const id = this.rowId(row);
			const fence = id === undefined ? undefined : read(id);
			if (!fence) return true;
			if (fence[source === "registry" ? "registryHash" : "historyHash"] !== retirementDigest(row))
				throw new Error(`Retired run ${id} has a conflicting ${source} row; preserving it for recovery.`);
			return false;
		});
	}

	rowId(raw: unknown): string | undefined {
		if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
		const id = (raw as Record<string, unknown>).id;
		return typeof id === "string" && id.length > 0 && id.length <= 4_096 ? id : undefined;
	}
}
