import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createAgentSession,
	DefaultResourceLoader,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";

// Test the actual tarball without the checkout's source fallback or SDK peers.
const root = await mkdtemp(join(tmpdir(), "pi-teams-pack-"));
const originalCwd = process.cwd();
const sessions = [];
try {
	const cwd = join(root, "project");
	const agentDir = join(root, "agent");
	const pkg = join(root, "package");
	process.env.PI_CODING_AGENT_DIR = agentDir;
	await Promise.all([mkdir(cwd), mkdir(agentDir)]);
	const packed = execFileSync(
		process.execPath,
		[process.env.npm_execpath, "pack", "--ignore-scripts", "--json", "--pack-destination", root],
		{ encoding: "utf8" },
	);
	const [{ filename }] = JSON.parse(packed);
	execFileSync("tar", ["-xzf", join(root, filename), "-C", root]);
	delete process.env.PI_TEAMS_CHILD;
	for (const file of ["headless-child.js", "terminal-client.js", "child-bridge.js", "child-module-loader.js"]) {
		await access(join(pkg, "dist/extensions", file));
	}
	for (const file of ["windows-peer-acl.ps1", "windows-peer-pipe.ps1", "windows-cleanup-metadata.ps1"]) {
		await access(join(pkg, "extension-src/pi-teams/pi", file));
	}
	process.chdir(cwd);
	const local = createRequire(import.meta.url);
	const factory = local.resolve(join(pkg, "dist/extensions/pi-teams.cjs"));
	const loader = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager: SettingsManager.create(cwd, agentDir),
		additionalExtensionPaths: [pkg],
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
	});
	await loader.reload();
	const { extensions, errors } = loader.getExtensions();
	assert.deepEqual(errors, []);
	assert.equal(extensions.length, 1);
	const [extension] = extensions;
	const first = local.cache[factory];
	assert(first, "the manifest must use the prebuilt factory, not the TypeScript graph");
	const errorsSeen = [];
	const sessionManager = SessionManager.create(cwd, join(root, "sessions"));
	const createSession = async (reason) => {
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			resourceLoader: loader,
			sessionManager,
			noTools: "all",
			sessionStartEvent: { type: "session_start", reason },
		});
		sessions.push(session);
		await session.bindExtensions({ mode: "print", onError: (error) => errorsSeen.push(error) });
		assert.deepEqual(errorsSeen, []);
		return session;
	};
	const previous = await createSession("startup");
	const catalogPath = join(cwd, ".pi", "teams", ".gc-v1", "catalog.v1.json");
	const leases = async () => JSON.parse(await readFile(catalogPath, "utf8")).sessions;
	const initialLease = (await leases())[0].leaseId;
	// Replace the factory without emitting old shutdown: only the original
	// in-memory capability may repair this handoff, never a disk PID receipt.
	await loader.reload();
	assert.deepEqual(loader.getExtensions().errors, []);
	assert.equal(loader.getExtensions().extensions.length, 1);
	assert.notEqual(local.cache[factory], first, "reload must not reuse stale extension code");
	for (const command of ["agents", "teams-backend", "peer-inbox"]) assert(extension.commands.has(command), command);
	for (const tool of ["peer_send", "peer_sessions", "teammate_shutdown"]) assert(extension.tools.has(tool), tool);
	const replacement = await createSession("reload");
	assert.equal((await leases()).length, 1);
	assert.notEqual((await leases())[0].leaseId, initialLease);
	await previous.extensionRunner.emit({ type: "session_shutdown", reason: "exit" });
	await replacement.reload();
	assert.deepEqual(errorsSeen, []);
	assert.equal((await leases()).length, 1);
	await replacement.extensionRunner.emit({ type: "session_shutdown", reason: "exit" });
	assert.deepEqual(await leases(), []);
	console.log("pi-teams: packed native startup, reload handoff, and shutdown passed");
} finally {
	for (const session of sessions.reverse()) {
		await session.extensionRunner.emit({ type: "session_shutdown", reason: "exit" });
		session.dispose();
	}
	process.chdir(originalCwd);
	await rm(root, { recursive: true, force: true });
}
