import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as agent from "@earendil-works/pi-coding-agent";
import * as tui from "@earendil-works/pi-tui";
import * as typebox from "typebox";

export default async function load(pi: ExtensionAPI): Promise<void> {
	const bundle = new URL(
		import.meta.url.endsWith("/pi-teams.js") ? "./pi-teams.cjs" : "../../../dist/extensions/pi-teams.cjs",
		import.meta.url,
	);
	if (!existsSync(bundle)) {
		// Unbuilt git checkout: keep the source entry on Pi's loader.
		const source = "./index.ts";
		return (await import(source)).default(pi);
	}
	const local = createRequire(import.meta.url);
	const path = local.resolve(fileURLToPath(bundle));
	// Reload only our factory; never evict Pi's modules or share mutable session state.
	delete local.cache[path];
	const instantiate = local(path);
	const host: Record<string, unknown> = {
		"@earendil-works/pi-coding-agent": agent,
		"@earendil-works/pi-tui": tui,
		typebox,
	};
	const extension = instantiate(
		(id: string) => {
			if (Object.hasOwn(host, id)) return host[id];
			if (id.startsWith("@earendil-works/") || id === "typebox" || id.startsWith("typebox/")) {
				throw new Error(`Missing Pi host binding for ${id}`);
			}
			return local(id);
		},
		{
			url: bundle.href,
			resolve: import.meta.resolve,
		},
	);
	return extension(pi);
}
