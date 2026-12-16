import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { ProjectCleanupService } from "../app/project-cleanup-service.js";
import type { SubagentRunStore } from "../app/run-registry.js";
import {
	type CleanupRunIndexBinding,
	type CleanupRuntimeUnitV1,
	hasCompleteNativeCleanupRunIndexReceipt,
	isSafeCleanupId,
	type ProjectCleanupCatalogV1,
} from "../domain/project-cleanup.js";
import type {
	NativeSessionController,
	NativeSessionLease,
	ProcessResourceLifecycle,
	ProcessResourceLifecycleContext,
} from "../domain/runtime-resource.js";
import { deriveTeamId } from "../domain/team.js";
import { ProjectCleanupHostAdapter } from "./cleanup-host.js";
import {
	type CleanupOwnershipAdapter,
	createCleanupOwnership,
	type ScopedCleanupIdentity,
} from "./cleanup-ownership.js";
import { createNativeReferencePublicationVerifier } from "./native-reference-publication.js";
import { type ReferencePublicationInput, teamsArtifactDir } from "./registry-host.js";
import type { NativeTraceAuthority } from "./trace-owned-host.js";
import { createWindowsCleanupMetadataStorage } from "./windows-cleanup-metadata.js";

/** Captured current-process observations, never reconstructed from persisted receipts. */
export interface NativeCleanupAuthority {
	readonly teamsRoot: string;
	readonly configCwd: string;
	readonly leaseId: string;
	assertCurrent(): void;
	readCatalog(): Readonly<ProjectCleanupCatalogV1>;
	proveResourceDisposed(unit: CleanupRuntimeUnitV1): "disposed" | "unknown";
}

export interface NativeCleanupMaintenance {
	seal(): Promise<void>;
	finalSessionEnd(): Promise<unknown>;
}

/** Exclusive native writer lifetime; optional cleanup maintenance stays bound to that same scope. */
export function createProjectSessionController(options: {
	configCwd: string;
	ownership?: CleanupOwnershipAdapter;
	runStore?: () => SubagentRunStore;
}): NativeSessionController & {
	readonly hostId: string | undefined;
	captureTraceAuthority(sessionId: string): NativeTraceAuthority;
	captureCleanupAuthority(sessionId: string): NativeCleanupAuthority;
	registerCleanupMaintenance(authority: NativeCleanupAuthority, maintenance: NativeCleanupMaintenance): () => void;
	assertReferencePublication(input: ReferencePublicationInput): void;
	captureReferencePublication(sessionId: string): (input: ReferencePublicationInput) => void;
	publicationFenceMode(sessionId: string): "full" | "legacy-collection-disabled";
} {
	const ownership = options.ownership ?? createCleanupOwnership();
	let identity: ScopedCleanupIdentity | undefined;
	let active:
		| {
				sessionId: string;
				lease: NativeSessionLease;
				traceAuthority: NativeTraceAuthority;
				cleanupAuthority: NativeCleanupAuthority;
				registerCleanupMaintenance: (maintenance: NativeCleanupMaintenance) => () => void;
				publication: (input: ReferencePublicationInput) => void;
				publicationMode: "full" | "legacy-collection-disabled";
		  }
		| undefined;
	let claiming = false;
	const windowsStorage =
		process.platform === "win32" ? createWindowsCleanupMetadataStorage(teamsArtifactDir(options.configCwd)) : undefined;
	const host = new ProjectCleanupHostAdapter({
		configCwd: options.configCwd,
		getLockIdentity: () => identity,
		proveLockOwner: (owner) => ownership.proveOwner(owner),
		...(windowsStorage
			? {
					assertMetadataWritable: () => windowsStorage.assertWritable(),
					withMetadataProof: (operation, paths) => windowsStorage.withProof(operation, paths),
					recordMetadataCreation: (path, stats) => windowsStorage.recordMetadataCreation(path, stats),
					isReparsePoint: (path, stats) => windowsStorage.isReparsePoint(path, stats),
				}
			: {}),
	});
	const service = new ProjectCleanupService({
		host,
		evidence: { proveSessionOwner: (lease) => ownership.proveOwner(lease.identity) },
	});
	return {
		get hostId() {
			return identity?.hostId;
		},
		captureTraceAuthority(sessionId) {
			if (!active || active.sessionId !== sessionId)
				throw new Error("Trace ownership requires the exact active native session.");
			active.lease.assertWritable();
			return active.traceAuthority;
		},
		captureCleanupAuthority(sessionId) {
			if (!active || active.sessionId !== sessionId)
				throw new Error("Cleanup observations require the exact active native session.");
			active.lease.assertWritable();
			return active.cleanupAuthority;
		},
		registerCleanupMaintenance(authority, maintenance) {
			if (!active || active.cleanupAuthority !== authority)
				throw new Error("Cleanup maintenance requires the exact active native session.");
			return active.registerCleanupMaintenance(maintenance);
		},
		assertWritable(writerId) {
			if (!active || writerId !== active.sessionId)
				throw new Error("Native writes require the matching exclusive project session controller.");
			active.lease.assertWritable();
		},
		captureReferencePublication(sessionId) {
			if (!active || active.sessionId !== sessionId)
				throw new Error("Publication requires the exact active native session.");
			active.lease.assertWritable();
			return active.publication;
		},
		assertReferencePublication(input) {
			const captured = active;
			if (!captured) throw new Error("Publication requires an active native session.");
			captured.publication(input);
		},
		publicationFenceMode(sessionId) {
			if (!active || active.sessionId !== sessionId)
				throw new Error("Publication status requires the exact active native session.");
			active.lease.assertWritable();
			return active.publicationMode;
		},
		async acquire(sessionId) {
			if (claiming || active)
				throw new Error("Previous project session controller is still owned; finish teardown first.");
			if (!sessionId || sessionId === "unknown-session")
				throw new Error("Native controller requires a known session ID.");
			claiming = true;
			try {
				identity = await ownership.getSelfIdentity();
				if (!identity) throw new Error("Scoped native controller identity is unavailable; shared recovery is fenced.");
				if (windowsStorage) {
					mkdirSync(host.root, { recursive: true, mode: 0o700 });
					await windowsStorage.prepare();
				}
				const leaseId = await service.registerSession({
					sessionId,
					teamId: deriveTeamId(sessionId),
					identity,
					exclusive: true,
				});
				const rootIdentity = lstatSync(host.root);
				const originalCatalog = await host.readCatalog();
				const originalRootId = originalCatalog.rootId;
				const fullPublicationHistory = originalCatalog.pathFenceHistoryComplete;
				const originalLease = originalCatalog.sessions.find(
					(row) => row.leaseId === leaseId && row.sessionId === sessionId,
				);
				if (!originalLease) throw new Error("Captured native lease is missing from its catalog.");
				const bindings = new Map<
					string,
					{
						context: Readonly<ProcessResourceLifecycleContext>;
						runIndex: CleanupRunIndexBinding;
					}
				>();
				const disposalWitnesses = new Map<
					string,
					{
						context: Readonly<ProcessResourceLifecycleContext>;
						receipt: unknown;
						retiredRunIds?: readonly string[];
					}
				>();
				const requireBinding = (
					context: ProcessResourceLifecycleContext,
				): { context: Readonly<ProcessResourceLifecycleContext>; runIndex: CleanupRunIndexBinding } => {
					lease.assertWritable();
					const captured = bindings.get(context.childId);
					if (
						!captured ||
						captured.context.runId !== context.runId ||
						captured.context.runDir !== context.runDir ||
						captured.context.sessionDir !== context.sessionDir ||
						captured.context.membershipId !== context.membershipId
					)
						throw new Error("Resource observation has no exact captured controller binding.");
					return captured;
				};
				const resourceLifecycle: ProcessResourceLifecycle = {
					async prepare(context) {
						lease.assertWritable();
						const sessions = resolve(teamsArtifactDir(options.configCwd), "sessions");
						const sessionDirId = basename(resolve(context.sessionDir));
						if (
							!isSafeCleanupId(context.childId) ||
							!isSafeCleanupId(sessionDirId) ||
							resolve(context.runDir) !== join(sessions, context.childId) ||
							dirname(resolve(context.sessionDir)) !== sessions
						)
							throw new Error("Resource paths must match the captured project sessions root.");
						if (bindings.has(context.childId)) throw new Error("Resource child identity is already bound.");
						const captured = Object.freeze({
							childId: context.childId,
							runId: context.runId,
							runDir: context.runDir,
							sessionDir: context.sessionDir,
							...(context.membershipId !== undefined ? { membershipId: context.membershipId } : {}),
						});
						const runIndex = Object.freeze({
							sessionId,
							teamId: deriveTeamId(sessionId),
							sessionDirId,
							...(captured.membershipId !== undefined ? { membershipId: captured.membershipId } : {}),
							originalRunId: captured.runId,
						});
						await service.registerUnit({
							leaseId,
							childId: captured.childId,
							teamId: runIndex.teamId,
							sessionDirId,
							runId: captured.runId,
							...(captured.membershipId !== undefined ? { membershipId: captured.membershipId } : {}),
						});
						bindings.set(captured.childId, { context: captured, runIndex });
					},
					async activate(context) {
						const { context: captured } = requireBinding(context);
						await service.markUnitActive(leaseId, captured.childId);
					},
					async observe(context, event) {
						const captured = requireBinding(context);
						if (event.kind === "run-index") {
							await service.addRun(leaseId, captured.context.childId, event.runId);
							return;
						}
						if (event.kind === "run-index-closed") {
							const producerProof = "producerProof" in event ? event.producerProof : undefined;
							if (
								producerProof !== undefined &&
								producerProof !== "child-quiesced-v1" &&
								producerProof !== "never-launched-v1"
							)
								throw new Error("Unknown native run-index producer provenance.");
							await service.recordRunIndexClosure(
								leaseId,
								captured.context.childId,
								captured.runIndex,
								event.closure,
								producerProof,
							);
							return;
						}
						const receipt = {
							runId: captured.context.runId,
							...(captured.context.membershipId !== undefined ? { membershipId: captured.context.membershipId } : {}),
						};
						const observed =
							event.kind === "never-launched"
								? { ...receipt, kind: "verified-never-launched" as const, observedAt: event.observedAt }
								: { ...receipt, kind: "verified-process-disposal" as const, verifiedAt: event.verifiedAt };
						if (observed.kind === "verified-never-launched")
							await service.recordNeverLaunched(leaseId, captured.context.childId, observed);
						else await service.recordDisposal(leaseId, captured.context.childId, observed);
						await service.retainDisposedUnit(leaseId, captured.context.childId);
						lease.assertWritable();
						disposalWitnesses.set(captured.context.childId, { context: captured.context, receipt: observed });
					},
				};
				let released = false;
				let ending = false;
				let closing: Promise<void> | undefined;
				let maintenanceSlot:
					| {
							receiver: NativeCleanupMaintenance;
							seal: NativeCleanupMaintenance["seal"];
							final: NativeCleanupMaintenance["finalSessionEnd"];
					  }
					| undefined;
				const registerCleanupMaintenance = (maintenance: NativeCleanupMaintenance): (() => void) => {
					lease.assertWritable();
					if (
						maintenanceSlot ||
						typeof maintenance.seal !== "function" ||
						typeof maintenance.finalSessionEnd !== "function"
					)
						throw new Error("Cleanup maintenance must be registered once with both lifetime callbacks.");
					const captured = { receiver: maintenance, seal: maintenance.seal, final: maintenance.finalSessionEnd };
					maintenanceSlot = captured;
					return () => {
						if (!ending && maintenanceSlot === captured) maintenanceSlot = undefined;
					};
				};
				const assertCurrentRoot = (): void => {
					if (released || active?.lease !== lease) throw new Error("Project session controller has been released.");
					const currentRoot = lstatSync(host.root);
					if (
						!currentRoot.isDirectory() ||
						currentRoot.isSymbolicLink() ||
						currentRoot.dev !== rootIdentity.dev ||
						currentRoot.ino !== rootIdentity.ino
					)
						throw new Error("Project session controller root identity changed; writes are fenced.");
					// Both adapters must stay bound to the same canonical project data root.
					if (resolve(realpathSync(teamsArtifactDir(options.configCwd))) !== resolve(host.root))
						throw new Error("Project session controller root changed; writes are fenced.");
				};
				const lease: NativeSessionLease = {
					resourceLifecycle,
					...(options.runStore
						? {
								retirement: {
									async retire(requests, taskScopeKnown, commit) {
										lease.assertWritable();
										return host.transact((catalog) => {
											lease.assertWritable();
											const retired: string[] = [];
											const protectedRuns: Array<{ runId: string; reason: string }> = [];
											if (new Set(requests.map((request) => request.runId)).size !== requests.length)
												throw new Error("Retirement request has ambiguous run IDs.");
											const byId = new Map(requests.map((request) => [request.runId, request]));
											const ownersPerRun = new Map<string, number>();
											for (const unit of catalog.units)
												for (const id of unit.runIds) ownersPerRun.set(id, (ownersPerRun.get(id) ?? 0) + 1);
											const handled = new Set<string>();
											for (const unit of catalog.units.filter(
												(unit) => unit.leaseId === leaseId && unit.runIds.some((id) => byId.has(id)),
											)) {
												const members = unit.runIds.map((id) => byId.get(id));
												let reason: string | undefined;
												if (!taskScopeKnown) reason = "task-reference-scope-unknown";
												else if (
													unit.phase !== "disposed_retained" ||
													(!unit.disposalReceipt && !unit.neverLaunchedReceipt)
												)
													reason = "process-disposal-unverified";
												else if (unit.pins.some((pin) => pin.expiresAt > Date.now()))
													reason = "private-artifact-pinned";
												else if (members.some((member) => !member)) reason = "native-run-index-not-fully-owned";
												else
													for (const member of members) {
														if (!member) continue;
														if (
															member.membershipId !== unit.membershipId ||
															member.owner.kind !== "conversation" ||
															ownersPerRun.get(member.runId) !== 1
														)
															reason = "run-ownership-unknown";
														else if (member.owner.kind === "conversation" && member.owner.sessionId !== sessionId)
															reason = "actual-owner-reference-scope-unknown";
														else if (member.worktreeProtected) reason = "worktree-remains-protected";
														else if (!member.output) reason = "full-output-handoff-unknown";
														else if (
															member.output &&
															(member.output.runId !== member.runId ||
																member.output.sessionId !== sessionId ||
																member.output.teamId !== deriveTeamId(sessionId))
														)
															reason = "output-handoff-identity-mismatch";
														if (reason) break;
													}
												const ids = unit.runIds.filter((id) => byId.has(id));
												for (const id of ids) handled.add(id);
												if (reason) {
													for (const id of ids) protectedRuns.push({ runId: id, reason });
													continue;
												}
												commit(ids);
												const witness = disposalWitnesses.get(unit.childId);
												if (witness) witness.retiredRunIds = Object.freeze([...ids].sort());
												bindings.delete(unit.childId);
												retired.push(...ids);
											}
											for (const request of requests)
												if (!handled.has(request.runId))
													protectedRuns.push({ runId: request.runId, reason: "runtime-unit-unknown" });
											return { value: { retired, protected: protectedRuns } };
										});
									},
								},
							}
						: {}),
					assertWritable() {
						if (ending) throw new Error("Project session controller has been released.");
						assertCurrentRoot();
					},
					async reconcile() {
						lease.assertWritable();
						const catalog = await host.readCatalog();
						lease.assertWritable();
						if (
							catalog.transactions.length > 0 ||
							catalog.units.some(
								(unit) =>
									unit.sessionId === sessionId &&
									unit.leaseId !== leaseId &&
									(unit.phase === "active" ||
										unit.phase === "provisioning" ||
										unit.phase === "collecting" ||
										unit.phase === "recovery"),
							)
						)
							throw new Error("Prior runtime resources require reconciliation; native admission remains fenced.");
					},
					async close() {
						if (released) return;
						if (closing) return closing;
						ending = true;
						const maintenance = maintenanceSlot;
						const operation = (async () => {
							// Publish the closing promise before invoking a reentrant native callback.
							await Promise.resolve();
							let drained = true;
							try {
								await maintenance?.seal.call(maintenance.receiver);
							} catch {
								drained = false;
								console.warn("[pi-teams] Cleanup maintenance deferred; data remains protected.");
							}
							const catalog = await host.readCatalog();
							for (const unit of catalog.units.filter((unit) => unit.leaseId === leaseId)) {
								if (
									unit.phase === "disposed_retained" ||
									unit.phase === "shutdown_ready" ||
									unit.phase === "private_collected"
								)
									continue;
								await service.retainDisposedUnit(leaseId, unit.childId);
							}
							await service.beginSessionEnding(leaseId);
							if (drained && maintenance) {
								try {
									await maintenance.final.call(maintenance.receiver);
								} catch {
									console.warn("[pi-teams] Final cleanup audit deferred; data remains protected.");
								}
							}
							// Core ending still refuses unresolved collection/recovery, regardless of diagnostics.
							await service.endSession(leaseId);
							released = true;
							bindings.clear();
							disposalWitnesses.clear();
							maintenanceSlot = undefined;
							if (active?.lease === lease) active = undefined;
						})();
						closing = operation;
						try {
							await operation;
						} finally {
							if (closing === operation) closing = undefined;
						}
					},
				};
				const cleanupAuthority: NativeCleanupAuthority = Object.freeze({
					teamsRoot: host.root,
					configCwd: resolve(options.configCwd),
					leaseId,
					assertCurrent() {
						assertCurrentRoot();
						const catalog = host.readCatalogSnapshotSync();
						const row = catalog.sessions.find((entry) => entry.leaseId === leaseId);
						if (
							catalog.rootId !== originalRootId ||
							!row ||
							row.state === "ended" ||
							!isDeepStrictEqual({ ...row, state: originalLease.state }, originalLease)
						)
							throw new Error("Cleanup observation scope changed.");
					},
					readCatalog() {
						cleanupAuthority.assertCurrent();
						return host.readCatalogSnapshotSync();
					},
					proveResourceDisposed(unit: CleanupRuntimeUnitV1) {
						cleanupAuthority.assertCurrent();
						const witness = disposalWitnesses.get(unit.childId);
						const current = host.readCatalogSnapshotSync().units.find((row) => row.childId === unit.childId);
						if (
							!witness?.retiredRunIds ||
							!isDeepStrictEqual(current, unit) ||
							!hasCompleteNativeCleanupRunIndexReceipt(unit) ||
							unit.leaseId !== leaseId ||
							unit.sessionId !== sessionId ||
							unit.teamId !== deriveTeamId(sessionId) ||
							unit.sessionDirId !== basename(resolve(witness.context.sessionDir)) ||
							unit.membershipId !== witness.context.membershipId ||
							!isDeepStrictEqual([...unit.runIds].sort(), witness.retiredRunIds) ||
							!isDeepStrictEqual(unit.disposalReceipt ?? unit.neverLaunchedReceipt, witness.receipt)
						)
							return "unknown";
						return "disposed";
					},
				});

				const traceAuthority: NativeTraceAuthority = {
					leaseId,
					identity: Object.freeze({ ...identity }),
					async withCatalog(operation) {
						lease.assertWritable();
						const held = await host.acquireLock();
						try {
							lease.assertWritable();
							const catalog = await host.readCatalog();
							lease.assertWritable();
							if (
								!catalog.sessions.some(
									(row) =>
										row.leaseId === leaseId &&
										row.sessionId === sessionId &&
										row.state !== "ended" &&
										row.identity.pid === traceAuthority.identity.pid &&
										row.identity.birthId === traceAuthority.identity.birthId &&
										row.identity.hostId === traceAuthority.identity.hostId &&
										row.identity.nonce === traceAuthority.identity.nonce,
								)
							)
								throw new Error("Trace retention requires its exact present catalog lease.");
							return await operation(catalog);
						} finally {
							await host.releaseLock(held);
						}
					},
				};
				let verifier: ((input: ReferencePublicationInput) => void) | undefined;
				const publication = (input: ReferencePublicationInput): void => {
					lease.assertWritable();
					if (input.writerId !== sessionId) throw new Error("Publication has no matching native writer.");
					if (!fullPublicationHistory) {
						// Legacy work remains operational; canonical history cannot be upgraded and collection stays unavailable.
						const current = host.readCatalogSnapshotSync();
						if (
							current.rootId !== originalRootId ||
							current.pathFenceHistoryComplete ||
							!isDeepStrictEqual(
								current.sessions.find((row) => row.leaseId === leaseId),
								originalLease,
							)
						)
							throw new Error("Legacy publication scope changed; collection remains unavailable.");
						return;
					}
					verifier ??= createNativeReferencePublicationVerifier({
						teamsRoot: host.root,
						sessionId,
						leaseId,
						leaseIdentity: originalLease,
						assertWritable: () => lease.assertWritable(),
						readCatalog: () => host.readCatalogSnapshotSync(),
					});
					verifier(input);
				};
				active = {
					sessionId,
					lease,
					traceAuthority,
					cleanupAuthority,
					registerCleanupMaintenance,
					publication,
					publicationMode: fullPublicationHistory ? "full" : "legacy-collection-disabled",
				};
				return lease;
			} finally {
				claiming = false;
			}
		},
	};
}
