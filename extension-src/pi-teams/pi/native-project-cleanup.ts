// Per-SDK native consumer for the accepted cleanup core. Construction captures
// original scope callbacks; production collection remains disabled by default.

import { isDeepStrictEqual } from "node:util";
import type { ProjectCleanupHost, ProjectCleanupTransactionResult } from "../app/project-cleanup-service.js";
import { ProjectCleanupService } from "../app/project-cleanup-service.js";
import type {
	CleanupMode,
	CleanupReportV1,
	CleanupRequest,
	CleanupRuntimeUnitV1,
	CleanupTarget,
	ProjectCleanupCatalogV1,
} from "../domain/project-cleanup.js";
import {
	hasCompleteNativeCleanupRunIndexReceipt,
	isCleanupHostIdentity,
	isSafeCleanupId,
} from "../domain/project-cleanup.js";
import { ProjectCleanupHostAdapter } from "./cleanup-host.js";
import type { CleanupOwnershipAdapter } from "./cleanup-ownership.js";
import { createNativeCleanupReferenceReader } from "./native-cleanup-references.js";
import type { NativeCleanupAuthority } from "./project-session-controller.js";
import { withRunStoreLock } from "./run-store-lock.js";
import type { NativeTraceAuthority } from "./trace-owned-host.js";
import { createWindowsCleanupMetadataStorage } from "./windows-cleanup-metadata.js";

const MAX_PENDING_MAINTENANCE = 32;

/** An exact callback and its original receiver; missing callbacks fail closed in the reader. */
export interface NativeCleanupSyncSource<Args extends unknown[] = []> {
	readonly callback?: (...args: Args) => unknown;
	readonly receiver: unknown;
}

export interface NativeProjectCleanupOptions {
	/** Captured from the original SDK lease; never reacquire through a controller. */
	readonly cleanupAuthority: NativeCleanupAuthority;
	/** Captured from the same SDK; its immutable identity is used for cleanup locks. */
	readonly traceAuthority: NativeTraceAuthority;
	/** Original owner adapter; proveOwner is captured with this exact receiver. */
	readonly ownership: CleanupOwnershipAdapter;
	/** Must be the raw store snapshot, never a filtered manager/list projection. */
	readonly readRunStoreSnapshot: NativeCleanupSyncSource;
	/** Must be the original manager's captured private-inventory getter. */
	readonly readRuntimeInventory: NativeCleanupSyncSource;
	/** Must be the original workflow host's synchronous immutable-output reader. */
	readonly readWorkflowSync: NativeCleanupSyncSource<[string]>;
	/**
	 * Additional native-wiring assertion for fixture apply. Successful invocation
	 * is trusted caller code, not inferred from its presence or a returned boolean.
	 * Native callers must prove every task/reference publisher is actually fenced.
	 */
	readonly assertNativePublisherCoverage?: NativeCleanupSyncSource;
	/** Explicit temporary-fixture opt-in only. Native/production callers must omit or pass false. */
	readonly applyCollection?: boolean;
}

export interface NativeCleanupReadinessResult {
	readonly ready: readonly string[];
	readonly protected: readonly { childId: string; reason: string }[];
}

export interface NativeProjectCleanupService {
	prepareShutdownReady(target?: CleanupTarget): Promise<NativeCleanupReadinessResult>;
	collect(request: CleanupRequest): Promise<CleanupReportV1>;
	/** Fences new requests synchronously and drains accepted work before resolving. */
	seal(): Promise<void>;
	/** One fixed-scope ending audit, after the caller begins ending and before it ends the SDK lease. */
	finalSessionEnd(options?: { mode?: CleanupMode }): Promise<CleanupReportV1>;
}

function rejectThenable(value: unknown, message: string): never {
	if ((typeof value === "object" && value !== null) || typeof value === "function") {
		try {
			const then = Reflect.get(value, "then");
			if (typeof then === "function") void Promise.resolve(value).catch(() => undefined);
		} catch {
			void Promise.reject(value).catch(() => undefined);
		}
	}
	throw new Error(message);
}

function isThenable(value: unknown): boolean {
	if ((typeof value !== "object" || value === null) && typeof value !== "function") return false;
	try {
		return typeof Reflect.get(value, "then") === "function";
	} catch {
		return true;
	}
}

function captureZeroArg(source: NativeCleanupSyncSource | undefined): (() => unknown) | undefined {
	const callback = source?.callback;
	if (typeof callback !== "function") return undefined;
	const receiver = source?.receiver;
	return () => callback.call(receiver);
}

function captureRunIdReader(
	source: NativeCleanupSyncSource<[string]> | undefined,
): ((runId: string) => unknown) | undefined {
	const callback = source?.callback;
	if (typeof callback !== "function") return undefined;
	const receiver = source?.receiver;
	return (runId) => callback.call(receiver, runId);
}

function scopedTarget(
	target: CleanupTarget | undefined,
	leaseId: string,
	sessionId: string,
	teamId: string,
): CleanupTarget {
	if (target !== undefined && (typeof target !== "object" || target === null || Array.isArray(target)))
		throw new TypeError("Native cleanup target must be a plain scoped target.");
	const value = target ?? {};
	if (Object.keys(value).some((key) => !["leaseId", "teamId", "sessionId", "membershipId", "childIds"].includes(key)))
		throw new TypeError("Native cleanup target contains an unsupported field.");
	if (
		(value.leaseId !== undefined && value.leaseId !== leaseId) ||
		(value.sessionId !== undefined && value.sessionId !== sessionId) ||
		(value.teamId !== undefined && value.teamId !== teamId)
	)
		throw new Error("Native cleanup target does not match the captured lease.");
	if (value.membershipId !== undefined && !isSafeCleanupId(value.membershipId))
		throw new TypeError("Native cleanup membership target is invalid.");
	if (
		value.childIds !== undefined &&
		(!Array.isArray(value.childIds) ||
			value.childIds.length === 0 ||
			value.childIds.length > 64 ||
			!value.childIds.every(isSafeCleanupId) ||
			new Set(value.childIds).size !== value.childIds.length)
	)
		throw new TypeError("Native cleanup child target is invalid.");
	return {
		leaseId,
		sessionId,
		teamId,
		...(value.membershipId !== undefined ? { membershipId: value.membershipId } : {}),
		...(value.childIds !== undefined ? { childIds: [...value.childIds] } : {}),
	};
}

function captureRequest(request: CleanupRequest, leaseId: string, sessionId: string, teamId: string): CleanupRequest {
	if (typeof request !== "object" || request === null || Array.isArray(request))
		throw new TypeError("Native cleanup request must be an object.");
	// Read-only startup diagnostics may enumerate old project units. Resource
	// authority is still original-scope-only; this never permits foreign apply.
	if (request.trigger === "project_start" && request.mode === "dry-run" && request.target === undefined)
		return { trigger: "project_start", mode: "dry-run" };

	const target = scopedTarget(request.target, leaseId, sessionId, teamId);
	return {
		trigger: request.trigger,
		mode: request.mode,
		target,
		...(request.confirmPlanId !== undefined ? { confirmPlanId: request.confirmPlanId } : {}),
	};
}

function guardHost(host: ProjectCleanupHost, assertCurrent: () => void): ProjectCleanupHost {
	const run = async <T>(operation: () => Promise<T>): Promise<T> => {
		assertCurrent();
		const result = await operation();
		assertCurrent();
		return result;
	};
	const mutation =
		<T>(operation: (catalog: ProjectCleanupCatalogV1) => ProjectCleanupTransactionResult<T>) =>
		(catalog: ProjectCleanupCatalogV1): ProjectCleanupTransactionResult<T> => {
			assertCurrent();
			const result = operation(catalog);
			if (isThenable(result)) rejectThenable(result, "Native cleanup catalog mutations must be synchronous.");
			assertCurrent();
			return result;
		};
	// Bind ONLY the public port once. Recursive filesystem helpers keep their
	// original receiver; adapter await/side-effect boundaries assert native scope.
	const read = host.readCatalog.bind(host);
	const transact = host.transact.bind(host);
	const claim = host.transactFencedClaim?.bind(host);
	const scan = host.scanLegacy.bind(host);
	const inspect = host.inspectDirectory.bind(host);
	const artifact = host.inspectArtifact.bind(host);
	const execute = host.executeAction.bind(host);
	return {
		root: host.root,
		readCatalog: () => run(read),
		transact: (operation) => run(() => transact(mutation(operation))),
		...(claim
			? {
					transactFencedClaim: <T>(
						operation: (catalog: ProjectCleanupCatalogV1) => ProjectCleanupTransactionResult<T>,
					) => run(() => claim(mutation(operation))),
				}
			: {}),
		scanLegacy: (paths, limit) => run(() => scan(paths, limit)),
		inspectDirectory: (ref) => run(() => inspect(ref)),
		inspectArtifact: (unit, path) => run(() => artifact(unit, path)),
		executeAction: (transaction, action) => run(() => execute(transaction, action)),
	};
}

/**
 * Compose one maintenance service around an original native lease. This does
 * not register/end leases, create history, invoke providers, or enable GC by
 * default. Every source method/receiver and lock identity is captured once.
 */
export function createNativeProjectCleanup(options: NativeProjectCleanupOptions): NativeProjectCleanupService {
	const authority = options.cleanupAuthority;
	const traceAuthority = options.traceAuthority;
	const ownership = options.ownership;
	const originalRoot = authority.teamsRoot;
	const originalConfigCwd = authority.configCwd;
	const originalLeaseId = authority.leaseId;
	const originalTraceLeaseId = traceAuthority.leaseId;
	const authorityReceiver = authority;
	const assertCurrentCallback = authority.assertCurrent;
	const readCatalogCallback = authority.readCatalog;
	const proveResourceDisposedCallback = authority.proveResourceDisposed;
	const proveOwnerCallback = ownership.proveOwner;
	const ownerReceiver = ownership;
	const originalIdentity = Object.freeze({ ...traceAuthority.identity });
	const traceIdentityCopy = Object.freeze({ ...originalIdentity });
	const applyCollection = options.applyCollection === true;

	if (
		!originalRoot ||
		!originalConfigCwd ||
		!originalLeaseId ||
		originalTraceLeaseId !== originalLeaseId ||
		!isCleanupHostIdentity(traceIdentityCopy) ||
		typeof assertCurrentCallback !== "function" ||
		typeof readCatalogCallback !== "function" ||
		typeof proveResourceDisposedCallback !== "function" ||
		typeof proveOwnerCallback !== "function"
	)
		throw new Error("Native project cleanup requires exact captured scope and authority callbacks.");

	const assertCurrent = (): void => {
		const result: unknown = assertCurrentCallback.call(authorityReceiver);
		if (isThenable(result)) rejectThenable(result, "Captured cleanup scope assertion must be synchronous.");
	};
	const readAuthorityCatalog = (): Readonly<ProjectCleanupCatalogV1> => {
		assertCurrent();
		const value: unknown = readCatalogCallback.call(authorityReceiver);
		if (isThenable(value)) rejectThenable(value, "Captured cleanup catalog reader must be synchronous.");
		assertCurrent();
		return value as Readonly<ProjectCleanupCatalogV1>;
	};
	const initialCatalog = readAuthorityCatalog();
	const originalLease = initialCatalog.sessions.find((lease) => lease.leaseId === originalLeaseId);
	if (originalLease?.state !== "active" || !isDeepStrictEqual(originalLease.identity, traceIdentityCopy))
		throw new Error("Cleanup and trace authorities do not identify the same original active SDK lease.");
	const originalLeaseSnapshot = structuredClone(originalLease);
	const originalRootId = initialCatalog.rootId;
	const originalSessionId = originalLease.sessionId;
	const originalTeamId = originalLease.teamId;
	const proveCapturedResourceDisposed = (unit: CleanupRuntimeUnitV1): "disposed" | "unknown" => {
		assertCurrent();
		const proof = proveResourceDisposedCallback.call(authorityReceiver, unit);
		if (isThenable(proof)) rejectThenable(proof, "Captured resource witness must be synchronous.");
		assertCurrent();
		return proof;
	};

	const readCapturedCatalog = (): Readonly<ProjectCleanupCatalogV1> => {
		const catalog = readAuthorityCatalog();
		const current = catalog.sessions.find((lease) => lease.leaseId === originalLeaseId);
		if (
			catalog.rootId !== originalRootId ||
			!current ||
			current.state === "ended" ||
			!isDeepStrictEqual({ ...current, state: originalLeaseSnapshot.state }, originalLeaseSnapshot)
		)
			throw new Error("Captured native cleanup lease changed.");
		return catalog;
	};
	const assertLeaseState = (allowed: readonly ("active" | "ending")[]): Readonly<ProjectCleanupCatalogV1> => {
		const catalog = readCapturedCatalog();
		const lease = catalog.sessions.find((row) => row.leaseId === originalLeaseId);
		if (!lease || !allowed.includes(lease.state as "active" | "ending"))
			throw new Error("Captured native cleanup lease is not in the required lifecycle state.");
		return catalog;
	};

	const windowsStorage = process.platform === "win32" ? createWindowsCleanupMetadataStorage(originalRoot) : undefined;
	const hostAdapter = new ProjectCleanupHostAdapter({
		configCwd: originalConfigCwd,
		assertCurrent,
		...(windowsStorage
			? {
					assertMetadataWritable: () => windowsStorage.assertWritable(),
					withMetadataProof: (operation, paths) => windowsStorage.withProof(operation, paths),
					recordMetadataCreation: (path, stats) => windowsStorage.recordMetadataCreation(path, stats),
					isReparsePoint: (path, stats) => windowsStorage.isReparsePoint(path, stats),
				}
			: {}),
		getLockIdentity() {
			assertCurrent();
			return traceIdentityCopy;
		},
		async proveLockOwner(identity) {
			assertCurrent();
			const proof = await proveOwnerCallback.call(ownerReceiver, identity);
			assertCurrent();
			return proof;
		},
	});
	if (hostAdapter.root !== originalRoot) throw new Error("Cleanup host resolved outside the captured teams root.");
	windowsStorage?.captureExisting();
	const guardedHost = guardHost(hostAdapter, assertCurrent);

	const readRunStoreSnapshot = captureZeroArg(options.readRunStoreSnapshot);
	const readRuntimeInventory = captureZeroArg(options.readRuntimeInventory);
	const readWorkflowSync = captureRunIdReader(options.readWorkflowSync);
	const readReferencesSync = createNativeCleanupReferenceReader({
		teamsRoot: originalRoot,
		configCwd: originalConfigCwd,
		assertCurrent,
		readCatalog: readAuthorityCatalog,
		...(readRunStoreSnapshot ? { readRunStoreSnapshot } : {}),
		...(readRuntimeInventory ? { readRuntimeInventory } : {}),
		...(readWorkflowSync ? { readWorkflowSync } : {}),
	});
	const service = new ProjectCleanupService({
		host: guardedHost,
		evidence: {
			async proveSessionOwner(lease) {
				assertCurrent();
				const proof = await proveOwnerCallback.call(ownerReceiver, lease.identity);
				assertCurrent();
				return proof;
			},
			async proveResourceDisposed(unit) {
				return proveCapturedResourceDisposed(unit);
			},
			async readReferences(unit) {
				assertCurrent();
				const evidence = withRunStoreLock(originalRoot, () => {
					assertCurrent();
					const value = readReferencesSync(unit);
					assertCurrent();
					return value;
				});
				assertCurrent();
				return evidence;
			},
			readReferencesSync(unit) {
				// ProjectCleanupService calls this inside transactFencedClaim's existing run-store gate.
				// Do not reacquire that gate here.
				assertCurrent();
				const evidence = readReferencesSync(unit);
				assertCurrent();
				return evidence;
			},
		},
	});

	const coverageCallback = options.assertNativePublisherCoverage?.callback;
	const coverageReceiver = options.assertNativePublisherCoverage?.receiver;
	const assertPublisherCoverage = (): void => {
		assertCurrent();
		if (typeof coverageCallback !== "function")
			throw new Error("Apply requires an explicit native publisher-coverage assertion.");
		const result: unknown = coverageCallback.call(coverageReceiver);
		if (isThenable(result)) rejectThenable(result, "Native publisher-coverage assertion must be synchronous.");
		if (result !== undefined)
			throw new Error("Native publisher-coverage assertion must assert by throwing, not by returning a scalar.");
		assertCurrent();
	};

	let accepting = true;
	let pending = 0;
	let queueTail: Promise<void> = Promise.resolve();
	let sealPromise: Promise<void> | undefined;
	let sealDrained = false;
	let firstMaintenanceFailure: unknown;
	let maintenanceFailed = false;
	let finalSessionEndStarted = false;
	let finalSessionEndFinished = false;

	const enqueue = <T>(operation: () => Promise<T> | T): Promise<T> => {
		if (!accepting) return Promise.reject(new Error("Native cleanup service is sealed."));
		if (pending >= MAX_PENDING_MAINTENANCE)
			return Promise.reject(new Error("Native cleanup maintenance queue is full."));
		pending++;
		const result = queueTail.then(operation);
		queueTail = result.then(
			() => {
				pending--;
			},
			(error: unknown) => {
				pending--;
				if (!maintenanceFailed) {
					maintenanceFailed = true;
					firstMaintenanceFailure = error;
				}
			},
		);
		return result;
	};

	const prepareShutdownReady = (target?: CleanupTarget): Promise<NativeCleanupReadinessResult> => {
		let selected: CleanupTarget;
		try {
			selected = scopedTarget(target, originalLeaseId, originalSessionId, originalTeamId);
		} catch (error) {
			return Promise.reject(error);
		}
		return enqueue(async () => {
			const catalog = assertLeaseState(["active"]);
			const candidates = catalog.units.filter(
				(unit) =>
					unit.leaseId === originalLeaseId &&
					(selected.membershipId === undefined || unit.membershipId === selected.membershipId) &&
					(selected.childIds === undefined || selected.childIds.includes(unit.childId)),
			);
			const ready: string[] = [];
			const protectedUnits: Array<{ childId: string; reason: string }> = [];
			for (const snapshot of candidates) {
				assertLeaseState(["active"]);
				const currentCatalog = readCapturedCatalog();
				const unit = currentCatalog.units.find((candidate) => candidate.childId === snapshot.childId);
				if (!unit || !isDeepStrictEqual(unit, snapshot)) {
					protectedUnits.push({ childId: snapshot.childId, reason: "unit-changed" });
					continue;
				}
				if (!hasCompleteNativeCleanupRunIndexReceipt(unit)) {
					protectedUnits.push({ childId: unit.childId, reason: "native-run-index-incomplete" });
					continue;
				}
				if (proveCapturedResourceDisposed(unit) !== "disposed") {
					protectedUnits.push({ childId: unit.childId, reason: "original-resource-or-retirement-witness-unknown" });
					continue;
				}
				if (unit.phase === "shutdown_ready") {
					ready.push(unit.childId);
					continue;
				}
				if (unit.phase !== "disposed_retained" && unit.phase !== "private_collected") {
					protectedUnits.push({ childId: unit.childId, reason: "unit-not-disposed-retained" });
					continue;
				}
				await service.markShutdownReady(originalLeaseId, unit.childId);
				assertLeaseState(["active"]);
				const after = readCapturedCatalog().units.find((candidate) => candidate.childId === unit.childId);
				if (
					after &&
					hasCompleteNativeCleanupRunIndexReceipt(after) &&
					proveCapturedResourceDisposed(after) === "disposed" &&
					after.phase === "shutdown_ready"
				)
					ready.push(after.childId);
				else protectedUnits.push({ childId: unit.childId, reason: "fresh-witness-changed-during-readiness" });
			}
			return { ready, protected: protectedUnits };
		});
	};

	const collect = (request: CleanupRequest): Promise<CleanupReportV1> => {
		let captured: CleanupRequest;
		try {
			captured = captureRequest(request, originalLeaseId, originalSessionId, originalTeamId);
		} catch (error) {
			return Promise.reject(error);
		}
		return enqueue(async () => {
			if (captured.mode === "apply") {
				if (!applyCollection) throw new Error("Native cleanup apply is disabled for this service scope.");
				assertPublisherCoverage();
				assertLeaseState(["active"]);
			} else assertLeaseState(["active", "ending"]);
			return service.collect(captured);
		});
	};

	const seal = (): Promise<void> => {
		if (sealPromise) return sealPromise;
		accepting = false;
		sealPromise = queueTail.then(() => {
			sealDrained = true;
			if (maintenanceFailed) throw firstMaintenanceFailure;
		});
		return sealPromise;
	};

	const finalSessionEnd = (options: { mode?: CleanupMode } = {}): Promise<CleanupReportV1> => {
		let mode: CleanupMode;
		try {
			if (options === null || typeof options !== "object" || Array.isArray(options))
				throw new TypeError("Final native cleanup options must be an object.");
			if (Object.keys(options).some((key) => key !== "mode"))
				throw new TypeError("Final native cleanup accepts only a mode; target and trigger are fixed.");
			mode = options.mode ?? "dry-run";
		} catch (error) {
			return Promise.reject(error);
		}
		if (accepting || !sealDrained)
			return Promise.reject(new Error("Final native session-end maintenance requires a sealed, drained scope."));
		if (finalSessionEndStarted || finalSessionEndFinished)
			return Promise.reject(new Error("Final native session-end maintenance has already been invoked."));
		try {
			assertLeaseState(["ending"]);
		} catch (error) {
			return Promise.reject(error);
		}
		finalSessionEndStarted = true;
		return (async () => {
			try {
				assertLeaseState(["ending"]);
				if (mode === "apply") {
					if (!applyCollection) throw new Error("Native cleanup apply is disabled for this service scope.");
					assertPublisherCoverage();
				}
				return await service.collect({
					trigger: "session_end",
					mode,
					target: { leaseId: originalLeaseId, sessionId: originalSessionId, teamId: originalTeamId },
				});
			} finally {
				finalSessionEndFinished = true;
			}
		})();
	};

	return { prepareShutdownReady, collect, seal, finalSessionEnd };
}
