import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { ProjectCleanupService } from "../../extension-src/pi-teams/app/project-cleanup-service.js";
import { deriveTeamId } from "../../extension-src/pi-teams/domain/team.js";
import type { WorkflowArtifactManifestV1 } from "../../extension-src/pi-teams/domain/workflow-artifact.js";
import { ProjectCleanupHostAdapter } from "../../extension-src/pi-teams/pi/cleanup-host.js";
import { createProjectSessionController } from "../../extension-src/pi-teams/pi/project-session-controller.js";
import { createSubagentRunStore } from "../../extension-src/pi-teams/pi/registry-host.js";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const identity = {
	pid: process.pid,
	birthId: "cleanup-authority",
	nonce: "123e4567-e89b-12d3-a456-426614174000",
	hostId: "a".repeat(64),
};
async function fixture(nativeTag = true, neverLaunched = false, observe = true) {
	const cwd = mkdtempSync(join(tmpdir(), "native-cleanup-authority-"));
	roots.push(cwd);
	const store = createSubagentRunStore(cwd);
	const controller = createProjectSessionController({
		configCwd: cwd,
		runStore: () => store,
		ownership: { getSelfIdentity: async () => identity, proveOwner: async () => "live" },
	});
	const lease = await controller.acquire("authority-sdk");
	const authority = controller.captureCleanupAuthority("authority-sdk");
	const host = new ProjectCleanupHostAdapter({ configCwd: cwd, getLockIdentity: () => identity });
	const service = new ProjectCleanupService({ host });
	const dir = join(cwd, ".pi", "teams", "sessions", "authority-child");
	const context = {
		childId: "authority-child",
		runId: "authority-run",
		runDir: dir,
		sessionDir: dir,
		membershipId: "member-one",
	};
	await lease.resourceLifecycle?.prepare(context);
	mkdirSync(dir, { recursive: true });
	await lease.resourceLifecycle?.activate(context);
	await lease.resourceLifecycle?.observe?.(context, {
		kind: "run-index-closed",
		closure: { state: "complete", runIds: [context.runId], closedAt: 41 },
		...(nativeTag
			? { producerProof: neverLaunched ? ("never-launched-v1" as const) : ("child-quiesced-v1" as const) }
			: {}),
	});
	if (observe) {
		await lease.resourceLifecycle?.observe?.(
			context,
			neverLaunched
				? { kind: "never-launched", proof: "launcher-not-invoked", observedAt: 42 }
				: { kind: "process-exited", proof: "launcher-terminate", verifiedAt: 42 },
		);
	} else {
		// A persisted receipt is deliberately NOT a captured backend observation.
		await service.recordDisposal(authority.leaseId, context.childId, {
			kind: "verified-process-disposal",
			runId: context.runId,
			membershipId: context.membershipId,
			verifiedAt: 42,
		});
		await service.retainDisposedUnit(authority.leaseId, context.childId);
	}
	const unit = () => {
		const value = host.readCatalogSnapshotSync().units.find((row) => row.childId === context.childId);
		if (!value) throw new Error("Missing fixture unit");
		return structuredClone(value);
	};
	// Only tests the disposal/retirement witness; full output bytes are a separate reader obligation.
	const output: WorkflowArtifactManifestV1 = {
		version: 1,
		runId: context.runId,
		sessionId: "authority-sdk",
		teamId: deriveTeamId("authority-sdk"),
		status: "completed",
		run: { type: "general-purpose", description: "fixture" },
		startedAt: 1,
		completedAt: 2,
		createdAt: 3,
		origin: "managed-result-file",
		artifact: { kind: "result", path: "unused-fixture-output", bytes: 0, sha256: "a".repeat(64) },
	};
	const retire = (commit: (ids: readonly string[]) => void = () => {}) => {
		if (!lease.retirement) throw new Error("Missing fixture retirement port");
		return lease.retirement.retire(
			[
				{
					runId: context.runId,
					membershipId: context.membershipId,
					owner: { kind: "conversation", sessionId: "authority-sdk" },
					output,
					worktreeProtected: false,
				},
			],
			true,
			commit,
		);
	};
	return { controller, lease, authority, host, service, unit, retire, context };
}

it("requires a fresh backend observation AND successful original retirement commit", async () => {
	const fx = await fixture();
	expect(fx.authority.proveResourceDisposed(fx.unit())).toBe("unknown");
	await expect(
		fx.retire(() => {
			throw new Error("scrub/forget refused");
		}),
	).rejects.toThrow("scrub/forget refused");
	expect(fx.authority.proveResourceDisposed(fx.unit())).toBe("unknown");
	let committed = false;
	const result = await fx.retire((ids) => {
		expect(ids).toEqual(["authority-run"]);
		committed = true;
	});
	expect(result.retired).toEqual(["authority-run"]);
	expect(committed).toBe(true);
	expect(fx.authority.proveResourceDisposed(fx.unit())).toBe("disposed");
	const stale = fx.unit();
	await fx.service.markShutdownReady(fx.authority.leaseId, stale.childId);
	expect(fx.authority.proveResourceDisposed(stale)).toBe("unknown");
	expect(fx.authority.proveResourceDisposed(fx.unit())).toBe("disposed");
	await fx.host.transact((catalog) => {
		const row = catalog.units[0];
		if (!row?.disposalReceipt) throw new Error("Missing receipt");
		row.disposalReceipt.verifiedAt++;
		return { value: undefined, changed: true };
	});
	expect(fx.authority.proveResourceDisposed(fx.unit())).toBe("unknown");
});

it("captures backend observation values before awaited metadata writes", async () => {
	const fx = await fixture(true, false, false);
	const event = { kind: "process-exited" as const, proof: "launcher-terminate" as const, verifiedAt: 42 };
	const pending = fx.lease.resourceLifecycle?.observe?.(fx.context, event);
	event.verifiedAt = 99;
	await pending;
	await fx.retire();
	expect(fx.authority.proveResourceDisposed(fx.unit())).toBe("disposed");
});

it("never reconstructs backend authority from a persisted positive receipt", async () => {
	const fx = await fixture(true, false, false);
	expect((await fx.retire()).retired).toEqual(["authority-run"]);
	expect(fx.authority.proveResourceDisposed(fx.unit())).toBe("unknown");
});

it("does not upgrade untagged legacy COMPLETE during otherwise compatible retirement", async () => {
	const fx = await fixture(false);
	expect((await fx.retire()).retired).toEqual(["authority-run"]);
	expect(fx.authority.proveResourceDisposed(fx.unit())).toBe("unknown");
});

it("supports original never-launched observations independently of process disposal", async () => {
	const fx = await fixture(true, true);
	await fx.retire();
	expect(fx.authority.proveResourceDisposed(fx.unit())).toBe("disposed");
});

it("fences captured authority after close and never adopts it into a replacement SDK lease", async () => {
	const fx = await fixture();
	await fx.retire();
	const old = fx.unit();
	await fx.lease.close();
	expect(() => fx.authority.assertCurrent()).toThrow();
	const replacement = await fx.controller.acquire("authority-sdk");
	const current = fx.controller.captureCleanupAuthority("authority-sdk");
	expect(current.leaseId).not.toBe(fx.authority.leaseId);
	expect(() => fx.authority.proveResourceDisposed(old)).toThrow();
	expect(current.proveResourceDisposed(fx.unit())).toBe("unknown");
	await replacement.close();
});
