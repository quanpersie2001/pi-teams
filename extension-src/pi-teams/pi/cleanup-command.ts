import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { CleanupReportV1, CleanupRequest } from "../domain/project-cleanup.js";

export interface NativeCleanupCommandScope {
	readonly leaseId: string;
	collect(request: CleanupRequest): Promise<CleanupReportV1>;
}

/** Human diagnostic surface only; it cannot enable collection or choose filesystem paths. */
export function registerCleanupCommand(
	pi: ExtensionAPI,
	getScope: (sessionId: string) => NativeCleanupCommandScope | undefined,
): void {
	pi.registerCommand("teams-cleanup", {
		description: "Inspect current-session private cleanup eligibility (production apply disabled)",
		handler: async (args, ctx) => {
			const words = args.trim().split(/\s+/).filter(Boolean);
			if (words[0] === "apply") {
				ctx.ui.notify("Production cleanup apply is disabled; no data was deleted.", "error");
				return;
			}
			if (words.length > 1 || (words.length === 1 && words[0] !== "dry-run")) {
				ctx.ui.notify("Usage: /teams-cleanup [dry-run]. Production apply remains disabled.", "error");
				return;
			}
			try {
				const sessionId = ctx.sessionManager.getSessionId();
				const scope = getScope(sessionId);
				if (!scope) {
					ctx.ui.notify("Native cleanup evidence is unavailable; data remains protected.", "info");
					return;
				}
				const collect = scope.collect;
				const leaseId = scope.leaseId;
				const report = await collect.call(scope, { trigger: "manual", mode: "dry-run", target: { leaseId } });
				const reasons = [...new Set(report.blockers.map((blocker) => blocker.reason))].slice(0, 8);
				ctx.ui.notify(
					`Cleanup dry-run: ${report.actions.length} proposed, ${report.blockers.length} blockers. No data deleted. Plan ${report.planId}.${reasons.length ? ` Protected: ${reasons.join(", ")}.` : ""}`,
					"info",
				);
			} catch {
				ctx.ui.notify("Cleanup evidence could not be verified; data remains protected.", "error");
			}
		},
	});
}
