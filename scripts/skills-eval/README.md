# Offline skill-eval tooling

This is a planning, user-supplied capture, and offline verification tool. It does not start a model, agent, task, provider, or network request. `capture.mjs` only ingests the response bytes named by `--output`.

The planner pins complete baseline and candidate skill bundles, including `SKILL.md`, references/examples, and each bundle's eval fixture. It also pins each selected fixture, prompt, input-file manifest, arm, repetition, and a caller-supplied common `runtimeSnapshotId`. Paired records are counterbalanced by eval and repetition and start with `execution: "not_run"`.

The plan copies the bounded skill bytes to `snapshots/<arm>/<skill-name>/` below the selected artifact root. The report re-scans those copies and rejects missing or changed bytes against the pinned manifests, so a future capture can be checked against the exact planned skill contents. Reads reject symlinks and non-regular files, use non-blocking opens for race-resistant FIFO handling, and enforce byte limits. These checks are not a hard real-time guarantee or a filesystem sandbox.

`runtimeSnapshotId` is only a caller-supplied equality label. This tool does not inspect or freeze runtime, model, tool, permission, or configuration contents. Supply the same truthful identity for both arms; do not claim it independently proves a common runtime.

## Plan

Set `BASELINE_ROOT` and `CANDIDATE_ROOT` to directories containing the skill directories (for example, a `skills/` directory). Each `--eval-file` must be the corresponding candidate file at `<CANDIDATE_ROOT>/<skill-name>/evals/evals.json`. The output root must be empty or not yet exist.

```sh
node scripts/skills-eval/plan.mjs \
  --baseline-root "$BASELINE_ROOT" \
  --candidate-root "$CANDIDATE_ROOT" \
  --runtime-snapshot-id "$COMMON_RUNTIME_SNAPSHOT_ID" \
  --output-root "$EVAL_ARTIFACT_ROOT" \
  --eval-file "$CANDIDATE_ROOT/team-lead/evals/evals.json" \
  --eval-file "$CANDIDATE_ROOT/create-agent/evals/evals.json" \
  --repetitions 2
```

Use `--all-evals` to select fixture cases outside the initial cohort. Repetitions are limited to 1–10. Plans and run records are created with `execution: "not_run"`; this is not evidence of a model run.

## Capture user-supplied response bytes

Save an authorized response yourself, then pass its path to capture. The command does not create that response or invoke a provider. Run paths are relative to the plan and must match an existing record:

```sh
node scripts/skills-eval/capture.mjs \
  --root "$EVAL_ARTIFACT_ROOT" \
  --run runs/team-lead/eval-1/rep-001/baseline.json \
  --output "$USER_SUPPLIED_RESPONSE_BYTES"
```

The bytes are retained as `artifacts/<run-id>.txt`, with their size and SHA-256 recorded. A response must contain exactly one fenced `decision_manifest` JSON object for structural checks. A structurally failed response is retained as supplied evidence and the report fails its assertions; structural checks do not establish prose correctness.

## Offline report

```sh
node scripts/skills-eval/report.mjs \
  --root "$EVAL_ARTIFACT_ROOT" \
  --output report.json
```

The report verifies the plan digest, skill snapshots, run-record identities, captured output digests, and recorded structural assertions. Report outputs cannot overwrite the pinned plan or the runs, artifacts, and snapshots namespaces. A planned `not_run` record is legitimate and stays `not_run`; a missing or tampered record/artifact fails closed. A pair with only one captured output is marked `incomplete_pairing` and the command exits nonzero. A complete structural report still requires human review; `humanReviewRequired` stays true to identify that requirement; inspect the separate recorded review outcomes for completion.

Unknown cost, duration, and token metrics remain `null` with `not_run` status. The report does not produce a scalar quality score, speedup, cost attribution, or model-behavior conclusion. Machine assertions validate declared structure only; review the raw output and natural-language rubric independently. Fixture responses used in tests are explicitly synthetic fixture data, not real skill-behavior evidence.

## Focused checks

```sh
node --check scripts/skills-eval/lib.mjs
node --check scripts/skills-eval/plan.mjs
node --check scripts/skills-eval/capture.mjs
node --check scripts/skills-eval/report.mjs
./node_modules/.bin/vitest run test/behavior/skills-eval-harness.test.ts
./node_modules/.bin/biome check scripts/skills-eval test/behavior/skills-eval-harness.test.ts
```
