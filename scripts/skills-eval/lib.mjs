import { createHash, randomUUID } from "node:crypto";
import {
	constants as fsConstants,
	lstat,
	mkdir,
	open,
	opendir,
	readdir,
	realpath,
	rename,
	unlink,
	writeFile,
} from "node:fs/promises";
import path from "node:path";

export const SCHEMA_VERSION = 1;
export const LIMITS = Object.freeze({
	bundleFiles: 512,
	bundleEntries: 2048,
	bundleDepth: 32,
	bundleFileBytes: 2 * 1024 * 1024,
	bundleTotalBytes: 8 * 1024 * 1024,
	evalFileBytes: 2 * 1024 * 1024,
	promptBytes: 100 * 1024,
	inputFiles: 20,
	inputFileBytes: 1024 * 1024,
	inputTotalBytes: 4 * 1024 * 1024,
	evals: 100,
	assertionsPerEval: 50,
	runRecordBytes: 1024 * 1024,
	outputBytes: 2 * 1024 * 1024,
	reportBytes: 10 * 1024 * 1024,
});

export function sha256(data) {
	return createHash("sha256").update(data).digest("hex");
}

function canonicalize(value) {
	if (value === null || typeof value === "string" || typeof value === "boolean") return value;
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (Array.isArray(value)) return value.map(canonicalize);
	if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
		return Object.fromEntries(
			Object.keys(value)
				.sort()
				.map((key) => [key, canonicalize(value[key])]),
		);
	}
	throw new Error("Cannot hash a non-JSON value");
}

export function canonicalJson(value) {
	return JSON.stringify(canonicalize(value));
}

export function canonicalSha256(value) {
	return sha256(canonicalJson(value));
}

function isSha256(value) {
	return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

function isPlainObject(value) {
	return (
		value !== null &&
		typeof value === "object" &&
		!Array.isArray(value) &&
		Object.getPrototypeOf(value) === Object.prototype
	);
}

function hasExactKeys(value, expectedKeys) {
	return isPlainObject(value) && canonicalJson(Object.keys(value).sort()) === canonicalJson([...expectedKeys].sort());
}

function requireValue(condition, message) {
	if (!condition) throw new Error(message);
}

export function parseArgs(argv, { repeated = [], boolean = [], allowed = [] } = {}) {
	const result = {};
	const repeatedSet = new Set(repeated);
	const booleanSet = new Set(boolean);
	const allowedSet = new Set(allowed);
	for (let index = 0; index < argv.length; index += 1) {
		const flag = argv[index];
		requireValue(flag.startsWith("--") && flag.length > 2, `Unexpected argument: ${flag}`);
		const key = flag.slice(2);
		requireValue(allowedSet.has(key), `Unknown argument: ${flag}`);
		if (booleanSet.has(key)) {
			requireValue(result[key] === undefined, `Duplicate flag: ${flag}`);
			result[key] = true;
			continue;
		}
		const value = argv[index + 1];
		requireValue(value !== undefined && !value.startsWith("--"), `Missing value for ${flag}`);
		index += 1;
		if (repeatedSet.has(key)) {
			result[key] ??= [];
			result[key].push(value);
		} else {
			requireValue(result[key] === undefined, `Duplicate flag: ${flag}`);
			result[key] = value;
		}
	}
	return result;
}

export function requireFlags(args, names) {
	for (const name of names) requireValue(typeof args[name] === "string" && args[name].length > 0, `Missing --${name}`);
}

export function safeRelativePath(value, label = "path") {
	requireValue(typeof value === "string" && value.length > 0, `Invalid ${label}`);
	requireValue(
		!value.startsWith("/") && !value.includes("\\") && !value.includes("\0"),
		`${label} must be a relative POSIX path`,
	);
	const parts = value.split("/");
	requireValue(
		parts.every((part) => part.length > 0 && part !== "." && part !== ".."),
		`${label} contains traversal or an empty component`,
	);
	return parts.join("/");
}

async function readRegularFile(filePath, maxBytes, label) {
	const before = await lstat(filePath);
	requireValue(!before.isSymbolicLink() && before.isFile(), `${label} must be a regular non-symlink file: ${filePath}`);
	requireValue(before.size <= maxBytes, `${label} exceeds the ${maxBytes}-byte limit: ${filePath}`);
	const handle = await open(
		filePath,
		fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0),
	);
	try {
		const opened = await handle.stat();
		requireValue(
			opened.isFile() && opened.dev === before.dev && opened.ino === before.ino,
			`${label} changed while being opened: ${filePath}`,
		);
		requireValue(opened.size <= maxBytes, `${label} exceeds the ${maxBytes}-byte limit: ${filePath}`);
		return await readHandleBounded(handle, maxBytes, label, filePath);
	} finally {
		await handle.close();
	}
}

async function readHandleBounded(handle, maxBytes, label, filePath) {
	const chunks = [];
	let bytesRead = 0;
	let position = 0;
	const chunk = Buffer.alloc(Math.min(64 * 1024, maxBytes + 1));
	while (bytesRead <= maxBytes) {
		const length = Math.min(chunk.length, maxBytes + 1 - bytesRead);
		const result = await handle.read(chunk, 0, length, position);
		if (result.bytesRead === 0) break;
		chunks.push(Buffer.from(chunk.subarray(0, result.bytesRead)));
		bytesRead += result.bytesRead;
		position += result.bytesRead;
	}
	requireValue(bytesRead <= maxBytes, `${label} exceeds the ${maxBytes}-byte limit: ${filePath}`);
	return Buffer.concat(chunks, bytesRead);
}

async function walkBundle(rootPath, relativeDirectory, files, totals) {
	const parts = relativeDirectory.split("/").filter(Boolean);
	requireValue(parts.length <= LIMITS.bundleDepth, "Skill bundle exceeds the directory depth limit");
	const directory = path.join(rootPath, ...parts);
	const stream = await opendir(directory);
	for await (const entry of stream) {
		totals.entries += 1;
		requireValue(totals.entries <= LIMITS.bundleEntries, "Skill bundle exceeds the directory entry limit");
		const relative = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name;
		const absolute = path.join(directory, entry.name);
		const stat = await lstat(absolute);
		requireValue(!stat.isSymbolicLink(), `Skill bundle contains a symlink: ${relative}`);
		if (stat.isDirectory()) {
			await walkBundle(rootPath, relative, files, totals);
			continue;
		}
		requireValue(stat.isFile(), `Skill bundle contains a non-regular file: ${relative}`);
		requireValue(stat.size <= LIMITS.bundleFileBytes, `Skill bundle file exceeds the size limit: ${relative}`);
		const bytes = await readWithinRoot(rootPath, relative, LIMITS.bundleFileBytes, "Skill bundle file");
		totals.bytes += bytes.length;
		requireValue(totals.bytes <= LIMITS.bundleTotalBytes, "Skill bundle exceeds the total size limit");
		files.push({ path: relative, sha256: sha256(bytes), bytes: bytes.length });
		requireValue(files.length <= LIMITS.bundleFiles, "Skill bundle has too many files");
	}
}

function rowsHash(files) {
	return sha256(files.map((file) => `${file.path}\0${file.sha256}\0${file.bytes}\n`).join(""));
}

export async function scanSkillBundle(root, skillName) {
	const safeName = safeRelativePath(skillName, "skill name");
	requireValue(!safeName.includes("/"), "Skill name must be one path segment");
	const rootAbsolute = path.resolve(root);
	const rootStat = await lstat(rootAbsolute);
	requireValue(
		!rootStat.isSymbolicLink() && rootStat.isDirectory(),
		`Skill root is missing or unsafe: ${rootAbsolute}`,
	);
	const rootReal = await realpath(rootAbsolute);
	const rootPath = await inspectRelativePath(rootReal, safeName, { finalKind: "directory" });
	const files = [];
	const totals = { bytes: 0, entries: 0 };
	await walkBundle(rootPath, "", files, totals);
	files.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
	const entry = files.find((file) => file.path === "SKILL.md");
	requireValue(entry, `${skillName} bundle has no SKILL.md`);
	const instructionFiles = files.filter((file) => file.path !== "evals" && !file.path.startsWith("evals/"));
	return {
		skillName,
		files,
		fileCount: files.length,
		totalBytes: totals.bytes,
		bundleSha256: rowsHash(files),
		instructionTreeSha256: rowsHash(instructionFiles),
		entrypointSha256: entry.sha256,
	};
}

export async function writeSkillBundleSnapshot(sourceRoot, artifactRoot, arm, bundle) {
	requireValue(arm === "baseline" || arm === "candidate", `Invalid skill snapshot arm: ${arm}`);
	const rootAbsolute = path.resolve(sourceRoot);
	const rootStat = await lstat(rootAbsolute);
	requireValue(
		!rootStat.isSymbolicLink() && rootStat.isDirectory(),
		`Skill root is missing or unsafe: ${rootAbsolute}`,
	);
	const rootReal = await realpath(rootAbsolute);
	const skillRoot = await inspectRelativePath(rootReal, bundle.skillName, { finalKind: "directory" });
	for (const file of bundle.files) {
		const bytes = await readWithinRoot(skillRoot, file.path, LIMITS.bundleFileBytes, "Skill snapshot source");
		requireValue(
			bytes.length === file.bytes && sha256(bytes) === file.sha256,
			`Skill bundle changed while snapshotting: ${bundle.skillName}/${file.path}`,
		);
		await writeNewPlanFile(artifactRoot, `snapshots/${arm}/${bundle.skillName}/${file.path}`, bytes);
	}
}

export async function verifySkillBundleSnapshot(artifactRoot, arm, bundle) {
	requireValue(arm === "baseline" || arm === "candidate", `Invalid skill snapshot arm: ${arm}`);
	const armRoot = await inspectRelativePath(artifactRoot, `snapshots/${arm}`, { finalKind: "directory" });
	await inspectRelativePath(artifactRoot, `snapshots/${arm}/${bundle.skillName}`, { finalKind: "directory" });
	const actual = await scanSkillBundle(armRoot, bundle.skillName);
	const keys = [
		"skillName",
		"files",
		"fileCount",
		"totalBytes",
		"bundleSha256",
		"instructionTreeSha256",
		"entrypointSha256",
	];
	const expectedIdentity = Object.fromEntries(keys.map((key) => [key, bundle[key]]));
	requireValue(
		canonicalJson(actual) === canonicalJson(expectedIdentity),
		`Preserved ${arm} skill snapshot differs from the pinned manifest: ${bundle.skillName}`,
	);
}

function validateBundleManifest(bundle, expectedName) {
	requireValue(isPlainObject(bundle) && bundle.skillName === expectedName, `Invalid ${expectedName} bundle manifest`);
	requireValue(
		Array.isArray(bundle.files) && bundle.files.length > 0 && bundle.files.length <= LIMITS.bundleFiles,
		`Invalid ${expectedName} file manifest`,
	);
	let previous = "";
	let totalBytes = 0;
	for (const file of bundle.files) {
		requireValue(isPlainObject(file), `Invalid file manifest in ${expectedName}`);
		safeRelativePath(file.path, "bundle file path");
		requireValue(file.path > previous, `Bundle files are not unique and sorted for ${expectedName}`);
		requireValue(
			isSha256(file.sha256) &&
				Number.isSafeInteger(file.bytes) &&
				file.bytes >= 0 &&
				file.bytes <= LIMITS.bundleFileBytes,
			`Invalid file identity in ${expectedName}`,
		);
		previous = file.path;
		totalBytes += file.bytes;
	}
	requireValue(
		totalBytes <= LIMITS.bundleTotalBytes &&
			bundle.fileCount === bundle.files.length &&
			bundle.totalBytes === totalBytes,
		`Invalid bundle totals for ${expectedName}`,
	);
	requireValue(bundle.bundleSha256 === rowsHash(bundle.files), `Bundle digest mismatch for ${expectedName}`);
	const instructionFiles = bundle.files.filter((file) => file.path !== "evals" && !file.path.startsWith("evals/"));
	requireValue(
		bundle.instructionTreeSha256 === rowsHash(instructionFiles),
		`Instruction-tree digest mismatch for ${expectedName}`,
	);
	const entry = bundle.files.find((file) => file.path === "SKILL.md");
	requireValue(
		entry && bundle.entrypointSha256 === entry.sha256,
		`Skill entrypoint digest mismatch for ${expectedName}`,
	);
}

function validateAssertionDefinition(assertion) {
	requireValue(isPlainObject(assertion), "Assertion definition must be an object");
	requireValue(
		typeof assertion.id === "string" && /^[a-z0-9][a-z0-9-]{0,79}$/.test(assertion.id),
		"Assertion IDs must be stable lowercase kebab-case strings",
	);
	requireValue(
		typeof assertion.path === "string" && /^[A-Za-z][A-Za-z0-9_.]*$/.test(assertion.path),
		`Invalid decision_manifest path for assertion ${assertion.id}`,
	);
	switch (assertion.operator) {
		case "equals":
			canonicalJson(assertion.expected);
			break;
		case "non_empty_array":
			break;
		case "all_items_have_nonempty_fields":
			requireValue(
				Array.isArray(assertion.fields) &&
					assertion.fields.length > 0 &&
					assertion.fields.every((field) => typeof field === "string" && /^[A-Za-z][A-Za-z0-9_]*$/.test(field)),
				`Invalid fields for assertion ${assertion.id}`,
			);
			break;
		case "paths_disjoint":
			requireValue(
				typeof assertion.field === "string" && /^[A-Za-z][A-Za-z0-9_]*$/.test(assertion.field),
				`Invalid path field for assertion ${assertion.id}`,
			);
			break;
		case "dependency_edges":
			requireValue(
				typeof assertion.fromField === "string" &&
					typeof assertion.toField === "string" &&
					assertion.fromField !== assertion.toField,
				`Invalid dependency-edge fields for assertion ${assertion.id}`,
			);
			break;
		case "array_subset_of":
		case "array_includes_all":
			requireValue(
				Array.isArray(assertion.expected) && assertion.expected.every((value) => typeof value === "string"),
				`Invalid array expectation for assertion ${assertion.id}`,
			);
			break;
		default:
			throw new Error(`Unsupported assertion operator for ${assertion.id}: ${String(assertion.operator)}`);
	}
}

function getPath(object, dottedPath) {
	let current = object;
	for (const key of dottedPath.split(".")) {
		if (!isPlainObject(current) || !Object.hasOwn(current, key)) return undefined;
		current = current[key];
	}
	return current;
}

function nonemptyField(value) {
	if (typeof value === "string") return value.trim().length > 0;
	if (Array.isArray(value)) return value.length > 0;
	return false;
}

function validRelativeWritePath(value) {
	if (
		typeof value !== "string" ||
		value.length === 0 ||
		value.startsWith("/") ||
		value.includes("\\") ||
		value.includes("\0")
	)
		return false;
	const parts = value.replace(/\/$/, "").split("/");
	return parts.length > 0 && parts.every((part) => part !== "" && part !== "." && part !== "..");
}

function pathsOverlap(left, right) {
	const a = left.replace(/\/$/, "").toLowerCase();
	const b = right.replace(/\/$/, "").toLowerCase();
	return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function assertionMatches(assertion, manifest) {
	const actual = getPath(manifest, assertion.path);
	switch (assertion.operator) {
		case "equals":
			return actual !== undefined && canonicalJson(actual) === canonicalJson(assertion.expected);
		case "non_empty_array":
			return Array.isArray(actual) && actual.length > 0;
		case "all_items_have_nonempty_fields":
			return (
				Array.isArray(actual) &&
				actual.length > 0 &&
				actual.every((item) => isPlainObject(item) && assertion.fields.every((field) => nonemptyField(item[field])))
			);
		case "paths_disjoint": {
			if (!Array.isArray(actual) || actual.length === 0) return false;
			const flattened = [];
			for (const item of actual) {
				if (!isPlainObject(item) || !Array.isArray(item[assertion.field]) || item[assertion.field].length === 0)
					return false;
				for (const writePath of item[assertion.field]) {
					if (!validRelativeWritePath(writePath)) return false;
					flattened.push(writePath);
				}
			}
			for (let left = 0; left < flattened.length; left += 1) {
				for (let right = left + 1; right < flattened.length; right += 1) {
					if (pathsOverlap(flattened[left], flattened[right])) return false;
				}
			}
			return true;
		}
		case "dependency_edges":
			return (
				Array.isArray(actual) &&
				actual.length > 0 &&
				actual.every(
					(edge) =>
						isPlainObject(edge) &&
						nonemptyField(edge[assertion.fromField]) &&
						nonemptyField(edge[assertion.toField]) &&
						edge[assertion.fromField] !== edge[assertion.toField],
				)
			);
		case "array_subset_of":
			return (
				Array.isArray(actual) &&
				actual.every((value) => typeof value === "string" && assertion.expected.includes(value))
			);
		case "array_includes_all":
			return Array.isArray(actual) && assertion.expected.every((value) => actual.includes(value));
		default:
			return false;
	}
}

export function evaluateAssertions(assertions, manifest, parseError = null) {
	return assertions.map((assertion) => {
		const passed = !parseError && isPlainObject(manifest) && assertionMatches(assertion, manifest);
		return {
			id: assertion.id,
			outcome: passed ? "passed" : "failed",
			evidence: parseError
				? "decision_manifest missing or invalid"
				: passed
					? `decision_manifest.${assertion.path} satisfied ${assertion.operator}`
					: `decision_manifest.${assertion.path} did not satisfy ${assertion.operator}`,
		};
	});
}

export function parseDecisionManifest(outputText) {
	const matches = [...outputText.matchAll(/```decision_manifest\s*\r?\n([\s\S]*?)\r?\n```/g)];
	if (matches.length !== 1)
		return { manifest: null, error: "Expected exactly one fenced decision_manifest JSON object" };
	try {
		const parsed = JSON.parse(matches[0][1]);
		if (!isPlainObject(parsed)) return { manifest: null, error: "decision_manifest must be a JSON object" };
		return { manifest: parsed, error: null };
	} catch {
		return { manifest: null, error: "decision_manifest is not valid JSON" };
	}
}

function validateEvalData(data, sourceBytes, evalFilePath) {
	requireValue(
		isPlainObject(data) && typeof data.skill_name === "string" && /^[a-z0-9][a-z0-9-]{0,79}$/.test(data.skill_name),
		`Invalid skill_name in ${evalFilePath}`,
	);
	requireValue(
		Array.isArray(data.evals) && data.evals.length > 0 && data.evals.length <= LIMITS.evals,
		`Invalid eval list in ${evalFilePath}`,
	);
	const ids = new Set();
	const evals = [];
	for (const item of data.evals) {
		requireValue(isPlainObject(item), `Invalid eval in ${evalFilePath}`);
		const id = item.id;
		requireValue(
			(typeof id === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(id)) || (Number.isSafeInteger(id) && id >= 0),
			`Invalid eval ID in ${evalFilePath}`,
		);
		const idKey = String(id);
		requireValue(!ids.has(idKey), `Duplicate eval ID ${idKey} in ${evalFilePath}`);
		ids.add(idKey);
		requireValue(
			typeof item.prompt === "string" &&
				item.prompt.trim().length > 0 &&
				Buffer.byteLength(item.prompt) <= LIMITS.promptBytes,
			`Invalid or oversized prompt in ${evalFilePath}`,
		);
		requireValue(
			typeof item.expected_output === "string" && item.expected_output.length <= LIMITS.promptBytes,
			`Invalid expected_output for ${idKey}`,
		);
		requireValue(
			Array.isArray(item.expectations) && item.expectations.every((expectation) => typeof expectation === "string"),
			`Invalid expectations for ${idKey}`,
		);
		requireValue(
			Array.isArray(item.files) &&
				item.files.length <= LIMITS.inputFiles &&
				item.files.every((file) => typeof file === "string"),
			`Invalid input files for ${idKey}`,
		);
		requireValue(typeof item.initial_cohort === "boolean", `Eval ${idKey} must declare initial_cohort`);
		requireValue(
			Array.isArray(item.assertions) &&
				item.assertions.length > 0 &&
				item.assertions.length <= LIMITS.assertionsPerEval,
			`Eval ${idKey} must define machine assertions`,
		);
		const assertionIds = new Set();
		for (const assertion of item.assertions) {
			validateAssertionDefinition(assertion);
			requireValue(!assertionIds.has(assertion.id), `Duplicate assertion ${assertion.id} in eval ${idKey}`);
			assertionIds.add(assertion.id);
		}
		evals.push(item);
	}
	return {
		skillName: data.skill_name,
		fixtureSha256: sha256(sourceBytes),
		evals,
	};
}

async function readEvalInputs(skillRoot, evalCase) {
	const inputs = [];
	let totalBytes = 0;
	for (const inputPath of evalCase.files) {
		const relative = safeRelativePath(inputPath, "eval input path");
		const bytes = await readWithinRoot(await realpath(skillRoot), relative, LIMITS.inputFileBytes, "Eval input");
		totalBytes += bytes.length;
		requireValue(totalBytes <= LIMITS.inputTotalBytes, "Eval inputs exceed the total size limit");
		inputs.push({ path: relative, sha256: sha256(bytes), bytes: bytes.length });
	}
	inputs.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
	return inputs;
}

export async function loadEvalFixture(evalFile, candidateRoot) {
	const absoluteEval = path.resolve(evalFile);
	const sourceBytes = await readRegularFile(absoluteEval, LIMITS.evalFileBytes, "Eval fixture");
	let data;
	try {
		data = JSON.parse(sourceBytes.toString("utf8"));
	} catch {
		throw new Error(`Invalid JSON eval fixture: ${absoluteEval}`);
	}
	const validated = validateEvalData(data, sourceBytes, absoluteEval);
	const skillRoot = path.resolve(candidateRoot, validated.skillName);
	const expectedEvalPath = path.join(skillRoot, "evals", "evals.json");
	const realEvalPath = await realpath(absoluteEval);
	const realExpectedPath = await realpath(expectedEvalPath);
	requireValue(realEvalPath === realExpectedPath, `Eval fixture must be ${expectedEvalPath}`);
	const result = [];
	for (const evalCase of validated.evals) {
		const inputs = await readEvalInputs(skillRoot, evalCase);
		const selectedInputs = inputs;
		result.push({
			evalKey: `${validated.skillName}:${String(evalCase.id)}`,
			skillName: validated.skillName,
			evalId: evalCase.id,
			prompt: evalCase.prompt,
			promptSha256: sha256(evalCase.prompt),
			files: selectedInputs,
			inputManifestSha256: canonicalSha256(selectedInputs),
			fixtureSha256: validated.fixtureSha256,
			expectedOutput: evalCase.expected_output,
			expectations: evalCase.expectations,
			assertions: evalCase.assertions,
			initialCohort: evalCase.initial_cohort,
		});
	}
	return { skillName: validated.skillName, fixtureSha256: validated.fixtureSha256, evals: result };
}

function validatePlanShape(plan) {
	requireValue(
		hasExactKeys(plan, [
			"schemaVersion",
			"createdAt",
			"runtimeSnapshotId",
			"repetitions",
			"arms",
			"skillComparisons",
			"evalFixtureSources",
			"evals",
			"pairs",
			"execution",
			"evidenceLimits",
			"planSha256",
		]) && plan.schemaVersion === SCHEMA_VERSION,
		"Unsupported plan schema",
	);
	requireValue(plan.execution === "not_run", "Plan must remain planning-only");
	requireValue(
		typeof plan.runtimeSnapshotId === "string" &&
			plan.runtimeSnapshotId.trim().length > 0 &&
			plan.runtimeSnapshotId.length <= 256,
		"Invalid runtimeSnapshotId in plan",
	);
	requireValue(
		Number.isSafeInteger(plan.repetitions) && plan.repetitions >= 1 && plan.repetitions <= 10,
		"Invalid repetitions in plan",
	);
	requireValue(
		isPlainObject(plan.arms) && isPlainObject(plan.arms.baseline) && isPlainObject(plan.arms.candidate),
		"Plan must pin baseline and candidate arms",
	);
	const skillNames = Object.keys(plan.arms.baseline.skillBundles ?? {}).sort();
	requireValue(
		skillNames.length > 0 &&
			canonicalJson(skillNames) === canonicalJson(Object.keys(plan.arms.candidate.skillBundles ?? {}).sort()),
		"Arm skill bundle sets do not match",
	);
	for (const name of skillNames) {
		validateBundleManifest(plan.arms.baseline.skillBundles[name], name);
		validateBundleManifest(plan.arms.candidate.skillBundles[name], name);
	}
	requireValue(
		Array.isArray(plan.evals) && plan.evals.length > 0 && plan.evals.length <= LIMITS.evals,
		"Plan has an invalid eval set",
	);
	const evalByKey = new Map();
	for (const item of plan.evals) {
		requireValue(
			hasExactKeys(item, [
				"evalKey",
				"skillName",
				"evalId",
				"prompt",
				"promptSha256",
				"files",
				"inputManifestSha256",
				"fixtureSha256",
				"expectedOutput",
				"expectations",
				"assertions",
			]) &&
				typeof item.evalKey === "string" &&
				!evalByKey.has(item.evalKey),
			"Invalid or duplicate planned eval",
		);
		requireValue(
			(typeof item.evalId === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(item.evalId)) ||
				(Number.isSafeInteger(item.evalId) && item.evalId >= 0),
			`Invalid eval ID for ${item.evalKey}`,
		);
		requireValue(
			typeof item.skillName === "string" && skillNames.includes(item.skillName),
			`Unpinned skill in ${item.evalKey}`,
		);
		requireValue(item.evalKey === `${item.skillName}:${String(item.evalId)}`, `Invalid eval key for ${item.evalKey}`);
		requireValue(
			typeof item.prompt === "string" &&
				Buffer.byteLength(item.prompt) <= LIMITS.promptBytes &&
				sha256(item.prompt) === item.promptSha256,
			`Prompt digest mismatch for ${item.evalKey}`,
		);
		requireValue(
			typeof item.expectedOutput === "string" &&
				Array.isArray(item.expectations) &&
				item.expectations.every((expectation) => typeof expectation === "string"),
			`Invalid human rubric for ${item.evalKey}`,
		);
		requireValue(
			Array.isArray(item.files) && item.files.length <= LIMITS.inputFiles,
			`Invalid input list for ${item.evalKey}`,
		);
		let totalInputBytes = 0;
		let previousInputPath = "";
		for (const input of item.files) {
			requireValue(isPlainObject(input), `Invalid input identity for ${item.evalKey}`);
			safeRelativePath(input.path, "eval input path");
			requireValue(
				input.path > previousInputPath &&
					isSha256(input.sha256) &&
					Number.isSafeInteger(input.bytes) &&
					input.bytes >= 0 &&
					input.bytes <= LIMITS.inputFileBytes,
				`Invalid or unsorted input identity for ${item.evalKey}`,
			);
			previousInputPath = input.path;
			totalInputBytes += input.bytes;
		}
		requireValue(
			totalInputBytes <= LIMITS.inputTotalBytes && item.inputManifestSha256 === canonicalSha256(item.files),
			`Input identity mismatch for ${item.evalKey}`,
		);
		requireValue(
			isSha256(item.fixtureSha256) &&
				Array.isArray(item.assertions) &&
				item.assertions.length > 0 &&
				item.assertions.length <= LIMITS.assertionsPerEval,
			`Invalid eval contract for ${item.evalKey}`,
		);
		const assertionIds = new Set();
		for (const assertion of item.assertions) {
			validateAssertionDefinition(assertion);
			requireValue(!assertionIds.has(assertion.id), `Duplicate planned assertion in ${item.evalKey}`);
			assertionIds.add(assertion.id);
		}
		evalByKey.set(item.evalKey, item);
	}
	requireValue(
		Array.isArray(plan.evalFixtureSources) && plan.evalFixtureSources.length > 0,
		"Eval fixture identities are missing",
	);
	const sourceSkills = new Set();
	for (const source of plan.evalFixtureSources) {
		requireValue(
			hasExactKeys(source, ["skillName", "fixtureSha256", "selectedEvalKeys"]) &&
				skillNames.includes(source.skillName) &&
				!sourceSkills.has(source.skillName),
			"Invalid or duplicate eval fixture identity",
		);
		requireValue(
			isSha256(source.fixtureSha256) && Array.isArray(source.selectedEvalKeys),
			`Invalid eval fixture digest for ${source.skillName}`,
		);
		const cases = plan.evals.filter((item) => item.skillName === source.skillName);
		requireValue(
			cases.length > 0 && cases.every((item) => item.fixtureSha256 === source.fixtureSha256),
			`Eval fixture digest mismatch for ${source.skillName}`,
		);
		requireValue(
			canonicalJson(source.selectedEvalKeys) === canonicalJson(cases.map((item) => item.evalKey)),
			`Selected eval identity mismatch for ${source.skillName}`,
		);
		const candidateEvalFile = plan.arms.candidate.skillBundles[source.skillName].files.find(
			(file) => file.path === "evals/evals.json",
		);
		requireValue(
			candidateEvalFile && candidateEvalFile.sha256 === source.fixtureSha256,
			`Candidate eval fixture is not pinned for ${source.skillName}`,
		);
		sourceSkills.add(source.skillName);
	}
	requireValue(
		canonicalJson([...sourceSkills].sort()) ===
			canonicalJson([...new Set(plan.evals.map((item) => item.skillName))].sort()),
		"Eval fixtures do not cover exactly the planned skills",
	);
	const comparisonNames = Object.keys(plan.skillComparisons ?? {}).sort();
	requireValue(
		canonicalJson(comparisonNames) === canonicalJson(skillNames),
		"Skill comparison set does not match pinned bundles",
	);
	for (const name of skillNames) {
		const comparison = plan.skillComparisons[name];
		requireValue(
			hasExactKeys(comparison, ["bundleChanged", "instructionTreeChanged", "entrypointChanged"]),
			`Missing or invalid skill comparison for ${name}`,
		);
		const baseline = plan.arms.baseline.skillBundles[name];
		const candidate = plan.arms.candidate.skillBundles[name];
		requireValue(
			comparison.bundleChanged === (baseline.bundleSha256 !== candidate.bundleSha256),
			`Invalid bundle comparison for ${name}`,
		);
		requireValue(
			comparison.instructionTreeChanged === (baseline.instructionTreeSha256 !== candidate.instructionTreeSha256),
			`Invalid instruction-tree comparison for ${name}`,
		);
		requireValue(
			comparison.entrypointChanged === (baseline.entrypointSha256 !== candidate.entrypointSha256),
			`Invalid entrypoint comparison for ${name}`,
		);
	}
	requireValue(
		Array.isArray(plan.pairs) && plan.pairs.length === plan.evals.length * plan.repetitions,
		"Plan pair count is incomplete",
	);
	const runIds = new Set();
	const runPaths = new Set();
	const pairKeys = new Set();
	for (const pair of plan.pairs) {
		requireValue(
			hasExactKeys(pair, ["pairId", "evalKey", "repetition", "armOrder", "runs"]) &&
				evalByKey.has(pair.evalKey) &&
				Number.isSafeInteger(pair.repetition) &&
				pair.repetition >= 1 &&
				pair.repetition <= plan.repetitions,
			"Invalid plan pair",
		);
		const pairKey = `${pair.evalKey}#${pair.repetition}`;
		requireValue(
			pair.pairId === `${pair.evalKey}-r${pair.repetition}` && !pairKeys.has(pairKey),
			`Invalid or duplicate pair ${pairKey}`,
		);
		pairKeys.add(pairKey);
		requireValue(
			Array.isArray(pair.armOrder) &&
				pair.armOrder.length === 2 &&
				new Set(pair.armOrder).size === 2 &&
				pair.armOrder.includes("baseline") &&
				pair.armOrder.includes("candidate"),
			`Invalid counterbalanced order for ${pairKey}`,
		);
		requireValue(isPlainObject(pair.runs) && pair.runs.baseline && pair.runs.candidate, `Incomplete pair ${pairKey}`);
		const evalCase = evalByKey.get(pair.evalKey);
		for (const arm of ["baseline", "candidate"]) {
			const run = pair.runs[arm];
			requireValue(
				hasExactKeys(run, [
					"runId",
					"relativePath",
					"evalKey",
					"evalId",
					"skillName",
					"repetition",
					"arm",
					"skillManifestSha256",
					"promptSha256",
					"inputManifestSha256",
					"runtimeSnapshotId",
				]) &&
					typeof run.runId === "string" &&
					!runIds.has(run.runId),
				`Invalid or duplicate run ID in ${pairKey}`,
			);
			safeRelativePath(run.relativePath, "run record path");
			requireValue(
				run.relativePath === runRelativePath(evalCase.skillName, evalCase.evalId, pair.repetition, arm),
				`Unexpected run record path in ${pairKey}`,
			);
			requireValue(
				run.runId === `${evalCase.skillName}-eval-${String(evalCase.evalId)}-r${pair.repetition}-${arm}`,
				`Unexpected run ID in ${pairKey}`,
			);
			requireValue(!runPaths.has(run.relativePath), `Duplicate run path ${run.relativePath}`);
			requireValue(
				run.evalKey === pair.evalKey &&
					run.evalId === evalCase.evalId &&
					run.skillName === evalCase.skillName &&
					run.repetition === pair.repetition &&
					run.arm === arm,
				`Run descriptor mismatch in ${pairKey}`,
			);
			requireValue(
				run.skillManifestSha256 === plan.arms[arm].skillBundles[evalCase.skillName].bundleSha256,
				`Run bundle identity mismatch in ${pairKey}`,
			);
			requireValue(
				run.promptSha256 === evalCase.promptSha256 &&
					run.inputManifestSha256 === evalCase.inputManifestSha256 &&
					run.runtimeSnapshotId === plan.runtimeSnapshotId,
				`Run input/runtime identity mismatch in ${pairKey}`,
			);
			runIds.add(run.runId);
			runPaths.add(run.relativePath);
		}
	}
	requireValue(pairKeys.size === plan.evals.length * plan.repetitions, "Plan has missing pairs");
	for (const item of plan.evals) {
		for (let repetition = 1; repetition <= plan.repetitions; repetition += 1)
			requireValue(
				pairKeys.has(`${item.evalKey}#${repetition}`),
				`Missing pair for ${item.evalKey}, repetition ${repetition}`,
			);
	}
}

export function planDigest(plan) {
	const { planSha256: _ignored, ...payload } = plan;
	return canonicalSha256(payload);
}

export function validatePlan(plan) {
	validatePlanShape(plan);
	requireValue(isSha256(plan.planSha256) && plan.planSha256 === planDigest(plan), "Plan SHA-256 mismatch");
}

export async function resolveArtifactRoot(rootArg, { create = false } = {}) {
	const absolute = path.resolve(rootArg);
	if (create) await mkdir(absolute, { recursive: true });
	const stat = await lstat(absolute);
	requireValue(
		!stat.isSymbolicLink() && stat.isDirectory(),
		`Artifact root must be a non-symlink directory: ${absolute}`,
	);
	return realpath(absolute);
}

async function inspectRelativePath(rootReal, relative, { finalKind = "file", createDirectories = false } = {}) {
	const safe = safeRelativePath(relative, "artifact path");
	const parts = safe.split("/");
	let current = rootReal;
	for (let index = 0; index < parts.length; index += 1) {
		current = path.join(current, parts[index]);
		const final = index === parts.length - 1;
		let stat;
		try {
			stat = await lstat(current);
		} catch (error) {
			if (error?.code !== "ENOENT" || !createDirectories || (final && finalKind !== "directory")) throw error;
			await mkdir(current);
			stat = await lstat(current);
		}
		requireValue(!stat.isSymbolicLink(), `Artifact path contains a symlink: ${safe}`);
		if (!final || finalKind === "directory")
			requireValue(stat.isDirectory(), `Artifact path component is not a directory: ${safe}`);
		else requireValue(stat.isFile(), `Artifact is not a regular file: ${safe}`);
	}
	const resolved = await realpath(current);
	const relativeCheck = path.relative(rootReal, resolved);
	requireValue(
		relativeCheck !== ".." && !relativeCheck.startsWith(`..${path.sep}`) && !path.isAbsolute(relativeCheck),
		`Artifact escapes selected root: ${safe}`,
	);
	return current;
}

export async function readWithinRoot(rootReal, relative, maxBytes, label = "Artifact") {
	const filePath = await inspectRelativePath(rootReal, relative);
	const before = await lstat(filePath);
	const handle = await open(
		filePath,
		fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0),
	);
	try {
		const opened = await handle.stat();
		requireValue(
			opened.isFile() && opened.dev === before.dev && opened.ino === before.ino,
			`${label} changed while being opened: ${relative}`,
		);
		requireValue(opened.size <= maxBytes, `${label} exceeds the ${maxBytes}-byte limit: ${relative}`);
		const resolved = await realpath(filePath);
		const relativeCheck = path.relative(rootReal, resolved);
		requireValue(
			relativeCheck !== ".." && !relativeCheck.startsWith(`..${path.sep}`) && !path.isAbsolute(relativeCheck),
			`${label} escapes selected root: ${relative}`,
		);
		return await readHandleBounded(handle, maxBytes, label, relative);
	} finally {
		await handle.close();
	}
}

export async function writeWithinRoot(rootReal, relative, bytes, { overwrite = false } = {}) {
	const safe = safeRelativePath(relative, "output path");
	const parts = safe.split("/");
	const parent = parts.slice(0, -1).join("/");
	if (parent) await inspectRelativePath(rootReal, parent, { finalKind: "directory", createDirectories: true });
	const target = path.join(rootReal, ...parts);
	try {
		const stat = await lstat(target);
		requireValue(!stat.isSymbolicLink() && stat.isFile(), `Refusing to replace unsafe output: ${safe}`);
		requireValue(overwrite, `Output already exists: ${safe}`);
	} catch (error) {
		if (error?.code !== "ENOENT") throw error;
	}
	const parentPath = parent ? path.join(rootReal, ...parent.split("/")) : rootReal;
	const temporary = path.join(parentPath, `.skills-eval-${randomUUID()}.tmp`);
	await writeFile(temporary, bytes, { flag: "wx", mode: 0o600 });
	try {
		if (overwrite) await rename(temporary, target);
		else await rename(temporary, target);
	} catch (error) {
		await unlink(temporary).catch(() => {});
		throw error;
	}
}

export async function readJsonWithinRoot(rootReal, relative, maxBytes, label = "JSON file") {
	const bytes = await readWithinRoot(rootReal, relative, maxBytes, label);
	try {
		return JSON.parse(bytes.toString("utf8"));
	} catch {
		throw new Error(`${label} is not valid JSON: ${relative}`);
	}
}

export async function preparePlanRoot(rootArg) {
	const absolute = path.resolve(rootArg);
	try {
		const stat = await lstat(absolute);
		requireValue(
			!stat.isSymbolicLink() && stat.isDirectory(),
			`Output root must be a non-symlink directory: ${absolute}`,
		);
		const stream = await opendir(absolute);
		try {
			requireValue((await stream.read()) === null, `Output root must be empty: ${absolute}`);
		} finally {
			await stream.close();
		}
	} catch (error) {
		if (error?.code !== "ENOENT") throw error;
		await mkdir(absolute, { recursive: true });
	}
	return resolveArtifactRoot(absolute);
}

export async function readRunRecord(rootReal, descriptor) {
	return readJsonWithinRoot(rootReal, descriptor.relativePath, LIMITS.runRecordBytes, "Run record");
}

export function createRunRecord(plan, descriptor, evalCase) {
	return {
		schemaVersion: SCHEMA_VERSION,
		planSha256: plan.planSha256,
		runId: descriptor.runId,
		evalKey: descriptor.evalKey,
		skillName: evalCase.skillName,
		evalId: evalCase.evalId,
		repetition: descriptor.repetition,
		arm: descriptor.arm,
		skillManifestSha256: descriptor.skillManifestSha256,
		promptSha256: descriptor.promptSha256,
		inputManifestSha256: descriptor.inputManifestSha256,
		runtimeSnapshotId: descriptor.runtimeSnapshotId,
		execution: "not_run",
		output: null,
		assertions: evalCase.assertions.map(({ id }) => ({ id, outcome: "not_run", evidence: null })),
		humanReview: { outcome: "not_run", reviewer: null, notes: null },
		metrics: {
			cost: { value: null, status: "not_run" },
			durationMs: { value: null, status: "not_run" },
			tokens: { value: null, status: "not_run" },
		},
	};
}

export function validateRunRecord(record, plan, descriptor, evalCase) {
	const errors = [];
	const check = (condition, message) => {
		if (!condition) errors.push(message);
	};
	check(
		hasExactKeys(record, [
			"schemaVersion",
			"planSha256",
			"runId",
			"evalKey",
			"skillName",
			"evalId",
			"repetition",
			"arm",
			"skillManifestSha256",
			"promptSha256",
			"inputManifestSha256",
			"runtimeSnapshotId",
			"execution",
			"output",
			"assertions",
			"humanReview",
			"metrics",
		]) && record.schemaVersion === SCHEMA_VERSION,
		"Unsupported or malformed run record",
	);
	if (!isPlainObject(record)) return errors;
	for (const [key, expected] of Object.entries({
		planSha256: plan.planSha256,
		runId: descriptor.runId,
		evalKey: descriptor.evalKey,
		skillName: evalCase.skillName,
		evalId: evalCase.evalId,
		repetition: descriptor.repetition,
		arm: descriptor.arm,
		skillManifestSha256: descriptor.skillManifestSha256,
		promptSha256: descriptor.promptSha256,
		inputManifestSha256: descriptor.inputManifestSha256,
		runtimeSnapshotId: descriptor.runtimeSnapshotId,
	}))
		check(record[key] === expected, `Run identity mismatch: ${key}`);
	check(record.execution === "not_run" || record.execution === "captured_output", "Unsupported execution state");
	if (record.execution === "not_run") check(record.output === null, "not_run record must not name an output artifact");
	if (record.execution === "captured_output") {
		check(
			isPlainObject(record.output) &&
				typeof record.output.path === "string" &&
				record.output.path.startsWith("artifacts/"),
			"Captured run must name an artifact under artifacts/",
		);
		if (isPlainObject(record.output)) {
			check(
				hasExactKeys(record.output, ["path", "sha256", "bytes"]),
				"Captured output must use the pinned artifact fields only",
			);
			try {
				safeRelativePath(record.output.path, "output artifact path");
			} catch (error) {
				errors.push(error.message);
			}
			check(
				isSha256(record.output.sha256) &&
					Number.isSafeInteger(record.output.bytes) &&
					record.output.bytes >= 0 &&
					record.output.bytes <= LIMITS.outputBytes,
				"Invalid output artifact identity",
			);
		}
	}
	const metricNames = ["cost", "durationMs", "tokens"];
	check(hasExactKeys(record.metrics, metricNames), "Metrics are required and must use only pinned fields");
	if (isPlainObject(record.metrics)) {
		for (const name of metricNames) {
			const metric = record.metrics[name];
			check(
				isPlainObject(metric) && metric.value === null && metric.status === "not_run",
				`Unavailable ${name} must be null/not_run`,
			);
		}
	}
	check(
		hasExactKeys(record.humanReview, ["outcome", "reviewer", "notes"]),
		"Human review state is required and must use only pinned fields",
	);
	if (isPlainObject(record.humanReview)) {
		const review = record.humanReview;
		check(["not_run", "passed", "failed"].includes(review.outcome), "Invalid human review outcome");
		if (review.outcome === "not_run")
			check(review.reviewer === null && review.notes === null, "not_run human review must have null reviewer/notes");
		else
			check(
				typeof review.reviewer === "string" &&
					review.reviewer.trim().length > 0 &&
					typeof review.notes === "string" &&
					review.notes.trim().length > 0,
				"Completed human review requires reviewer and notes",
			);
	}
	const expectedIds = evalCase.assertions.map(({ id }) => id);
	check(Array.isArray(record.assertions), "Run assertions are required");
	if (Array.isArray(record.assertions)) {
		const ids = record.assertions.map((item) => item?.id);
		check(canonicalJson(ids) === canonicalJson(expectedIds), "Run assertion IDs/order do not match the pinned eval");
		for (const assertion of record.assertions) {
			check(
				hasExactKeys(assertion, ["id", "outcome", "evidence"]) &&
					["passed", "failed", "not_run"].includes(assertion.outcome),
				`Invalid assertion outcome: ${String(assertion?.id)}`,
			);
			check(
				assertion?.evidence === null || (typeof assertion?.evidence === "string" && assertion.evidence.length <= 500),
				`Invalid assertion evidence: ${String(assertion?.id)}`,
			);
			if (record.execution === "not_run")
				check(
					assertion?.outcome === "not_run" && assertion?.evidence === null,
					`not_run assertion must remain not_run: ${String(assertion?.id)}`,
				);
		}
	}
	return errors;
}

export function outcomeForAssertions(assertions) {
	if (!assertions.length || assertions.every((assertion) => assertion.outcome === "not_run")) return "not_run";
	return assertions.some((assertion) => assertion.outcome !== "passed") ? "failed" : "passed";
}

export function verifyRecordedAssertions(recorded, computed) {
	return canonicalJson(recorded) === canonicalJson(computed);
}

export function planRuns(plan) {
	return plan.pairs.flatMap((pair) => pair.armOrder.map((arm) => pair.runs[arm]));
}

export function runRelativePath(skillName, evalId, repetition, arm) {
	const evalSegment = `eval-${String(evalId)}`;
	return `runs/${skillName}/${evalSegment}/rep-${String(repetition).padStart(3, "0")}/${arm}.json`;
}

export function makeRunDescriptor({ evalCase, repetition, arm, bundle, runtimeSnapshotId }) {
	const slug = String(evalCase.evalId);
	const runId = `${evalCase.skillName}-eval-${slug}-r${repetition}-${arm}`;
	return {
		runId,
		relativePath: runRelativePath(evalCase.skillName, evalCase.evalId, repetition, arm),
		evalKey: evalCase.evalKey,
		evalId: evalCase.evalId,
		skillName: evalCase.skillName,
		repetition,
		arm,
		skillManifestSha256: bundle.bundleSha256,
		promptSha256: evalCase.promptSha256,
		inputManifestSha256: evalCase.inputManifestSha256,
		runtimeSnapshotId,
	};
}

export async function readPlan(rootReal) {
	const plan = await readJsonWithinRoot(rootReal, "plan.json", LIMITS.reportBytes, "Plan");
	validatePlan(plan);
	return plan;
}

export function validatePlanForReport(plan) {
	try {
		validatePlan(plan);
		return [];
	} catch (error) {
		return [error.message];
	}
}

export async function readSourceOutput(filePath) {
	const absolute = path.resolve(filePath);
	return readRegularFile(absolute, LIMITS.outputBytes, "Captured output");
}

export async function artifactRelativePath(rootReal, relative) {
	const filePath = await inspectRelativePath(rootReal, relative);
	return filePath;
}

export async function ensureArtifactDirectories(rootReal) {
	await inspectRelativePath(rootReal, "artifacts", { finalKind: "directory", createDirectories: true });
}

export async function writeRunRecord(rootReal, descriptor, record) {
	await writeWithinRoot(rootReal, descriptor.relativePath, Buffer.from(`${JSON.stringify(record, null, 2)}\n`), {
		overwrite: true,
	});
}

export async function writeNewPlanFile(rootReal, relative, data) {
	const safe = safeRelativePath(relative, "plan output path");
	const parent = safe.split("/").slice(0, -1).join("/");
	if (parent) await inspectRelativePath(rootReal, parent, { finalKind: "directory", createDirectories: true });
	const filePath = path.join(rootReal, ...safe.split("/"));
	await writeFile(filePath, data, { flag: "wx", mode: 0o600 });
}

export async function assertInputFixtureDigest(bundle, fixtureSha256, skillName) {
	const evalFile = bundle.files.find((file) => file.path === "evals/evals.json");
	requireValue(
		evalFile && evalFile.sha256 === fixtureSha256,
		`Pinned eval fixture differs from candidate bundle for ${skillName}`,
	);
}

export function getAssertionOutcome(assertionRecords) {
	return outcomeForAssertions(assertionRecords);
}

export async function getPlanDescriptor(rootReal, runRelative) {
	const safe = safeRelativePath(runRelative, "run record path");
	const plan = await readPlan(rootReal);
	for (const pair of plan.pairs) {
		for (const arm of ["baseline", "candidate"]) {
			const descriptor = pair.runs[arm];
			if (descriptor.relativePath === safe)
				return { plan, descriptor, evalCase: plan.evals.find((item) => item.evalKey === descriptor.evalKey) };
		}
	}
	throw new Error(`Run record is not part of the pinned plan: ${safe}`);
}

export async function sourcePathIsRegular(filePath) {
	const stat = await lstat(path.resolve(filePath));
	return !stat.isSymbolicLink() && stat.isFile();
}

export async function outputPathWithinRoot(rootReal, record) {
	if (!isPlainObject(record.output)) throw new Error("Captured run has no output identity");
	return readWithinRoot(rootReal, record.output.path, LIMITS.outputBytes, "Raw output artifact");
}

export function verifyOutputDigest(record, bytes) {
	return record.output.bytes === bytes.length && record.output.sha256 === sha256(bytes);
}

export function validateAssertionsForNotRun(record, evalCase) {
	const expected = evalCase.assertions.map(({ id }) => ({ id, outcome: "not_run", evidence: null }));
	return canonicalJson(record.assertions) === canonicalJson(expected);
}

export async function writeReportFile(rootReal, relative, report) {
	const safe = safeRelativePath(relative, "report output path");
	const reservedAlias = safe.toLowerCase();
	requireValue(
		reservedAlias !== "plan.json" &&
			!["runs", "artifacts", "snapshots"].some(
				(prefix) => reservedAlias === prefix || reservedAlias.startsWith(`${prefix}/`),
			),
		"Report output targets a reserved evidence path",
	);
	const bytes = Buffer.from(`${JSON.stringify(report, null, 2)}\n`);
	requireValue(bytes.length <= LIMITS.reportBytes, "Report exceeds the size limit");
	await writeWithinRoot(rootReal, relative, bytes, { overwrite: true });
}

export async function readCaptureSource(filePath) {
	return readSourceOutput(filePath);
}

export async function writeCapturedArtifact(rootReal, runId, bytes) {
	await ensureArtifactDirectories(rootReal);
	const relative = `artifacts/${runId}.txt`;
	const target = path.join(rootReal, ...relative.split("/"));
	const handle = await open(target, "wx", 0o600);
	try {
		await handle.writeFile(bytes);
	} finally {
		await handle.close();
	}
	return { path: relative, sha256: sha256(bytes), bytes: bytes.length };
}

export function captureAssertions(evalCase, outputBytes) {
	const parsed = parseDecisionManifest(outputBytes.toString("utf8"));
	return evaluateAssertions(evalCase.assertions, parsed.manifest, parsed.error);
}

export function computePlanDigest(plan) {
	plan.planSha256 = planDigest(plan);
	return plan;
}

export async function listDirectoryEntries(directoryPath) {
	return readdir(directoryPath);
}
