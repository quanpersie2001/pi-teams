import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import extension from "../../extension-src/pi-teams/pi/index.js";
import { FakePiHost } from "../helpers/fake-pi-host.js";

let root: string | undefined;
let host: FakePiHost | undefined;
afterEach(async () => {
	await host?.sessionShutdown();
	host = undefined;
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	if (root) rmSync(root, { recursive: true, force: true });
	root = undefined;
});
async function setup() {
	root = realpathSync(mkdtempSync(join(tmpdir(), "native-cleanup-entrypoint-")));
	vi.spyOn(process, "cwd").mockReturnValue(root);
	vi.stubEnv("PI_CODING_AGENT_DIR", root);
	vi.stubEnv("PI_TEAMS_CHILD", "");
	writeFileSync(join(root, "teams.json"), JSON.stringify({ peers: { enabled: false }, tracing: { enabled: false } }));
	host = new FakePiHost({ mode: "print", cwd: root, sessionView: { sessionId: "cleanup-entry-sdk" } });
	extension(host.extensionApi);
	const command = host.commands.get("teams-cleanup") as
		| { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }
		| undefined;
	if (!command) throw new Error("Native cleanup command not registered");
	await host.sessionStart();
	return { host, root, command, ctx: host.extensionContext as ExtensionCommandContext };
}

it("registers real SDK-bound dryrun and refuses native apply without changing the catalog", async () => {
	const fx = await setup();
	await fx.command.handler("dry-run", fx.ctx);
	expect(fx.host.notifications.at(-1)?.message).toContain("Cleanup dry-run:");
	expect(fx.host.notifications.at(-1)?.message).toContain("No data deleted");
	const path = join(fx.root, ".pi", "teams", ".gc-v1", "catalog.v1.json");
	const before = readFileSync(path, "utf8");
	await fx.command.handler("apply", fx.ctx);
	expect(fx.host.notifications.at(-1)?.message).toContain("apply is disabled");
	expect(readFileSync(path, "utf8")).toBe(before);
});

it("never exposes the old SDK cleanup capability to another session context or after detach", async () => {
	const fx = await setup();
	fx.host.sessionView.sessionId = "different-sdk";
	await fx.command.handler("", fx.ctx);
	expect(fx.host.notifications.at(-1)?.message).toContain("unavailable");
	fx.host.sessionView.sessionId = "cleanup-entry-sdk";
	await fx.host.sessionShutdown();
	host = undefined;
	await fx.command.handler("", fx.ctx);
	expect(fx.host.notifications.at(-1)?.message).toContain("unavailable");
});
