import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runAcceptedOutcomeBenchmark } from "../helpers/accepted-outcome-benchmark.js";

const faults = vi.hoisted(() => ({
	failSetup: false,
	createdRoot: "",
	read: "normal" as "normal" | "missing" | "invalid",
}));
vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	return {
		...actual,
		mkdtempSync: (...args: Parameters<typeof actual.mkdtempSync>) => {
			const root = actual.mkdtempSync(...args);
			faults.createdRoot = String(root);
			return root;
		},
		mkdirSync: (...args: Parameters<typeof actual.mkdirSync>) => {
			if (faults.failSetup) throw new Error("forced setup failure");
			return actual.mkdirSync(...args);
		},
	};
});
vi.mock("../../extension-src/pi-teams/pi/task-artifact-host.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../extension-src/pi-teams/pi/task-artifact-host.js")>();
	return {
		...actual,
		createTaskArtifactHost: (...args: Parameters<typeof actual.createTaskArtifactHost>) => {
			const host = actual.createTaskArtifactHost(...args);
			return {
				...host,
				read: (...params: Parameters<typeof host.read>) => {
					if (faults.read === "invalid") throw new Error("invalid artifact digest");
					if (faults.read === "missing") return Promise.resolve(undefined);
					return host.read(...params);
				},
			};
		},
	};
});
afterEach(() => {
	faults.failSetup = false;
	faults.read = "normal";
});

const EXPECTED_KEYS = ["alpha", "bravo", "charlie", "delta", "integration"];

describe("local accepted-outcome orchestration benchmark", () => {
	it("cleans the created temporary root when setup fails before service creation", async () => {
		faults.failSetup = true;
		await expect(runAcceptedOutcomeBenchmark({ configuredWorkers: 1 })).rejects.toThrow("forced setup failure");
		expect(faults.createdRoot).not.toBe("");
		expect(existsSync(faults.createdRoot)).toBe(false);
	});
	it.each(["missing", "invalid"] as const)("reports %s promoted artifacts without accepting them", async (failure) => {
		faults.read = failure;
		const result = await runAcceptedOutcomeBenchmark({ configuredWorkers: 2 });
		expect(result.report.acceptedCount).toBe(0);
		expect(result.report.rejectedOutcomes).toHaveLength(4);
		for (const rejected of result.report.rejectedOutcomes)
			expect(rejected.reason).toBe(failure === "missing" ? "promoted_result_missing" : "promoted_manifest_invalid");
		expect(result.taskObservations.find((task) => task.taskKey === "integration")?.statusBeforeTeardown).toBe(
			"pending",
		);
		expect(result.teardownVerified).toBe(true);
	});

	it.each([1, 2, 4] as const)(
		"accepts five artifact-validated outcomes with %s worker identities",
		async (configuredWorkers) => {
			const result = await runAcceptedOutcomeBenchmark({ configuredWorkers });
			const { report } = result;
			expect(result.teardownVerified).toBe(true);
			expect(report).toMatchObject({
				benchmarkKind: "synthetic_lifecycle",
				configuredWorkers,
				acceptedCount: 5,
				providerCost: null,
				costPerAcceptedTask: null,
				providerCostAvailability: "unavailable_fake_backend_has_no_billing",
				providerPerformanceClaim: false,
			});
			expect(report.datasetVersion).toBe("accepted-outcomes-v1");
			expect(report.datasetHash).toMatch(/^[a-f0-9]{64}$/);
			expect(report.syntheticTiming).toContain("synthetic only");
			expect(report.interpretation).toContain("does not satisfy real-provider/A-B skill performance measurement");
			expect(report.elapsedMs).toBeGreaterThanOrEqual(0);
			expect(report.msPerAcceptedTask).toBeCloseTo(report.elapsedMs / report.acceptedCount, 3);

			const outcomes = report.acceptedOutcomes;
			expect(outcomes.map(({ taskKey }) => taskKey).sort()).toEqual(EXPECTED_KEYS);
			expect(new Set(outcomes.map(({ taskId }) => taskId)).size).toBe(5);
			expect(new Set(outcomes.map(({ runId }) => runId)).size).toBe(5);
			for (const outcome of outcomes) {
				expect(outcome.requirementRevision).toBe(1);
				expect(outcome.artifactDigest).toMatch(/^[a-f0-9]{64}$/);
				expect(outcome.artifactPath).toContain(`/tasks/${outcome.taskId}/artifacts/`);
				expect(result.workerNames).toContain(outcome.workerName);
				expect(outcome.membershipId).not.toBe("");
			}

			expect(report.observedPeakActiveWorkers).toBe(configuredWorkers);
			expect(report.observedPeakActiveWorkers).toBeLessThanOrEqual(configuredWorkers);
			expect(new Set(outcomes.map(({ workerName }) => workerName))).toEqual(new Set(result.workerNames));
			for (const workerName of result.workerNames) {
				const memberships = new Set(
					outcomes.filter((outcome) => outcome.workerName === workerName).map((outcome) => outcome.membershipId),
				);
				expect(memberships.size).toBe(1);
			}

			expect(result.dependencyGateEnforced).toBe(true);
			expect(result.taskObservations).toHaveLength(5);
			for (const observation of result.taskObservations) {
				expect(observation.statusBeforeTeardown).toBe("completed");
				expect(observation.attemptStatus).toBe("completed");
				expect(observation.runStatus).toBe("completed");
				expect(observation.artifactWasReadAndValidated).toBe(true);
				expect(observation.accepted).toBe(true);
				expect(observation.blockedBy).toEqual([]);
			}

			const normalized = outcomes
				.map(({ taskKey, requirementRevision, artifactDigest }) => ({ taskKey, requirementRevision, artifactDigest }))
				.sort((a, b) => a.taskKey.localeCompare(b.taskKey));
			const items = [
				{ key: "alpha", value: 11 },
				{ key: "bravo", value: 23 },
				{ key: "charlie", value: 37 },
				{ key: "delta", value: 41 },
			];
			const expected = items.map((item) => ({
				taskKey: item.key,
				requirementRevision: 1,
				artifactDigest: createHash("sha256")
					.update(JSON.stringify({ datasetVersion: "accepted-outcomes-v1", ...item }))
					.digest("hex"),
			}));
			expected.push({
				taskKey: "integration",
				requirementRevision: 1,
				artifactDigest: createHash("sha256")
					.update(JSON.stringify({ datasetVersion: "accepted-outcomes-v1", values: items, total: 112 }))
					.digest("hex"),
			});
			expect(normalized).toEqual(expected);
		},
	);

	it("rejects a completed run with corrupt output and leaves integration dependency-blocked", async () => {
		const result = await runAcceptedOutcomeBenchmark({ configuredWorkers: 2, corruptTaskKey: "alpha" });
		const { report } = result;

		expect(result.teardownVerified).toBe(true);
		expect(report.acceptedCount).toBe(3);
		expect(report.acceptedOutcomes.map(({ taskKey }) => taskKey).sort()).toEqual(["bravo", "charlie", "delta"]);
		expect(report.rejectedOutcomes).toHaveLength(1);
		expect(report.rejectedOutcomes[0]).toMatchObject({ taskKey: "alpha", reason: "dataset_oracle_mismatch" });
		const rejected = result.taskObservations.find(({ taskKey }) => taskKey === "alpha");
		expect(rejected).toMatchObject({
			statusBeforeTeardown: "in_progress",
			attemptStatus: "completed",
			runStatus: "completed",
			artifactWasReadAndValidated: true,
			accepted: false,
		});

		const integration = result.taskObservations.find(({ taskKey }) => taskKey === "integration");
		expect(integration).toMatchObject({
			statusBeforeTeardown: "pending",
			accepted: false,
			artifactWasReadAndValidated: false,
		});
		expect(integration?.blockedBy).toContain(rejected?.taskCode);
		expect(integration?.attemptStatus).toBeUndefined();
		expect(report.providerCost).toBeNull();
		expect(report.costPerAcceptedTask).toBeNull();
	});
});
