import path from "node:path";
import {
	assertInputFixtureDigest,
	computePlanDigest,
	createRunRecord,
	loadEvalFixture,
	makeRunDescriptor,
	parseArgs,
	planRuns,
	preparePlanRoot,
	requireFlags,
	SCHEMA_VERSION,
	scanSkillBundle,
	validatePlan,
	writeNewPlanFile,
	writeSkillBundleSnapshot,
} from "./lib.mjs";

function parseRepetitions(value) {
	const parsed = Number(value);
	if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 10) {
		throw new Error("--repetitions must be an integer from 1 through 10");
	}
	return parsed;
}

async function main() {
	const args = parseArgs(process.argv.slice(2), {
		repeated: ["eval-file"],
		boolean: ["all-evals"],
		allowed: [
			"baseline-root",
			"candidate-root",
			"runtime-snapshot-id",
			"output-root",
			"eval-file",
			"repetitions",
			"all-evals",
		],
	});
	requireFlags(args, ["baseline-root", "candidate-root", "runtime-snapshot-id", "output-root"]);
	if (!Array.isArray(args["eval-file"]) || args["eval-file"].length === 0)
		throw new Error("Provide at least one --eval-file");
	if (args["runtime-snapshot-id"].length > 256 || !args["runtime-snapshot-id"].trim())
		throw new Error("--runtime-snapshot-id must be a non-empty caller-supplied identity of at most 256 characters");
	const repetitions = args.repetitions === undefined ? 1 : parseRepetitions(args.repetitions);
	const baselineRoot = path.resolve(args["baseline-root"]);
	const candidateRoot = path.resolve(args["candidate-root"]);

	const fixtureRows = [];
	const skillNames = new Set();
	for (const evalFile of args["eval-file"]) {
		const fixture = await loadEvalFixture(evalFile, candidateRoot);
		if (skillNames.has(fixture.skillName))
			throw new Error(`Only one eval fixture per skill is supported: ${fixture.skillName}`);
		skillNames.add(fixture.skillName);
		fixtureRows.push({ ...fixture, evalFile: path.resolve(evalFile) });
	}

	const evals = [];
	const evalFixtureSources = [];
	for (const fixture of fixtureRows) {
		const selected = fixture.evals.filter((item) => args["all-evals"] || item.initialCohort);
		if (selected.length === 0)
			throw new Error(`No ${args["all-evals"] ? "" : "initial-cohort "}evals selected for ${fixture.skillName}`);
		evalFixtureSources.push({
			skillName: fixture.skillName,
			fixtureSha256: fixture.fixtureSha256,
			selectedEvalKeys: selected.map((item) => item.evalKey),
		});
		evals.push(...selected.map(({ initialCohort: _initialCohort, ...item }) => item));
	}
	if (evals.length > 100) throw new Error("Selected eval count exceeds the 100-case limit");

	const orderedSkillNames = [...skillNames].sort();
	const baselineBundles = {};
	const candidateBundles = {};
	for (const skillName of orderedSkillNames) {
		baselineBundles[skillName] = await scanSkillBundle(baselineRoot, skillName);
		candidateBundles[skillName] = await scanSkillBundle(candidateRoot, skillName);
		const source = evalFixtureSources.find((item) => item.skillName === skillName);
		await assertInputFixtureDigest(candidateBundles[skillName], source.fixtureSha256, skillName);
	}

	const skillComparisons = {};
	for (const skillName of orderedSkillNames) {
		const baseline = baselineBundles[skillName];
		const candidate = candidateBundles[skillName];
		skillComparisons[skillName] = {
			bundleChanged: baseline.bundleSha256 !== candidate.bundleSha256,
			instructionTreeChanged: baseline.instructionTreeSha256 !== candidate.instructionTreeSha256,
			entrypointChanged: baseline.entrypointSha256 !== candidate.entrypointSha256,
		};
	}

	const pairs = [];
	for (let evalIndex = 0; evalIndex < evals.length; evalIndex += 1) {
		const evalCase = evals[evalIndex];
		for (let repetition = 1; repetition <= repetitions; repetition += 1) {
			const baselineFirst = (evalIndex + repetition - 1) % 2 === 0;
			const armOrder = baselineFirst ? ["baseline", "candidate"] : ["candidate", "baseline"];
			const runs = {};
			for (const arm of ["baseline", "candidate"]) {
				const bundle = arm === "baseline" ? baselineBundles[evalCase.skillName] : candidateBundles[evalCase.skillName];
				runs[arm] = makeRunDescriptor({
					evalCase,
					repetition,
					arm,
					bundle,
					runtimeSnapshotId: args["runtime-snapshot-id"],
				});
			}
			pairs.push({
				pairId: `${evalCase.evalKey}-r${repetition}`,
				evalKey: evalCase.evalKey,
				repetition,
				armOrder,
				runs,
			});
		}
	}

	const plan = computePlanDigest({
		schemaVersion: SCHEMA_VERSION,
		createdAt: new Date().toISOString(),
		runtimeSnapshotId: args["runtime-snapshot-id"],
		repetitions,
		arms: {
			baseline: { skillBundles: baselineBundles },
			candidate: { skillBundles: candidateBundles },
		},
		skillComparisons,
		evalFixtureSources,
		evals,
		pairs,
		execution: "not_run",
		evidenceLimits: [
			"Planning only: no model, agent, task, or provider execution occurred.",
			"The caller-supplied runtimeSnapshotId is an identity label; this tool does not verify or freeze runtime contents.",
			"decision_manifest assertions are structural evidence and do not establish prose correctness or skill quality.",
			"Human review is required; no scalar quality score or speedup is computed.",
		],
	});
	validatePlan(plan);

	const outputRoot = await preparePlanRoot(args["output-root"]);
	for (const arm of ["baseline", "candidate"]) {
		const sourceRoot = arm === "baseline" ? baselineRoot : candidateRoot;
		for (const skillName of orderedSkillNames) {
			await writeSkillBundleSnapshot(sourceRoot, outputRoot, arm, plan.arms[arm].skillBundles[skillName]);
		}
	}
	await writeNewPlanFile(outputRoot, "plan.json", Buffer.from(`${JSON.stringify(plan, null, 2)}\n`));
	const evalByKey = new Map(evals.map((item) => [item.evalKey, item]));
	for (const descriptor of planRuns(plan)) {
		const evalCase = evalByKey.get(descriptor.evalKey);
		const runRecord = createRunRecord(plan, descriptor, evalCase);
		await writeNewPlanFile(outputRoot, descriptor.relativePath, Buffer.from(`${JSON.stringify(runRecord, null, 2)}\n`));
	}

	console.log(
		JSON.stringify(
			{
				planSha256: plan.planSha256,
				outputRoot,
				plannedPairs: plan.pairs.length,
				runRecords: planRuns(plan).map(({ runId, relativePath, arm, evalKey, repetition }) => ({
					runId,
					relativePath,
					arm,
					evalKey,
					repetition,
				})),
				skillComparisons: plan.skillComparisons,
				execution: "not_run",
			},
			null,
			2,
		),
	);
}

main().catch((error) => {
	console.error(`skills-eval plan: ${error.message}`);
	process.exitCode = 1;
});
