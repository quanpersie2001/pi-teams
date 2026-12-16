import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

interface Lifetime {
	readonly owner: object;
	readonly shutdown: () => Promise<void>;
	closing?: Promise<void>;
}

// Factories are deliberately reloaded, but an original teardown capability must
// survive that boundary. Persisted PID/nonce receipts never grant this authority.
const key = Symbol.for("pi-teams:native-session-lifetimes:v1");
const shared = globalThis as typeof globalThis & { [key]?: Map<string, Lifetime> };
shared[key] ??= new Map<string, Lifetime>();
const lifetimes = shared[key];

function canonicalPath(path: string): string {
	const absolute = resolve(path);
	if (existsSync(absolute)) return realpathSync(absolute);
	return join(canonicalPath(dirname(absolute)), basename(absolute));
}

/** Reload-only handoff to a captured factory, never adoption of a disk lease. */
export function createNativeSessionLifetime(projectRoot: string, shutdown: () => Promise<void>) {
	const root = canonicalPath(projectRoot);
	const owner = {};
	let ownedKey: string | undefined;
	return {
		async start(sessionId: string, reason?: string, isCurrent = () => true): Promise<void> {
			if (!isCurrent()) return;
			const sessionKey = `${root}\0${sessionId}`;
			const previous = lifetimes.get(sessionKey);
			if (previous && previous.owner !== owner) {
				if (reason !== "reload") throw new Error("An existing native session lifetime is still owned.");
				previous.closing ??= Promise.resolve().then(() => previous.shutdown());
				try {
					await previous.closing;
				} catch (error) {
					delete previous.closing;
					throw new Error(
						`Previous native session teardown failed: ${error instanceof Error ? error.message : String(error)}; reload remains fenced.`,
						{ cause: error },
					);
				}
				if (lifetimes.has(sessionKey))
					throw new Error("Native session lifetime changed or was not released during reload.");
			}
			if (!isCurrent()) return;
			if (ownedKey && ownedKey !== sessionKey)
				throw new Error("Previous native session lifetime still requires teardown.");
			lifetimes.set(sessionKey, { owner, shutdown });
			ownedKey = sessionKey;
		},
		end(): void {
			if (ownedKey && lifetimes.get(ownedKey)?.owner === owner) lifetimes.delete(ownedKey);
			ownedKey = undefined;
		},
	};
}
