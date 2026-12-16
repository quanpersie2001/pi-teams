import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createWindowsCleanupMetadataStorage } from "../../extension-src/pi-teams/pi/windows-cleanup-metadata.js";

const fixtures: string[] = [];
afterEach(() => {
	for (const path of fixtures.splice(0)) rmSync(path, { recursive: true, force: true });
});
function fixture() {
	// Preserve the native temp spelling: Windows runners commonly use RUNNER~1.
	// Canonicalizing this fixture would hide the Node/.NET namespace mismatch.
	const temp = mkdtempSync(join(tmpdir(), "windows-metadata-native-"));
	fixtures.push(temp);
	const root = join(temp, "Đường dẫn", ".pi", "teams");
	mkdirSync(root, { recursive: true });
	return { temp, root };
}

describe.skipIf(process.platform !== "win32")("native Windows metadata proof namespace", () => {
	it("accepts native short, long and case spellings with real PowerShell proof and Unicode paths", async () => {
		const { root } = fixture();
		const canonical = realpathSync.native(root);
		const variants = new Set([root, canonical, canonical.replace(/^[A-Z]:/, (drive) => drive.toLowerCase())]);
		const runtime = join(root, "sessions", "worker");
		mkdirSync(runtime, { recursive: true });
		const output = join(runtime, "small.txt");
		writeFileSync(output, "proof");
		for (const path of variants) {
			const storage = createWindowsCleanupMetadataStorage(path);
			await storage.prepare();
			storage.withProof(() => {
				expect(storage.isReparsePoint(path, lstatSync(path))).toBe(false);
				const ownOutput = join(path, "sessions", "worker", "small.txt");
				expect(storage.isReparsePoint(ownOutput, lstatSync(ownOutput))).toBe(false);
			}, [join(path, "sessions", "worker")]);
		}
	}, 90_000);

	it("still rejects junction ancestors and outside-root proof requests", async () => {
		const { temp, root } = fixture();
		const alias = join(temp, "junction");
		symlinkSync(join(temp, "Đường dẫn"), alias, "junction");
		await expect(createWindowsCleanupMetadataStorage(join(alias, ".pi", "teams")).prepare()).rejects.toThrow();
		const storage = createWindowsCleanupMetadataStorage(root);
		await storage.prepare();
		expect(() => storage.withProof(() => {}, [temp])).toThrow("Invalid Windows proof paths");
	}, 30_000);
});
