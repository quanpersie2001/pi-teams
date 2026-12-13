import { build, defineConfig } from "tsup";

const external = [
	"@earendil-works/pi-ai",
	"@earendil-works/pi-agent-core",
	"@earendil-works/pi-coding-agent",
	"@earendil-works/pi-tui",
	"typebox",
];

export default defineConfig({
	entry: {
		"pi-teams": "extension-src/pi-teams/pi/entry.ts",
		"child-bridge": "extension-src/pi-teams/pi/child-bridge.ts",
		"headless-child": "extension-src/pi-teams/pi/headless-child.ts",
		"child-module-loader": "extension-src/pi-teams/pi/child-module-loader.ts",
		"terminal-client": "extension-src/pi-teams/pi/terminal-client.ts",
	},
	format: ["esm"],
	dts: false,
	sourcemap: true,
	clean: true,
	target: "node22",
	outDir: "dist/extensions",
	external,
	onSuccess: async () => {
		// Only Pi's small entry module goes through Jiti. Node parses the parent once,
		// with host imports supplied by Pi, not resolved against a second SDK install.
		await build({
			config: false,
			esbuildOptions(options) {
				options.packages = "external";
			},
			entry: { "pi-teams": "extension-src/pi-teams/pi/index.ts" },
			format: ["iife"],
			globalName: "extension",
			platform: "node",
			target: "node22",
			outDir: "dist/extensions",
			outExtension: () => ({ js: ".cjs" }),
			banner: { js: "module.exports = function instantiate(require, meta) {" },
			footer: { js: "return extension.default; };" },
			define: { "import.meta": "meta" },
		});
	},
});
