import { describe, expect, it, vi } from "vitest";
import {
	CHILD_SESSION_ENV_VAR,
	isChildSessionContext,
	shouldSkipExtensionInChildSession,
} from "../../extension-src/pi-teams/pi/child-guard.js";

describe("child-session guard", () => {
	it("recognizes only explicit truthy child markers", () => {
		for (const value of ["1", "true", "yes", "on", " TRUE ", "Yes"]) {
			expect(shouldSkipExtensionInChildSession({ [CHILD_SESSION_ENV_VAR]: value })).toBe(true);
		}
		for (const value of [undefined, "0", "false", "no", "", "off", "other"]) {
			expect(shouldSkipExtensionInChildSession({ [CHILD_SESSION_ENV_VAR]: value })).toBe(false);
		}
	});

	it("respects an explicit environment even inside a child", () => {
		vi.stubEnv(CHILD_SESSION_ENV_VAR, "1");
		try {
			expect(isChildSessionContext()).toBe(true);
			expect(isChildSessionContext({})).toBe(false);
		} finally {
			vi.unstubAllEnvs();
		}
	});
});
