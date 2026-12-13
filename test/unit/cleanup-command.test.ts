import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import type { CleanupReportV1 } from "../../extension-src/pi-teams/domain/project-cleanup.js";
import {
	type NativeCleanupCommandScope,
	registerCleanupCommand,
} from "../../extension-src/pi-teams/pi/cleanup-command.js";

function fixture(getScope: (sessionId: string) => NativeCleanupCommandScope | undefined) {
	let handler: ((args: string, ctx: ExtensionCommandContext) => Promise<void>) | undefined;
	const pi = {
		registerCommand: (name: string, options: { handler: typeof handler }) => {
			expect(name).toBe("teams-cleanup");
			handler = options.handler;
		},
	} as unknown as ExtensionAPI;
	registerCleanupCommand(pi, getScope);
	const notify = vi.fn();
	const ctx = {
		sessionManager: { getSessionId: () => "command-sdk" },
		ui: { notify },
	} as unknown as ExtensionCommandContext;
	return {
		notify,
		run: (args = "") => {
			if (!handler) throw new Error("Missing command");
			return handler(args, ctx);
		},
	};
}
function report(): CleanupReportV1 {
	return {
		version: 1,
		root: "/unused",
		generation: 1,
		trigger: "manual",
		mode: "dry-run",
		planId: "a".repeat(64),
		actions: [],
		blockers: [{ reason: "reference-proof-unavailable" }],
		legacy: [],
		truncated: false,
		applied: [],
	};
}

it("captures exact SDK scope, original collect method/receiver and lease before awaiting", async () => {
	const gate = Promise.withResolvers<CleanupReportV1>();
	const collect = vi.fn(function (this: NativeCleanupCommandScope) {
		expect(this).toBe(scope);
		return gate.promise;
	});
	const scope = { leaseId: "original-lease", collect };
	let current: NativeCleanupCommandScope = scope;
	const get = vi.fn(() => current);
	const fx = fixture(get);
	const pending = fx.run();
	const replacement = vi.fn(async () => report());
	current = { leaseId: "new-lease", collect: replacement };
	scope.collect = replacement;
	scope.leaseId = "mutated-after-call";
	gate.resolve(report());
	await pending;
	expect(get).toHaveBeenCalledExactlyOnceWith("command-sdk");
	expect(collect).toHaveBeenCalledExactlyOnceWith({
		trigger: "manual",
		mode: "dry-run",
		target: { leaseId: "original-lease" },
	});
	expect(replacement).not.toHaveBeenCalled();
	expect(fx.notify).toHaveBeenCalledWith(expect.stringContaining("No data deleted"), "info");
});

it.each(["apply", "apply arbitrary-plan", "dry-run /some/path", "unknown"])(
	"never invokes collection for %s",
	async (args) => {
		const get = vi.fn();
		const fx = fixture(get);
		await fx.run(args);
		expect(get).not.toHaveBeenCalled();
		expect(fx.notify).toHaveBeenCalledWith(expect.any(String), "error");
	},
);

it("reports unavailable evidence without claiming an empty clear inventory", async () => {
	const fx = fixture(() => undefined);
	await fx.run("dry-run");
	expect(fx.notify).toHaveBeenCalledWith(expect.stringContaining("remains protected"), "info");
});

it("retains protection on verifier errors without exposing private error payloads", async () => {
	const fx = fixture(() => ({
		leaseId: "lease",
		collect: async () => {
			throw new Error("secret/private/payload");
		},
	}));
	await fx.run();
	expect(fx.notify).toHaveBeenCalledWith("Cleanup evidence could not be verified; data remains protected.", "error");
});
