import { mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createProjectSessionController } from "../../extension-src/pi-teams/pi/project-session-controller.js";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture() {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "trace-owner-controller-")));
	roots.push(root);
	const controller = createProjectSessionController({
		configCwd: root,
		ownership: {
			getSelfIdentity: async () => ({
				pid: process.pid,
				birthId: "fixture-birth",
				nonce: "11111111-1111-1111-1111-111111111111",
				hostId: "a".repeat(64),
			}),
			proveOwner: async () => "unknown",
		},
	});
	return { root, controller };
}
describe("captured trace retention catalog authority", () => {
	it("captures the original lease and refuses another SDK session or replacement lifetime", async () => {
		const { controller } = fixture();
		const lease = await controller.acquire("sdk-original");
		const owner = controller.captureTraceAuthority("sdk-original");
		expect(
			await owner.withCatalog(async (catalog) => catalog.sessions.some((row) => row.leaseId === owner.leaseId)),
		).toBe(true);
		expect(() => controller.captureTraceAuthority("other-sdk")).toThrow();
		await lease.close();
		const replacement = await controller.acquire("sdk-new");
		const operation = vi.fn(async () => {});
		await expect(owner.withCatalog(operation)).rejects.toThrow();
		expect(operation).not.toHaveBeenCalled();
		await replacement.close();
	});
	it("does not turn an absent catalog into clear reference evidence", async () => {
		const { root, controller } = fixture();
		const lease = await controller.acquire("sdk-original");
		const owner = controller.captureTraceAuthority("sdk-original");
		const path = join(root, ".pi", "teams", ".gc-v1", "catalog.v1.json");
		const bytes = readFileSync(path);
		unlinkSync(path);
		try {
			const operation = vi.fn(async () => {});
			await expect(owner.withCatalog(operation)).rejects.toThrow(/present catalog lease/);
			expect(operation).not.toHaveBeenCalled();
		} finally {
			writeFileSync(path, bytes, { mode: 0o600 });
			await lease.close();
		}
	});
});
