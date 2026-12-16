import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createNativeSessionLifetime } from "../../extension-src/pi-teams/pi/native-session-lifetime.js";

const owners: Array<{ end(): void }> = [];
afterEach(() => {
	for (const owner of owners.splice(0)) owner.end();
});
function fixture() {
	const root = join(tmpdir(), `native-lifetime-${randomUUID()}`);
	const create = (shutdown = vi.fn(async () => {})) => {
		const owner = createNativeSessionLifetime(root, shutdown);
		owners.push(owner);
		return owner;
	};
	return { root, create };
}

it("retains the original teardown capability across module factory reloads", async () => {
	const { root, create } = fixture();
	const shutdown = vi.fn(async () => previous.end());
	const previous = create(shutdown);
	await previous.start("session", "startup");
	vi.resetModules();
	const reloaded = await import("../../extension-src/pi-teams/pi/native-session-lifetime.js");
	const next = reloaded.createNativeSessionLifetime(root, async () => {});
	owners.push(next);
	await next.start("session", "reload");
	expect(shutdown).toHaveBeenCalledOnce();
	previous.end();
	await expect(create().start("session", "startup")).rejects.toThrow(/still owned/);
});

it("never tears down an independent live owner on ordinary startup", async () => {
	const { create } = fixture();
	const shutdown = vi.fn(async () => {});
	await create(shutdown).start("session", "startup");
	await expect(create().start("session", "startup")).rejects.toThrow(/still owned/);
	expect(shutdown).not.toHaveBeenCalled();
});

it("keeps failed teardown fenced and allows a later exact-capability retry", async () => {
	const { create } = fixture();
	const failure = new Error("child disposal is unconfirmed");
	const shutdown = vi
		.fn()
		.mockRejectedValueOnce(failure)
		.mockImplementation(async () => previous.end());
	const previous = create(shutdown);
	await previous.start("session", "startup");
	const next = create();
	await expect(next.start("session", "reload")).rejects.toMatchObject({ cause: failure });
	await expect(create().start("session", "startup")).rejects.toThrow(/still owned/);
	await next.start("session", "reload");
	expect(shutdown).toHaveBeenCalledTimes(2);
});

it("refuses a teardown callback that did not release its ownership", async () => {
	const { create } = fixture();
	await create().start("session", "startup");
	await expect(create().start("session", "reload")).rejects.toThrow(/not released/);
});

it("serializes concurrent reload contenders without handing out two owners", async () => {
	const { create } = fixture();
	const gate = Promise.withResolvers<void>();
	const shutdown = vi.fn(async () => {
		await gate.promise;
		previous.end();
	});
	const previous = create(shutdown);
	await previous.start("session", "startup");
	const first = create().start("session", "reload");
	const second = create().start("session", "reload");
	gate.resolve();
	const results = await Promise.allSettled([first, second]);
	expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
	expect(shutdown).toHaveBeenCalledOnce();
});

it("does not register a superseded replacement after awaiting old teardown", async () => {
	const { create } = fixture();
	const gate = Promise.withResolvers<void>();
	const previous = create(
		vi.fn(async () => {
			await gate.promise;
			previous.end();
		}),
	);
	await previous.start("session", "startup");
	let current = true;
	const pending = create().start("session", "reload", () => current);
	current = false;
	gate.resolve();
	await pending;
	await expect(create().start("session", "startup")).resolves.toBeUndefined();
});
