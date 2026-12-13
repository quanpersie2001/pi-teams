import {
	captureAssertions,
	getPlanDescriptor,
	parseArgs,
	readCaptureSource,
	readRunRecord,
	requireFlags,
	resolveArtifactRoot,
	validateRunRecord,
	writeCapturedArtifact,
	writeRunRecord,
} from "./lib.mjs";

async function main() {
	const args = parseArgs(process.argv.slice(2), { allowed: ["root", "run", "output"] });
	requireFlags(args, ["root", "run", "output"]);
	const rootReal = await resolveArtifactRoot(args.root);
	const { plan, descriptor, evalCase } = await getPlanDescriptor(rootReal, args.run);
	const record = await readRunRecord(rootReal, descriptor);
	const identityErrors = validateRunRecord(record, plan, descriptor, evalCase);
	if (identityErrors.length > 0) throw new Error(`Run record is invalid: ${identityErrors.join("; ")}`);
	if (record.execution !== "not_run" || record.output !== null)
		throw new Error("Only a prepared not_run record can receive a captured output");

	const outputBytes = await readCaptureSource(args.output);
	const output = await writeCapturedArtifact(rootReal, descriptor.runId, outputBytes);
	record.execution = "captured_output";
	record.output = output;
	record.assertions = captureAssertions(evalCase, outputBytes);
	const updatedErrors = validateRunRecord(record, plan, descriptor, evalCase);
	if (updatedErrors.length > 0) throw new Error(`Captured run is invalid: ${updatedErrors.join("; ")}`);
	await writeRunRecord(rootReal, descriptor, record);
	console.log(
		JSON.stringify(
			{
				runId: descriptor.runId,
				execution: record.execution,
				output: record.output,
				structuralAssertions: record.assertions,
				humanReview: record.humanReview,
				metrics: record.metrics,
			},
			null,
			2,
		),
	);
}

main().catch((error) => {
	console.error(`skills-eval capture: ${error.message}`);
	process.exitCode = 1;
});
