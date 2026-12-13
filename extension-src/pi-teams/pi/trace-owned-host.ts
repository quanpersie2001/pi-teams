import { createHash, randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	opendirSync,
	openSync,
	readSync,
	realpathSync,
	type Stats,
	unlinkSync,
	writeSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import type { CausalTraceSink, CausalTraceStorageLimits } from "../app/causal-trace-service.js";
import { parseCausalTraceRecord } from "../domain/causal-trace.js";
import { isCleanupHostIdentity, type ProjectCleanupCatalogV1 } from "../domain/project-cleanup.js";
import type { CleanupOwnershipAdapter, ScopedCleanupIdentity } from "./cleanup-ownership.js";
import type { NativeTraceProjectLock } from "./native-trace-lock.js";
import { createCausalTraceFileSink } from "./trace-host.js";

const PAGE_BYTES = 4096;
const MAX_TRACE_BYTES = 1024 * 1024;
const MAX_ENTRIES = 4096;
type FileFact = { dev: string; ino: string; bytes: number; digest: string };
type OwnerPage = {
	version: 1;
	root: { dev: string; ino: string };
	scopeId: string;
	sessionId: string;
	sourceId: string;
	leaseId: string;
	identity: ScopedCleanupIdentity;
	trace?: FileFact;
	marker?: FileFact & { name: string };
};
export interface NativeTraceAuthority {
	readonly leaseId: string;
	readonly identity: Readonly<ScopedCleanupIdentity>;
	/** Retention only: append must never acquire the catalog lock. Missing/corrupt catalog must reject. */
	withCatalog<T>(operation: (catalog: ProjectCleanupCatalogV1) => Promise<T>): Promise<T>;
}
export interface OwnedTraceOptions {
	teamsRoot: string;
	sessionId: string;
	sourceId: string;
	assertWritable(): void;
	authority: NativeTraceAuthority;
	ownership: CleanupOwnershipAdapter;
	lock: NativeTraceProjectLock;
	maxProjectBytes: number;
	retentionSeconds: number;
	/** Native collection remains contained until the owner/collector integration is independently accepted. */
	applyCollection?: boolean;
	now?: () => number;
}
const digest = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const fileKey = (sessionId: string, scopeId: string) =>
	digest(JSON.stringify(["native-trace-owner-v1", sessionId, scopeId]));
const unavailable = () => new Error("Owned causal trace storage is unavailable");
function identity(stats: Stats) {
	return { dev: String(stats.dev), ino: String(stats.ino) };
}
function same(a: { dev: string; ino: string }, b: { dev: string; ino: string }) {
	return a.dev === b.dev && a.ino === b.ino;
}
function present(path: string) {
	try {
		return lstatSync(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw unavailable();
	}
}
function read(path: string, maximum: number): { bytes: Buffer; fact: FileFact; modifiedAt: number } | undefined {
	let fd: number | undefined;
	try {
		const before = present(path);
		if (
			!before?.isFile() ||
			before.isSymbolicLink() ||
			before.nlink !== 1 ||
			before.size > maximum ||
			(before.mode & 0o077) !== 0
		)
			return undefined;
		fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
		const opened = fstatSync(fd);
		if (!opened.isFile() || opened.nlink !== 1 || !same(identity(before), identity(opened)) || opened.size > maximum)
			return undefined;
		const data = Buffer.alloc(maximum + 1);
		let length = 0;
		while (length < data.length) {
			const count = readSync(fd, data, length, data.length - length, length);
			if (!count) break;
			length += count;
		}
		const after = fstatSync(fd),
			named = present(path);
		if (
			!named?.isFile() ||
			named.isSymbolicLink() ||
			named.nlink !== 1 ||
			(named.mode & 0o077) !== 0 ||
			length > maximum ||
			length !== after.size ||
			!same(identity(before), identity(after)) ||
			!same(identity(before), identity(named))
		)
			return undefined;
		const bytes = data.subarray(0, length);
		return { bytes, fact: { ...identity(after), bytes: length, digest: digest(bytes) }, modifiedAt: after.mtimeMs };
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}
function equals(a: FileFact, b: FileFact) {
	return same(a, b) && a.bytes === b.bytes && a.digest === b.digest;
}
function exact(value: Record<string, unknown>, required: string[], optional: string[] = []) {
	return (
		required.every((key) => Object.hasOwn(value, key)) &&
		Object.keys(value).every((key) => required.includes(key) || optional.includes(key))
	);
}
function fact(value: unknown): value is FileFact {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const row = value as Record<string, unknown>;
	return (
		exact(row, ["dev", "ino", "bytes", "digest"]) &&
		typeof row.dev === "string" &&
		/^\d{1,32}$/.test(row.dev) &&
		typeof row.ino === "string" &&
		/^\d{1,32}$/.test(row.ino) &&
		Number.isSafeInteger(row.bytes) &&
		(row.bytes as number) >= 0 &&
		typeof row.digest === "string" &&
		/^[a-f0-9]{64}$/.test(row.digest)
	);
}
function parsePage(bytes: Buffer, key: string): OwnerPage | undefined {
	try {
		if (bytes.length !== PAGE_BYTES) return undefined;
		const row = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as Record<string, unknown>;
		if (
			!row ||
			typeof row !== "object" ||
			Array.isArray(row) ||
			!exact(
				row,
				["version", "root", "scopeId", "sessionId", "sourceId", "leaseId", "identity"],
				["trace", "marker"],
			) ||
			row.version !== 1 ||
			typeof row.scopeId !== "string" ||
			!/^[a-f0-9-]{36}$/.test(row.scopeId) ||
			typeof row.sessionId !== "string" ||
			!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(row.sessionId) ||
			typeof row.sourceId !== "string" ||
			!/^native:[a-f0-9]{64}$/.test(row.sourceId) ||
			typeof row.leaseId !== "string" ||
			!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(row.leaseId) ||
			!isCleanupHostIdentity(row.identity) ||
			!row.identity.hostId ||
			fileKey(row.sessionId, row.scopeId) !== key
		)
			return undefined;
		const boundRoot = row.root as Record<string, unknown> | undefined;
		if (
			!boundRoot ||
			typeof boundRoot !== "object" ||
			Array.isArray(boundRoot) ||
			!exact(boundRoot, ["dev", "ino"]) ||
			typeof boundRoot.dev !== "string" ||
			!/^\d{1,32}$/.test(boundRoot.dev) ||
			typeof boundRoot.ino !== "string" ||
			!/^\d{1,32}$/.test(boundRoot.ino)
		)
			return undefined;
		if (row.trace !== undefined && !fact(row.trace)) return undefined;
		if (row.marker !== undefined) {
			const marker = row.marker as Record<string, unknown>;
			if (
				!marker ||
				typeof marker !== "object" ||
				Array.isArray(marker) ||
				!exact(marker, ["dev", "ino", "bytes", "digest", "name"]) ||
				!fact({ dev: marker.dev, ino: marker.ino, bytes: marker.bytes, digest: marker.digest }) ||
				typeof marker.name !== "string" ||
				!new RegExp(`^${key}\\.jsonl\\.active\\.[0-9]+\\.[a-f0-9-]{36}$`).test(marker.name)
			)
				return undefined;
		}
		return row as unknown as OwnerPage;
	} catch {
		return undefined;
	}
}
/** Native scope-owned debug files only. No SDK/session/result/private-runtime path is ever removed. */
export function createOwnedCausalTraceSink(options: OwnedTraceOptions): CausalTraceSink {
	const root = options.teamsRoot,
		directory = join(root, "traces", "v1");
	if (
		realpathSync(root) !== root ||
		basename(root) !== "teams" ||
		basename(dirname(root)) !== ".pi" ||
		!/^native:[a-f0-9]{64}$/.test(options.sourceId) ||
		!Number.isSafeInteger(options.retentionSeconds) ||
		options.retentionSeconds < 0 ||
		options.retentionSeconds > 604800
	)
		throw unavailable();
	const guard = options.assertWritable;
	const authority = {
		leaseId: options.authority.leaseId,
		identity: Object.freeze({ ...options.authority.identity }),
		withCatalog: options.authority.withCatalog.bind(options.authority),
	};
	const proveOwner = options.ownership.proveOwner.bind(options.ownership),
		withLock = options.lock.withLock.bind(options.lock);
	const maxProjectBytes = options.maxProjectBytes,
		retentionSeconds = options.retentionSeconds,
		applyCollection = options.applyCollection === true;
	const scopeId = randomUUID(),
		sourceId = options.sourceId,
		key = fileKey(options.sessionId, scopeId),
		tracePath = join(directory, `${key}.jsonl`),
		ownerPath = join(directory, `${key}.owner.json`);
	const rootFact = identity(lstatSync(root));
	const page: OwnerPage = {
		version: 1,
		root: rootFact,
		scopeId,
		sessionId: options.sessionId,
		sourceId,
		leaseId: authority.leaseId,
		identity: { ...authority.identity },
	};
	const dirs = new Map<string, { dev: string; ino: string }>();
	let permit: { bytes: number } | undefined,
		pageIdentity: { dev: string; ino: string } | undefined,
		pageSnapshot: Buffer | undefined,
		pageCreatedByThisSink = false,
		prepared = false,
		disposed = false,
		swept = false;
	let serial: Promise<unknown> = Promise.resolve();
	const now = options.now ?? Date.now;
	const check = () => {
		guard();
		if (realpathSync(root) !== root || !same(rootFact, identity(lstatSync(root)))) throw unavailable();
		for (const [path, expected] of dirs) {
			const current = lstatSync(path);
			if (
				!current.isDirectory() ||
				current.isSymbolicLink() ||
				(current.mode & 0o077) !== 0 ||
				!same(expected, identity(current))
			)
				throw unavailable();
		}
	};
	const ensure = () => {
		check();
		for (const path of [join(root, "traces"), directory]) {
			if (!present(path)) {
				check();
				mkdirSync(path, { mode: 0o700 });
			}
			const current = lstatSync(path);
			if (!current.isDirectory() || current.isSymbolicLink() || (current.mode & 0o077) !== 0) throw unavailable();
			const prior = dirs.get(path);
			if (prior && !same(prior, identity(current))) throw unavailable();
			dirs.set(path, identity(current));
		}
		check();
	};
	const inventory = () => {
		check();
		const names: string[] = [];
		const stream = opendirSync(directory);
		try {
			for (;;) {
				const entry = stream.readSync();
				if (!entry) break;
				if (names.length + 1 >= MAX_ENTRIES) throw unavailable();
				names.push(entry.name);
			}
		} finally {
			stream.closeSync();
		}
		let bytes = permit?.bytes ?? 0;
		for (const name of names) {
			const item = lstatSync(join(directory, name));
			if (!item.isFile() || item.isSymbolicLink() || item.nlink !== 1 || (item.mode & 0o077) !== 0) throw unavailable();
			bytes += item.size;
			if (!Number.isSafeInteger(bytes) || bytes > 16 * 1024 * 1024) throw unavailable();
		}
		return { names, bytes };
	};
	const base = createCausalTraceFileSink({
		teamsRoot: root,
		sessionId: options.sessionId,
		fileKey: key,
		assertWritable: check,
		maxProjectBytes: maxProjectBytes,
		withProjectLock: async (operation) => {
			check();
			if (!permit) throw unavailable();
			return operation(permit);
		},
	});
	const serializedPage = () => {
		const json = JSON.stringify(page);
		if (Buffer.byteLength(json) > PAGE_BYTES) throw unavailable();
		const bytes = Buffer.alloc(PAGE_BYTES, " ");
		bytes.write(json);
		return bytes;
	};
	const savePage = (creating: boolean) => {
		check();
		const bytes = serializedPage();
		if (!creating) {
			const previous = read(ownerPath, PAGE_BYTES);
			if (
				!previous ||
				!pageIdentity ||
				!pageSnapshot ||
				!same(previous.fact, pageIdentity) ||
				!previous.bytes.equals(pageSnapshot)
			)
				throw unavailable();
		}
		let fd: number | undefined;
		try {
			fd = openSync(
				ownerPath,
				constants.O_RDWR |
					(creating ? constants.O_CREAT | constants.O_EXCL : 0) |
					(constants.O_NOFOLLOW ?? 0) |
					(constants.O_NONBLOCK ?? 0),
				0o600,
			);
			const opened = fstatSync(fd);
			if (
				!opened.isFile() ||
				opened.nlink !== 1 ||
				(opened.mode & 0o077) !== 0 ||
				(!creating && (!pageIdentity || !same(pageIdentity, identity(opened))))
			)
				throw unavailable();
			if (creating) {
				pageIdentity = identity(opened);
				pageCreatedByThisSink = true;
			} else {
				const current = Buffer.alloc(PAGE_BYTES + 1);
				let length = 0;
				while (length < current.length) {
					const count = readSync(fd, current, length, current.length - length, length);
					if (!count) break;
					length += count;
				}
				if (length !== PAGE_BYTES || !pageSnapshot || !current.subarray(0, length).equals(pageSnapshot))
					throw unavailable();
			}
			check();
			let written = 0;
			while (written < bytes.length) {
				const count = writeSync(fd, bytes, written, bytes.length - written, written);
				if (!count) throw unavailable();
				written += count;
			}
			fsyncSync(fd);
			check();
			const named = read(ownerPath, PAGE_BYTES);
			if (!named || !pageIdentity || !same(named.fact, pageIdentity) || !named.bytes.equals(bytes)) throw unavailable();
			pageSnapshot = Buffer.from(bytes);
		} finally {
			if (fd !== undefined) closeSync(fd);
		}
	};
	const update = async () => {
		check();
		const marker = await base.ownershipMarker();
		check();
		if (marker) {
			const state = read(join(directory, marker), 128);
			if (!state) throw unavailable();
			page.marker = { name: marker, ...state.fact };
		}
		const trace = read(tracePath, MAX_TRACE_BYTES);
		if (trace) page.trace = trace.fact;
		else if (present(tracePath)) throw unavailable();
		savePage(false);
	};
	const protectedByCatalog = (record: OwnerPage, catalog: ProjectCleanupCatalogV1, own: boolean) => {
		const linked = catalog.sessions.find((lease) => lease.leaseId === record.leaseId);
		if (
			linked &&
			(linked.sessionId !== record.sessionId ||
				linked.identity.pid !== record.identity.pid ||
				linked.identity.birthId !== record.identity.birthId ||
				linked.identity.hostId !== record.identity.hostId ||
				linked.identity.nonce !== record.identity.nonce)
		)
			return true;
		if (record.sessionId === page.sessionId && !own) return true;
		if (
			catalog.sessions.some(
				(lease) =>
					lease.sessionId === record.sessionId &&
					(lease.state === "active" || lease.state === "ending") &&
					(!own || lease.leaseId !== authority.leaseId),
			)
		)
			return true;
		if (
			catalog.units.some(
				(unit) =>
					unit.sessionId === record.sessionId &&
					(!["disposed_retained", "shutdown_ready", "private_collected"].includes(unit.phase) ||
						catalog.transactions.some((tx) => tx.actions.some((action) => action.unitIds.includes(unit.childId)))),
			)
		)
			return true;
		return catalog.units.some(
			(unit) => unit.sessionId === record.sessionId && unit.pins.some((pin) => pin.expiresAt > now()),
		);
	};
	const matchesCapturedPage = (owner: { bytes: Buffer; fact: FileFact }, record: OwnerPage) =>
		disposed &&
		pageCreatedByThisSink &&
		pageIdentity !== undefined &&
		pageSnapshot !== undefined &&
		record.scopeId === scopeId &&
		record.sessionId === page.sessionId &&
		record.sourceId === sourceId &&
		record.leaseId === authority.leaseId &&
		same(owner.fact, pageIdentity) &&
		owner.bytes.equals(pageSnapshot) &&
		pageSnapshot.equals(serializedPage());
	const collect = async (ownClosed: boolean) => {
		const deadline = performance.now() + 250;
		const view = inventory();
		let probes = 0,
			removed = 0;
		await authority.withCatalog(async (catalog) => {
			check();
			const candidates = ownClosed
				? [`${key}.owner.json`]
				: view.names
						.filter((name) => /^[a-f0-9]{64}\.owner\.json$/.test(name))
						.sort()
						.slice(0, 64);
			for (const name of candidates) {
				if (removed >= 16 || performance.now() >= deadline) break;
				check();
				const candidateKey = name.slice(0, -".owner.json".length),
					path = join(directory, name),
					owner = read(path, PAGE_BYTES),
					record = owner && parsePage(owner.bytes, candidateKey);
				if (!owner || !record || !same(record.root, rootFact)) continue;
				const own = ownClosed && candidateKey === key && matchesCapturedPage(owner, record);
				if (ownClosed && !own) continue;
				if (protectedByCatalog(record, catalog, own)) continue;
				if (own && !record.trace) {
					const names = inventory().names;
					if (present(tracePath) || names.some((entry) => entry.startsWith(`${candidateKey}.jsonl.`))) continue;
					const current = read(path, PAGE_BYTES);
					if (
						!current ||
						!equals(current.fact, owner.fact) ||
						!current.bytes.equals(pageSnapshot as Buffer) ||
						!(pageSnapshot as Buffer).equals(serializedPage())
					)
						continue;
					if (applyCollection) {
						check();
						const latest = read(path, PAGE_BYTES);
						if (
							!latest ||
							!equals(latest.fact, owner.fact) ||
							!latest.bytes.equals(pageSnapshot as Buffer) ||
							!(pageSnapshot as Buffer).equals(serializedPage()) ||
							present(tracePath) ||
							inventory().names.some((entry) => entry.startsWith(`${candidateKey}.jsonl.`))
						)
							continue;
						unlinkSync(path);
						removed++;
					}
					continue;
				}
				if (!record.trace) continue;
				if (own && retentionSeconds !== 0) continue;
				if (!own) {
					if (record.identity.hostId !== authority.identity.hostId || probes >= 8) continue;
					probes++;
					let timer: ReturnType<typeof setTimeout> | undefined;
					const proof = await Promise.race([
						Promise.resolve().then(() => proveOwner(record.identity)),
						new Promise<"unknown">((resolve) => {
							timer = setTimeout(() => resolve("unknown"), Math.max(0, deadline - performance.now()));
						}),
					]).finally(() => {
						if (timer) clearTimeout(timer);
					});
					check();
					if (proof !== "dead" || performance.now() >= deadline) continue;
				}
				const target = join(directory, `${candidateKey}.jsonl`),
					trace = read(target, MAX_TRACE_BYTES);
				const currentTime = now();
				if (
					!trace ||
					!equals(trace.fact, record.trace) ||
					!Number.isFinite(trace.modifiedAt) ||
					!Number.isFinite(currentTime) ||
					currentTime < 0 ||
					trace.modifiedAt > currentTime ||
					(!own && currentTime - trace.modifiedAt < retentionSeconds * 1000)
				)
					continue;
				try {
					const lines = trace.bytes.toString("utf8");
					if (!lines.endsWith("\n")) continue;
					const rows = lines.trimEnd().split("\n");
					if (
						rows.length > 4096 ||
						rows.some((line) => parseCausalTraceRecord(JSON.parse(line)).sessionId !== record.sessionId)
					)
						continue;
				} catch {
					continue;
				}
				const names = inventory().names;
				if (names.some((entry) => entry.startsWith(`${candidateKey}.jsonl.`) && entry !== record.marker?.name))
					continue;
				const members: Array<{ path: string; fact: FileFact }> = [{ path: target, fact: trace.fact }];
				if (record.marker && present(join(directory, record.marker.name))) {
					const marker = read(join(directory, record.marker.name), 128);
					if (!marker || !equals(marker.fact, record.marker)) continue;
					members.push({ path: join(directory, record.marker.name), fact: marker.fact });
				}
				if (own && members.length !== 1) continue; // Actual original sink disposal must have removed its marker.
				members.push({ path, fact: owner.fact });
				if (removed + members.length > 16) break;
				if (
					members.some((member) => {
						const current = read(member.path, member.path === target ? MAX_TRACE_BYTES : PAGE_BYTES);
						return !current || !equals(current.fact, member.fact);
					})
				)
					continue;
				for (const member of members) {
					check();
					const current = read(member.path, member.path === target ? MAX_TRACE_BYTES : PAGE_BYTES);
					if (!current || !equals(current.fact, member.fact)) break;
					if (applyCollection) {
						unlinkSync(member.path);
						removed++;
					}
				}
			}
		});
	};
	const run = <T>(operation: () => Promise<T>): Promise<T> => {
		const next = serial.then(() =>
			withLock(async (usage) => {
				guard();
				permit = usage;
				try {
					ensure();
					return await operation();
				} finally {
					permit = undefined;
				}
			}),
		);
		serial = next.catch(() => undefined);
		return next;
	};
	return {
		prepare: () =>
			run(async () => {
				if (disposed) throw unavailable();
				if (!swept) {
					swept = true;
					try {
						await collect(false);
					} catch {
						/* Unknown catalog/owner/lock protects old data; append can still proceed within quota. */
					}
				}
				if (!prepared) {
					const size = inventory();
					if (size.bytes + PAGE_BYTES + 74 > maxProjectBytes || size.names.length + 5 > MAX_ENTRIES)
						throw unavailable();
					savePage(true);
				}
				const result = await base.prepare();
				prepared = true;
				await update();
				return result;
			}),
		append: (record, limits: CausalTraceStorageLimits) =>
			run(async () => {
				if (!prepared || disposed) throw unavailable();
				const result = await base.append(record, limits);
				await update();
				return result;
			}),
		flush: () =>
			run(async () => {
				await base.flush();
			}),
		dispose: () =>
			run(async () => {
				if (disposed) return;
				disposed = true;
				let markerStateKnown = false;
				try {
					const markerName = await base.ownershipMarker();
					if (markerName) {
						const marker = read(join(directory, markerName), 128);
						markerStateKnown = Boolean(
							marker && (!page.marker || (page.marker.name === markerName && equals(marker.fact, page.marker))),
						);
					} else {
						markerStateKnown = !inventory().names.some((name) => name.startsWith(`${key}.jsonl.`));
					}
				} catch {
					/* Unknown marker state cannot authorize page rollback or trace collection. */
				}
				await base.dispose();
				check();
				if (
					pageCreatedByThisSink &&
					markerStateKnown &&
					(!prepared || page.trace === undefined || retentionSeconds === 0)
				) {
					try {
						await collect(true);
					} catch {
						/* Unproved data remains protected. */
					}
				}
			}),
	};
}
