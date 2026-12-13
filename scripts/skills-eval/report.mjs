import {
	evaluateAssertions,
	outcomeForAssertions,
	outputPathWithinRoot,
	parseArgs,
	parseDecisionManifest,
	planRuns,
	readPlan,
	readRunRecord,
	requireFlags,
	resolveArtifactRoot,
	validateRunRecord,
	verifyOutputDigest,
	verifyRecordedAssertions,
	verifySkillBundleSnapshot,
	writeReportFile,
} from "./lib.mjs";

function emptyChecks(evalCase) {
	return evalCase.assertions.map(({ id }) => ({ id, outcome: "not_run", evidence: null }));
}

function reportRunBase(descriptor, evalCase, record = null) {
	return {
		runId: descriptor.runId,
		evalKey: descriptor.evalKey,
		evalId: evalCase.evalId,
		skillName: evalCase.skillName,
		repetition: descriptor.repetition,
		arm: descriptor.arm,
		skillManifestSha256: descriptor.skillManifestSha256,
		promptSha256: descriptor.promptSha256,
		inputManifestSha256: descriptor.inputManifestSha256,
		runtimeSnapshotId: descriptor.runtimeSnapshotId,
		execution: record?.execution === "captured_output" ? "captured_output" : "not_run",
		artifact: { verification: "not_run", sha256: null, bytes: null },
		structuralAssertions: { outcome: "not_run", checks: emptyChecks(evalCase) },
		humanReview: record?.humanReview ?? { outcome: "not_run", reviewer: null, notes: null },
		metrics: record?.metrics ?? {
			cost: { value: null, status: "not_run" },
			durationMs: { value: null, status: "not_run" },
			tokens: { value: null, status: "not_run" },
		},
		runRecordStatus: "missing",
	};
}

function missingErrno(error) {
	return error?.code === "ENOENT" || error?.code === "ENOTDIR";
}

async function main() {
	const args = parseArgs(process.argv.slice(2), { allowed: ["root", "output"] });
	requireFlags(args, ["root"]);
	const outputPath = args.output ?? "report.json";
	const rootReal = await resolveArtifactRoot(args.root);
	const plan = await readPlan(rootReal);
	const errors = [];
	const runSummaries = [];
	const recordValidity = new Map();
	const outputValidity = new Map();
	const evalByKey = new Map(plan.evals.map((item) => [item.evalKey, item]));
	for (const arm of ["baseline", "candidate"]) {
		for (const [skillName, bundle] of Object.entries(plan.arms[arm].skillBundles)) {
			try {
				await verifySkillBundleSnapshot(rootReal, arm, bundle);
			} catch (error) {
				errors.push(`Pinned ${arm} skill snapshot is missing or invalid for ${skillName}: ${error.message}`);
			}
		}
	}

	for (const descriptor of planRuns(plan)) {
		const evalCase = evalByKey.get(descriptor.evalKey);
		let record;
		try {
			record = await readRunRecord(rootReal, descriptor);
		} catch (error) {
			const message = missingErrno(error)
				? `Missing expected run record: ${descriptor.relativePath}`
				: `Cannot read run record ${descriptor.relativePath}: ${error.message}`;
			errors.push(message);
			recordValidity.set(descriptor.runId, false);
			outputValidity.set(descriptor.runId, "invalid");
			runSummaries.push(reportRunBase(descriptor, evalCase));
			continue;
		}

		const summary = reportRunBase(descriptor, evalCase, record);
		const identityErrors = validateRunRecord(record, plan, descriptor, evalCase);
		if (identityErrors.length > 0) {
			for (const message of identityErrors) errors.push(`${descriptor.relativePath}: ${message}`);
			summary.runRecordStatus = "invalid";
			recordValidity.set(descriptor.runId, false);
			outputValidity.set(descriptor.runId, "invalid");
			runSummaries.push(summary);
			continue;
		}
		summary.runRecordStatus = "valid";
		recordValidity.set(descriptor.runId, true);

		if (record.execution === "not_run") {
			summary.execution = "not_run";
			summary.structuralAssertions = { outcome: "not_run", checks: record.assertions };
			outputValidity.set(descriptor.runId, "not_run");
			runSummaries.push(summary);
			continue;
		}

		let outputBytes;
		try {
			outputBytes = await outputPathWithinRoot(rootReal, record);
		} catch (error) {
			errors.push(`${descriptor.relativePath}: raw output artifact is missing or unsafe: ${error.message}`);
			summary.artifact = {
				verification: "failed",
				sha256: record.output?.sha256 ?? null,
				bytes: record.output?.bytes ?? null,
			};
			summary.structuralAssertions = { outcome: "not_run", checks: emptyChecks(evalCase) };
			outputValidity.set(descriptor.runId, "invalid");
			runSummaries.push(summary);
			continue;
		}
		if (!verifyOutputDigest(record, outputBytes)) {
			errors.push(`${descriptor.relativePath}: raw output digest/size mismatch`);
			summary.artifact = { verification: "failed", sha256: record.output.sha256, bytes: record.output.bytes };
			summary.structuralAssertions = { outcome: "not_run", checks: emptyChecks(evalCase) };
			outputValidity.set(descriptor.runId, "invalid");
			runSummaries.push(summary);
			continue;
		}

		summary.artifact = { verification: "verified", sha256: record.output.sha256, bytes: record.output.bytes };
		const parsed = parseDecisionManifest(outputBytes.toString("utf8"));
		const checks = evaluateAssertions(evalCase.assertions, parsed.manifest, parsed.error);
		if (!verifyRecordedAssertions(record.assertions, checks)) {
			errors.push(`${descriptor.relativePath}: recorded assertion outcomes do not match the pinned output checks`);
		}
		summary.structuralAssertions = { outcome: outcomeForAssertions(checks), checks };
		outputValidity.set(descriptor.runId, "verified");
		runSummaries.push(summary);
	}

	const pairs = plan.pairs.map((pair) => {
		const baseline = pair.runs.baseline;
		const candidate = pair.runs.candidate;
		const recordsComplete = recordValidity.get(baseline.runId) === true && recordValidity.get(candidate.runId) === true;
		const baselineOutput = outputValidity.get(baseline.runId);
		const candidateOutput = outputValidity.get(candidate.runId);
		let capturedOutputPairing = "partial";
		if (baselineOutput === "invalid" || candidateOutput === "invalid") capturedOutputPairing = "failed";
		else if (baselineOutput === "not_run" && candidateOutput === "not_run") capturedOutputPairing = "not_run";
		else if (baselineOutput === "verified" && candidateOutput === "verified") capturedOutputPairing = "complete";
		return {
			pairId: pair.pairId,
			evalKey: pair.evalKey,
			repetition: pair.repetition,
			armOrder: pair.armOrder,
			baselineRunId: baseline.runId,
			candidateRunId: candidate.runId,
			runRecords: recordsComplete ? "complete" : "incomplete",
			capturedOutputs: capturedOutputPairing,
		};
	});

	const structuralFailures = runSummaries.some((run) => run.structuralAssertions.outcome === "failed");
	const incompleteCapturedPair = pairs.some((pair) => pair.capturedOutputs === "partial");
	const allNotRun = runSummaries.length > 0 && runSummaries.every((run) => run.execution === "not_run");
	const humanReviewPending = runSummaries.some((run) => run.humanReview.outcome === "not_run");
	let reportStatus = "human_review_recorded";
	if (errors.length > 0) reportStatus = "validation_failed";
	else if (structuralFailures) reportStatus = "structural_assertions_failed";
	else if (allNotRun) reportStatus = "not_run";
	else if (incompleteCapturedPair) reportStatus = "incomplete_pairing";
	else if (humanReviewPending) reportStatus = "human_review_required";

	const report = {
		schemaVersion: 1,
		planSha256: plan.planSha256,
		runtimeSnapshotId: plan.runtimeSnapshotId,
		reportStatus,
		verification: {
			integrity: errors.length === 0 ? "passed" : "failed",
			runRecordPairing: pairs.every((pair) => pair.runRecords === "complete") ? "complete" : "incomplete",
			capturedOutputPairing: pairs.every((pair) => pair.capturedOutputs === "complete")
				? "complete"
				: pairs.every((pair) => pair.capturedOutputs === "not_run")
					? "not_run"
					: pairs.some((pair) => pair.capturedOutputs === "failed")
						? "failed"
						: "partial",
			errors,
		},
		humanReviewRequired: true,
		runs: runSummaries,
		pairs,
		evidenceLimits: [
			"decision_manifest checks validate declared structural fields only; they do not establish that prose is semantically correct or that a skill caused an outcome.",
			"Human review of the captured raw outputs is required. not_run is never converted to passed.",
			"This offline report makes no composite quality, speedup, provider-cost, duration, token, or behavior claim.",
			"The caller-supplied runtimeSnapshotId is compared for equality but the runtime contents are not independently verified.",
		],
	};
	await writeReportFile(rootReal, outputPath, report);
	console.log(JSON.stringify({ reportPath: outputPath, reportStatus, verification: report.verification }, null, 2));
	if (errors.length > 0 || structuralFailures || incompleteCapturedPair) process.exitCode = 1;
}

main().catch((error) => {
	console.error(`skills-eval report: ${error.message}`);
	process.exitCode = 1;
});
