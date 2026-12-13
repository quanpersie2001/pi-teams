import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";

it("ships both skills with matching names and usable descriptions", () => {
	const root = fileURLToPath(new URL("../../skills", import.meta.url));
	const names = readdirSync(root, { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.map((entry) => entry.name);
	expect(names).toEqual(expect.arrayContaining(["create-agent", "team-lead"]));
	for (const name of names) {
		const { frontmatter } = parseFrontmatter(readFileSync(join(root, name, "SKILL.md"), "utf8"));
		expect(frontmatter, name).toMatchObject({ name, description: expect.stringMatching(/\S/) });
	}
});
