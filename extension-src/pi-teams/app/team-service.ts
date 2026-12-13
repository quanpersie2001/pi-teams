import type { SessionCausalTrace } from "./session-causal-trace.js";
// TeamService — session-scoped team lifecycle (ADR 0007 §2, roadmap T2).
//
// App-layer orchestration over an injected TeamStore port; the fs-backed
// store lives in pi/teams-host.ts. The roster is coordination metadata, not a
// receipt: a corrupt roster warns and re-creates (mailboxes/boards/history on
// disk are untouched), unlike registry rows which are never rewritten.

import { randomBytes } from "node:crypto";
import { deriveTeamId, ensureMemberIdentity, type TeamRoster, upsertMember } from "../domain/team.js";
import { withMailboxMutationLock } from "./mailbox-lock.js";

export class TeamRosterReadError extends Error {
	constructor(
		readonly kind: "malformed" | "unsupported-version",
		message: string,
		options?: ErrorOptions,
	) {
		super(message, options);
		this.name = "TeamRosterReadError";
	}
}

/** Durable roster adapter; implementations write atomically with owner-only permissions. */
export interface TeamStore {
	/** Team directory (`.pi/teams/t/<team-id>/`); needed by later mailbox/board wiring. */
	readonly teamDir: string;
	readRoster(): TeamRoster | undefined;
	writeRoster(roster: TeamRoster): void;
}

export type PendingMailboxDiscardReason = "release" | "shutdown" | "fresh" | "context-reset";

export interface TeamServiceOptions {
	causalTrace?: SessionCausalTrace;
	sessionId: string;
	store: TeamStore;
	now?: () => number;
	warn?: (message: string) => void;
	discardPending?: (name: string, reason?: PendingMailboxDiscardReason) => void | Promise<void>;
}

export class TeamService {
	private roster: TeamRoster | undefined;
	private readonly causalTrace: SessionCausalTrace | undefined;
	private readonly sessionId: string;
	private readonly store: TeamStore;
	private readonly now: () => number;
	private readonly warn: (message: string) => void;
	private readonly discardPendingCallback:
		| ((name: string, reason?: PendingMailboxDiscardReason) => void | Promise<void>)
		| undefined;

	constructor(options: TeamServiceOptions) {
		this.sessionId = options.sessionId;
		this.causalTrace = options.causalTrace;
		this.store = options.store;
		this.now = options.now ?? (() => Date.now());
		this.warn = options.warn ?? ((message) => console.warn(`[pi-teams] ${message}`));
		this.discardPendingCallback = options.discardPending;
	}

	get teamDir(): string {
		return this.store.teamDir;
	}

	/** Current roster; undefined until sessionStart ran. */
	get current(): TeamRoster | undefined {
		return this.roster;
	}

	/**
	 * Load the team for this session, creating `t/<team-id>/config.json` on
	 * first sight. The same session resumed reuses its roster; a new session
	 * never touches another team's directory.
	 */
	sessionStart(): TeamRoster {
		if (this.roster) return this.roster;
		const teamId = deriveTeamId(this.sessionId);
		const existing = this.store.readRoster();
		if (existing && existing.version !== 1)
			throw new TeamRosterReadError("unsupported-version", `Unsupported team roster version in ${this.store.teamDir}.`);
		if (existing && (existing.teamId !== teamId || existing.sessionId !== this.sessionId))
			throw new TeamRosterReadError(
				"malformed",
				`Team roster identity does not match session ${this.sessionId}; preserving ${this.store.teamDir} for recovery.`,
			);
		if (existing) {
			// A persisted roster is identity/history, never a live child receipt.
			const migrationRequired =
				existing.members.some(
					(member) => !member.membershipId || (member as { lifecycle?: string }).lifecycle === "retired",
				) ||
				existing.archivedMembers?.some((member) => (member as { lifecycle?: string }).lifecycle === "retired") === true;
			const migratedMembers = existing.members.map((member) => {
				const legacyRetired = (member as { lifecycle?: string }).lifecycle === "retired";
				return {
					...member,
					// Backfill once. Legacy retired is never cleanup proof; keep its alias fenced until verified disposal.
					membershipId: member.membershipId ?? randomBytes(16).toString("hex"),
					lifecycle: "released" as const,
					...(legacyRetired
						? {
								availability: "unavailable" as const,
								recoveryError: member.recoveryError ?? "Legacy retired membership has unverified cleanup ownership.",
								recoveryFence: "legacy-retired-unverified" as const,
							}
						: {}),
				};
			});
			const archivedMembers = (existing.archivedMembers ?? []).map((member) => ({
				...member,
				lifecycle: "released" as const,
			}));
			this.roster = {
				...existing,
				members: migratedMembers,
				...(archivedMembers.length > 0 ? { archivedMembers } : {}),
			};
			if (!this.persist() && migrationRequired)
				throw new Error(`Cannot persist teammate identity migration in ${this.store.teamDir}.`);
			return this.roster;
		}
		this.roster = {
			version: 1,
			teamId,
			sessionId: this.sessionId,
			createdAt: this.now(),
			teamKey: randomBytes(32).toString("hex"),
			members: [],
		};
		this.persist();
		return this.roster;
	}

	/** Rejects a changed color before admission without changing the roster. */
	assertIdentityColor(name: string, color: string | undefined): void {
		const member = this.roster?.members.find((candidate) => candidate.name === name);
		if (member && color !== undefined && member.color !== color)
			throw new Error(
				`Teammate "@${name}" already has color ${member.color ?? "the default"}; its identity color cannot change.`,
			);
	}

	/** Freeze a new identity before allocating a run or child resource. */
	ensureIdentity(identity: { name: string; type: string; color?: string }): string | undefined {
		if (!this.roster) return identity.color;
		const ensured = ensureMemberIdentity(this.roster, identity, this.now());
		if (ensured.roster !== this.roster) {
			const previous = this.roster;
			this.roster = ensured.roster;
			if (!this.persist()) {
				this.roster = previous;
				throw new Error(`Cannot persist teammate identity for @${identity.name}; admission cancelled.`);
			}
		}
		return ensured.color;
	}

	/**
	 * Record an admitted assignment against its already-frozen member identity.
	 * Teammates persist across assignments until the session ends.
	 */
	recordAssignment(assignment: { name: string; type: string; runId: string; color?: string }): void {
		if (!this.roster) return;
		this.roster = upsertMember(this.roster, { ...assignment, at: this.now() });
		this.persist();
	}

	async discardPending(name: string, reason?: PendingMailboxDiscardReason): Promise<void> {
		await this.discardPendingCallback?.(name, reason);
	}

	setShutdownOperation(
		name: string,
		operation: NonNullable<TeamRoster["members"][number]["operation"]>,
		membershipId?: string,
	): boolean {
		const result = withMailboxMutationLock(this.store.teamDir, () => {
			if (!this.roster) return false;
			const member = this.roster.members.find((candidate) => candidate.name === name);
			if (!member || (membershipId !== undefined && member.membershipId !== membershipId)) return false;
			const previous = this.roster;
			this.roster = {
				...previous,
				members: previous.members.map((candidate) => (candidate === member ? { ...candidate, operation } : candidate)),
			};
			if (!this.persist()) {
				this.roster = previous;
				return false;
			}
			return true;
		});
		return result.acquired && result.value;
	}

	removeMember(name: string, membershipId?: string, verifiedCleanup = false): boolean {
		const result = withMailboxMutationLock(this.store.teamDir, () => {
			if (!this.roster) return false;
			const member = this.roster.members.find((candidate) => candidate.name === name);
			if (
				!member ||
				(member.recoveryFence && !verifiedCleanup) ||
				(membershipId !== undefined && member.membershipId !== membershipId)
			)
				return false;
			const previous = this.roster;
			const archivedMember = { ...member };
			delete archivedMember.operation;
			if (verifiedCleanup) {
				delete archivedMember.recoveryFence;
				delete archivedMember.recoveryError;
				archivedMember.availability = "available";
			}
			this.roster = {
				...previous,
				members: previous.members.filter((candidate) => candidate !== member),
				archivedMembers: [...(previous.archivedMembers ?? []), { ...archivedMember, lifecycle: "released" }],
			};
			if (!this.persist()) {
				this.roster = previous;
				return false;
			}
			return true;
		});
		return result.acquired && result.value;
	}

	setAvailability(
		name: string,
		availability: "available" | "unavailable",
		recoveryError?: string,
		membershipId?: string,
	): void {
		if (!this.roster) return;
		const member = this.roster.members.find((candidate) => candidate.name === name);
		if (!member || (membershipId !== undefined && member.membershipId !== membershipId)) return;
		if (member.availability === availability && member.recoveryError === recoveryError) return;
		const previous = this.roster;
		this.roster = {
			...this.roster,
			members: this.roster.members.map((candidate) => {
				if (candidate.name !== name) return candidate;
				const next = { ...candidate, availability };
				if (recoveryError !== undefined) next.recoveryError = recoveryError;
				else delete next.recoveryError;
				return next;
			}),
		};
		if (!this.persist()) this.roster = previous;
	}

	setRecoveryFence(
		name: string,
		membershipId: string,
		fence: NonNullable<TeamRoster["members"][number]["recoveryFence"]>,
		reason: string,
	): boolean {
		if (!this.roster) return false;
		const member = this.roster.members.find(
			(candidate) => candidate.name === name && candidate.membershipId === membershipId,
		);
		if (!member) return false;
		const previous = this.roster;
		this.roster = {
			...previous,
			members: previous.members.map((candidate) =>
				candidate === member
					? {
							...candidate,
							recoveryFence: candidate.recoveryFence ?? fence,
							availability: "unavailable",
							recoveryError: reason,
						}
					: candidate,
			),
		};
		if (this.persist()) return true;
		this.roster = previous;
		return false;
	}

	/** Archive a legacy-fenced identity only after caller proves every correlated receipt disposed. */
	archiveVerifiedLegacyMember(name: string, membershipId: string): boolean {
		if (!this.roster) return false;
		const result = withMailboxMutationLock(this.store.teamDir, () => {
			if (!this.roster) return false;
			const member = this.roster.members.find(
				(candidate) => candidate.name === name && candidate.membershipId === membershipId,
			);
			if (member?.recoveryFence !== "legacy-retired-unverified") return false;
			const previous = this.roster;
			const {
				operation: _operation,
				recoveryError: _recoveryError,
				recoveryFence: _recoveryFence,
				...archived
			} = member;
			this.roster = {
				...previous,
				members: previous.members.filter((candidate) => candidate !== member),
				archivedMembers: [...(previous.archivedMembers ?? []), { ...archived, lifecycle: "released" }],
			};
			if (this.persist()) return true;
			this.roster = previous;
			return false;
		});
		return result.acquired && result.value;
	}

	setLifecycle(
		name: string,
		lifecycle: NonNullable<TeamRoster["members"][number]["lifecycle"]>,
		membershipId?: string,
	): void {
		if (!this.roster) return;
		const member = this.roster.members.find((candidate) => candidate.name === name);
		if (
			!member ||
			(membershipId !== undefined && member.membershipId !== membershipId) ||
			member.lifecycle === lifecycle
		)
			return;
		this.roster = {
			...this.roster,
			members: this.roster.members.map((candidate) =>
				candidate.name === name ? { ...candidate, lifecycle } : candidate,
			),
		};
		this.persist();
	}

	private persist(): boolean {
		if (!this.roster) return false;
		try {
			this.store.writeRoster(this.roster);
			this.causalTrace?.roster(this.roster);
			return true;
		} catch (error) {
			this.warn(
				`team roster write failed in ${this.store.teamDir}: ${error instanceof Error ? error.message : String(error)}`,
			);
			return false;
		}
	}
}
