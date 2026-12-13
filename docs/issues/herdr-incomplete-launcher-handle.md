# HerdR: incomplete launcher identity blocks lifecycle and review admission

**Status:** consumer-side fix implemented in the workspace; historical startup cause and live HerdR validation remain unestablished. The installed npm package is not updated by this source change. Keep uncertain existing receipts protected and use headless for current work. Ownership checks are not weakened.

## Observed incident

Observed during the runtime-hardening work on package `0.1.19`, base HEAD `cbf60126ac2d8141d178deb48bf3c3be69d12c5b`, with substantial uncommitted changes:

- `native-store-publication` completed its model assignment and reported 65 passing focused tests. Both `teammate_release` and one subsequent `teammate_shutdown` failed with `Incomplete HerdR launcher handle`. Status reported idle/unavailable, no available context, and a retained process receipt. Model completion did not establish resource cleanup.
- A new `native-store-review` assignment failed with the same error after 898 ms and zero model tool uses. No independent review occurred. Zero tool uses do not establish that no process was launched.
- `native-index-contract` completed its read-only report, but releasing it also failed with the same error.

Run identifiers for locating retained evidence in the original session:

| Assignment | Run ID |
| --- | --- |
| native-store-publication | `0d8d73bd-5545-47f0-9b18-d9dd5c67284b` |
| native-store-review | `a3ee62c4-b566-41d4-b1a8-6218ccc1076e` |
| native-index-contract | `1c679e5c-b1d0-474f-8b93-d03345abdd77` |

The session transcript and `HANDOFF.md` preserve the tool results. Additional implementation evidence was saved under `/tmp/pi-teams-implementation-cbf6012/`; that temporary directory is not guaranteed durable. No raw authentication token, socket address, or complete serialized launcher handle is included here.

## Relevant code boundary

`extension-src/pi-teams/pi/process-launchers.ts`, `herdrLauncher`:

- A successful launch returns pane ID, terminal ID, socket path, PID and process identity.
- `alive()` requires pane/terminal/PID, process start time and matching foreground process group identity.
- `cleanupExited()` requires pane/terminal/PID/socket and a valid matching process group before verifying both process and group exit.
- Incomplete identity is rejected rather than treated as dead or safe to close.

The observed error does **not** identify which field was missing. The underlying serialized receipt and the exact failing lifecycle stage have not been established. Version mismatch, stale recovery state, or a failed-start partial handle are hypotheses only, not findings.

## Containment / workaround

The project `.pi/teams.json` is pinned to:

```json
{ "backend": "headless" }
```

This is a local project setting, not a change to the library's global default. Session startup reads it when there is no explicit environment override. For an already-running session, the supported live command is:

```text
/teams-backend headless
```

Alternatively start an appropriate new session with `PI_TEAMS_BACKEND=headless`. Check for any explicit environment or live-command override. Writing the settings file does not prove that a running parent changed its frozen launcher hint.

Do not launch a probe through an uncertain auto/HerdR runtime merely to test the workaround. Headless affects future launches; it does not repair or dispose an existing HerdR receipt. Keep uncertain receipts and prevent unsafe reassignment or cleanup. A new session/backend is not evidence that an old process died.

## Required investigation and fix acceptance

1. Capture the failed lifecycle stage and **redacted field-presence diagnostics** from the actual failing receipt. Do not log control credentials. Trace the handle from allocation, successful/partial launch, persistence, retained reuse and recovery to the failing check.
2. Reproduce using isolated injected-runner/temporary-root fixtures, without touching existing user panes or runtime directories. Determine why the required identity was absent; do not fill missing identity from guesses, current PID alone, JSON tokens, TTL or pane title.
3. Preserve distinct contracts for a verified successful handle and a partial-start/recovery receipt. Partial receipts must remain protected and clearly report unavailable cleanup; they cannot be passed to successful-handle operations as if ownership had been verified.
4. Cover new launch, retained assignment, cold resume, release, shutdown, failed launch, missing identity and process/pane replacement. Prove unavailable cleanup remains durable and cannot be silently converted into success.
5. Verify switching future work to headless does not reuse a HerdR resource and does not erase old receipts. Test both startup settings and the live backend command; do not claim they repair unrelated admission/recovery barriers.
6. Run the focused launcher/lifecycle regressions and an independent review before declaring this incident fixed. Real HerdR integration needs a deliberately selected test pane and appropriate user permission, not production runtime cleanup.

**Not an acceptable fix:** removing identity checks, closing a pane based only on a serialized token/ID, killing an unverified PID/group, deleting retained receipts, or suppressing the error and claiming cleanup succeeded.

## Follow-up: partial viewer receipt handling

A screenshot of `Native child pane reconciliation failed` identified the live
presentation path: `refreshChild` → presentation reconciliation → `closeViewer`
→ HerdR `terminate` → `alive`. Both installed `0.1.19` and the workspace had the
same relevant method bodies; reinstalling unchanged logic was not a fix.

An isolated injected-launch fixture reproduced a reachable cause: `openViewer`
retained `ProcessLaunchCleanupPendingError.handle` as an ordinary viewer, even
when it lacked process/start-time identity. Later cleanup passed that receipt to
full-handle operations. This proves the consumer defect, not which probe or field
failed in the historical screenshot. Producer analysis found a supported path
where PID/group discovery succeeds but the start-time probe remains unavailable;
existing launcher fixtures cover that path. No speculative producer change was
made.

The workspace now separates pending presentation receipts from verified viewers:

- Pending receipts are serializable but are not presentation availability or
  permission to attach/signal. Automatic refresh does not repeatedly retry them.
- Explicit cleanup uses the original launcher's strict recovery port or positive
  exit proof. Unknown ownership retains the receipt/bootstrap and refuses
  aggregate disposal. Previously verified live handles retain their in-process
  provenance for retries; that provenance is not reconstructed from JSON.
- A presentation failure does not abort other children's reconciliation or fail
  otherwise successful worker admission. One allowlisted diagnostic records only
  launcher kind and field-presence booleans, never identifiers or credentials.
- Independently verified worker termination precedes optional viewer cleanup,
  including the forced-budget and persisted-recovery paths. Verified worker exit
  is distinct from aggregate disposal; unresolved viewers still prevent release,
  reference forgetting and cleanup success. Cached exit proof is process-local,
  stops reconnect/control, and does not upgrade native run-index finality.
- Presentation cleanup shares the existing presentation queue, so an in-flight
  viewer launch cannot lose its receipt during worker termination.

Regression coverage in `test/unit/viewer-cleanup.test.ts` uses fake launchers/RPC
with the actual backend lifecycle, including native observation/finality,
retained assignment, partial/verified cleanup failure, missing/refused recovery,
foreign child/kind, exit-only proof, persisted cleanup and opening/termination
races. No existing HerdR pane or receipt is modified by these tests. Actual
installed-session repair or live HerdR acceptance is not implied.

### Worker exit versus complete disposal

`BackendStatus.processExited` reports worker-only exit when a viewer remains
unresolved. It does **not** set `childExited`, the existing aggregate cleanup
signal used by manager retirement. The manager finalizes the execution outcome
but still invokes backend disposal and retains runtime/registry receipts and
unavailable status when cleanup is refused. Successful teammate shutdown
observers cannot run until the later aggregate cleanup succeeds.

Cold viewer receipts require a strict recovery port and matching launcher kind
and expected viewer child ID before termination. Absence/refusal of the port,
including a full-shaped serialized object, grants only an exit-proof attempt,
never permission to call viewer termination. Recovery runs after independently
verified native worker cleanup, so a viewer probe cannot delay that operation.

Forced and reconnect-detected exits use the same completion operation: physical
exit remains reportable when the original durable acknowledgment is refused;
only acknowledgment **and** viewer cleanup success permit aggregate disposal.
Retries use the captured process-local exit fact, not another signal or RPC.
