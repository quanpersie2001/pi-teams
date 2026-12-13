import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DefaultResourceLoader, SettingsManager } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";

it("loads the manifest entry and keeps the parent tools out of child sessions", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "teams-loader-"));
	const agentDir = join(cwd, "agent");
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	vi.stubEnv("PI_TEAMS_CHILD", undefined);
	try {
		const loader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager: SettingsManager.create(cwd, agentDir),
			additionalExtensionPaths: [resolve(".")],
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
		});
		await loader.reload();
		const loaded = loader.getExtensions();
		expect(loaded.errors).toEqual([]);
		expect(loaded.extensions).toHaveLength(1);
		expect(loaded.extensions[0]?.tools.has("peer_send")).toBe(true);
		vi.stubEnv("PI_TEAMS_CHILD", "1");
		await loader.reload();
		const child = loader.getExtensions();
		expect(child.errors).toEqual([]);
		expect(child.extensions).toHaveLength(1);
		expect(child.extensions[0]?.tools.size).toBe(0);
		expect(child.extensions[0]?.commands.size).toBe(0);
		expect(child.extensions[0]?.handlers.size).toBe(0);
	} finally {
		vi.unstubAllEnvs();
		await rm(cwd, { recursive: true, force: true });
	}
});
