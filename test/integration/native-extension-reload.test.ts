import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProjectCleanupService } from "../../extension-src/pi-teams/app/project-cleanup-service.js";
import extension from "../../extension-src/pi-teams/pi/index.js";
import { FakePiHost } from "../helpers/fake-pi-host.js";

let root: string;
const hosts: FakePiHost[] = [];
beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "native-extension-reload-")));
	mkdirSync(join(root, ".pi"));
	vi.spyOn(process, "cwd").mockReturnValue(root);
	vi.stubEnv("PI_CODING_AGENT_DIR", root);
	vi.stubEnv("PI_TEAMS_CHILD", "");
	writeFileSync(join(root, "teams.json"), JSON.stringify({ peers: { enabled: false }, tracing: { enabled: false } }));
});
afterEach(async () => {
	for (const host of hosts.splice(0).reverse()) await host.sessionShutdown().catch(() => {});
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	rmSync(root, { recursive: true, force: true });
});
function host(reason: "startup" | "reload") {
	const result = new FakePiHost({
		mode: "print",
		cwd: root,
		sessionReason: reason,
		sessionView: { sessionId: "native-reload-session" },
	});
	hosts.push(result);
	extension(result.extensionApi);
	return result;
}
function sessions(): Array<{ leaseId: string; state: string }> {
	return JSON.parse(readFileSync(join(root, ".pi", "teams", ".gc-v1", "catalog.v1.json"), "utf8")).sessions;
}

describe.skipIf(process.platform === "win32")("native extension factory reload ownership", () => {
	it("tears down the exact previous live factory on reload even when the host omitted its shutdown event", async () => {
		const previous = host("startup");
		await previous.sessionStart();
		const oldLease = sessions()[0]?.leaseId;
		const replacement = host("reload");
		await replacement.sessionStart();
		expect(sessions()).toHaveLength(1);
		expect(sessions()[0]).toMatchObject({ state: "active" });
		expect(sessions()[0]?.leaseId).not.toBe(oldLease);
		// A late old host notification must not release the replacement's lifetime.
		await previous.sessionShutdown();
		const next = host("reload");
		await next.sessionStart();
		expect(sessions()).toHaveLength(1);
		await next.sessionShutdown();
		expect(sessions()).toEqual([]);
	});

	it("does not take over another live factory on ordinary startup", async () => {
		await host("startup").sessionStart();
		const before = sessions();
		await expect(host("startup").sessionStart()).rejects.toThrow(/owner|lifetime/i);
		expect(sessions()).toEqual(before);
	});

	it("preserves the old lease when teardown fails and retries its original close capability", async () => {
		await host("startup").sessionStart();
		const oldLease = sessions()[0]?.leaseId;
		vi.spyOn(ProjectCleanupService.prototype, "endSession").mockRejectedValueOnce(new Error("catalog flush failed"));
		await expect(host("reload").sessionStart()).rejects.toThrow(/catalog flush failed.*fenced/);
		expect(sessions()).toHaveLength(1);
		expect(sessions()[0]?.leaseId).toBe(oldLease);
		await host("reload").sessionStart();
		expect(sessions()).toHaveLength(1);
		expect(sessions()[0]?.leaseId).not.toBe(oldLease);
	});

	it("continues to support the normal shutdown followed by a fresh reload factory", async () => {
		const previous = host("startup");
		await previous.sessionStart();
		await previous.sessionShutdown();
		expect(sessions()).toEqual([]);
		await host("reload").sessionStart();
		expect(sessions()).toHaveLength(1);
	});
});
