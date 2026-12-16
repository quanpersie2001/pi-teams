import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createPiSubagentsApp, type PiSubagentsApp } from "../../extension-src/pi-teams/app/index.js";
import { sanitizeSettings } from "../../extension-src/pi-teams/domain/config.js";
import { createCleanupOwnership } from "../../extension-src/pi-teams/pi/cleanup-ownership.js";
import { createProjectSessionController } from "../../extension-src/pi-teams/pi/project-session-controller.js";

const metadata = vi.hoisted(() => ({
	prepare: vi.fn(),
	assertWritable: vi.fn(),
	withProof: vi.fn(<T>(operation: () => T) => operation()),
	recordMetadataCreation: vi.fn(),
	isReparsePoint: vi.fn(() => false),
}));
vi.mock("../../extension-src/pi-teams/pi/windows-cleanup-metadata.js", () => ({
	createWindowsCleanupMetadataStorage: () => metadata,
}));
const roots: string[] = [];
const apps: PiSubagentsApp[] = [];
afterEach(async () => {
	metadata.assertWritable.mockImplementation(() => {});
	for (const app of apps.splice(0)) await app.sessionShutdown().catch(() => {});
	vi.restoreAllMocks();
	vi.resetAllMocks();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture(existingRoot?: string) {
	vi.spyOn(process, "platform", "get").mockReturnValue("win32");
	const root = existingRoot ?? realpathSync(mkdtempSync(join(tmpdir(), "windows-session-startup-")));
	if (!existingRoot) roots.push(root);
	mkdirSync(join(root, ".pi"), { recursive: true });
	metadata.prepare.mockImplementation(async () => {
		mkdirSync(join(root, ".pi", "teams", ".gc-v1"), { recursive: true });
	});
	metadata.withProof.mockImplementation((operation) => operation());
	metadata.isReparsePoint.mockReturnValue(false);
	const ownership = createCleanupOwnership({
		platform: "win32",
		scopeCommandRunner: {
			run: async () =>
				JSON.stringify({ machineGuid: "6ba7b810-9dad-11d1-80b4-00c04fd430c8", bootUtcTicks: "639000000000000000" }),
		},
		probeBirth: async () => ({ state: "live", birthId: "win32-utc:123456" }),
	});
	const controller = createProjectSessionController({ configCwd: root, ownership });
	const loader = vi.fn(async () => []);
	const app = createPiSubagentsApp({
		sources: [],
		loader,
		settings: sanitizeSettings({}),
		backends: [],
		cwd: root,
		configCwd: root,
		sessionController: controller,
	});
	apps.push(app);
	return { root, app, controller, loader };
}
function sessions(root: string) {
	return JSON.parse(readFileSync(join(root, ".pi", "teams", ".gc-v1", "catalog.v1.json"), "utf8")).sessions;
}

it("starts a Windows native session with scoped identity and positive metadata proof, then reloads exclusively", async () => {
	const first = fixture();
	await first.app.sessionStart("windows-session");
	expect(first.loader).toHaveBeenCalledOnce();
	expect(metadata.prepare).toHaveBeenCalledOnce();
	expect(metadata.assertWritable).toHaveBeenCalled();
	const oldLease = sessions(first.root)[0].leaseId;
	const second = fixture(first.root);
	await expect(second.app.sessionStart("windows-session")).rejects.toThrow(/owner is live/);
	expect(second.loader).not.toHaveBeenCalled();
	await first.app.sessionShutdown();
	await second.app.sessionStart("windows-session");
	expect(sessions(first.root)).toHaveLength(1);
	expect(sessions(first.root)[0].leaseId).not.toBe(oldLease);
});

it("does not enter the loader or write a session lease when Windows ACL preparation fails", async () => {
	const fx = fixture();
	metadata.prepare.mockRejectedValueOnce(new Error("Windows ACL proof failed"));
	await expect(fx.app.sessionStart("windows-session")).rejects.toThrow(/ACL proof failed/);
	expect(fx.loader).not.toHaveBeenCalled();
	expect(() => sessions(fx.root)).toThrow();
});
