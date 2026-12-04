# Evaluation CI (V7)

How the evaluation system is gated in CI. Architecture and metric semantics
live in [EVALUATION.md](EVALUATION.md); this page is the CI strategy, the
workflows, and how to promote baselines.

## Strategy at a glance

| Trigger | Workflow | What runs | Cost | Gate? |
|---|---|---|---|---|
| Manual dispatch only | `eval-smoke.yml` | `eval:smoke` — fixture mode, deterministic evaluators, ~15 high-value regression/golden cases | $0, no LLM calls, no network | No — report only; nothing blocks a merge |
| Nightly 03:17 UTC + manual dispatch | `eval-nightly.yml` | `eval:full` — entire benchmark, live providers, LLM judge | API credits | No — report artifact only |
| Release experiments (manual) | run `eval:full` / targeted experiments locally or via `eval-nightly.yml` dispatch | model/strategy comparisons | API credits | No |

Expensive cloud/live eval **never** runs on every commit (spec §73, §79).

> **Not a commit gate.** `eval-smoke.yml` used to run on every PR and push to `main`, but it was
> switched to `workflow_dispatch` only because the old gate kept producing repeated failure
> notifications (see the workflow header). The fixture mode is still deterministic and free — it is
> a pre-release check you dispatch yourself, not something that blocks a merge.

## Why fixture mode is cheap enough to run on demand (spec §74)

- **Determinism.** Fixture cases evaluate against canned inputs and expected
  outputs; the same commit produces the same scores. No market-data flakiness
  — a live-format eval can fail on bad tick data or a provider hiccup with
  zero signal about the change under test.
- **Zero cost.** No API spend. Live evals burn credits; fixture evals are free
  and fast (minutes).
- **Speed.** The run stays under ~minutes so it does not slow the loop.
- **Security.** Fixture mode has no credentialed dependencies, so it is safe to
  dispatch from anywhere with no secrets in scope.

Live/cloud evals are still run — just on the nightly cadence or manually,
where cost and flakiness are acceptable and the results feed the metrics
dashboard and baseline promotion.

## Workflows

### `.github/workflows/eval-smoke.yml` — manual smoke

- Triggers: `workflow_dispatch` only (no `pull_request` / `push`).
- Steps: checkout → setup Bun (`oven-sh/setup-bun@v2`) → `bun install
  --frozen-lockfile` → `bun run i18n:check` → `bun run eval:smoke -- --mode
  fixture --baseline marketlens-agent-v1 --out artifacts/eval-smoke.json` →
  upload the JSON artifact.
- The CLI exits `0` on pass and `1` on gate failure (metric regression past
  `maxDelta`) or run error; a non-zero exit fails the job. Nothing consumes
  that status automatically — dispatch it yourself and read the result.
- `concurrency` group cancels superseded runs on the same branch.

### `.github/workflows/eval-nightly.yml` — nightly + manual full eval

- Triggers: `schedule` (daily `17 3 * * *` UTC) and `workflow_dispatch`
  (for release/manual experiments).
- Steps: checkout → setup Bun → install → `bun run eval:full -- --mode live
  --model <provider>/<id> --judge-provider anthropic --judge-model <id>
  --out artifacts/eval-full.json`, with
  `LANGSMITH_PI_API_KEY`, `ANTHROPIC_API_KEY`, and `MARKETLENS_JUDGE_API_KEY`
  passed through from repo secrets (never echoed, never logged). The model
  defaults to `anthropic/claude-sonnet-4-5` and can be overridden via the
  `MARKETLENS_EVAL_MODEL` / `MARKETLENS_JUDGE_MODEL` repository variables.
- Before any case runs, the CLI executes a **live preflight** (issue #113):
  Pi runtime health, model availability, a one-token credential probe, the
  LongBridge data source, and judge readiness. A missing install or credential
  is an explicit `invalid` state (exit `2`), never a suite that "ran" with
  zero tool calls.
- No `continue-on-error`, and the step runs under `set -o pipefail`: the
  `| tee` pipeline keeps the CLI's real exit code (`0` valid · `1` quality
  regression/usage · `2` invalid or inconclusive execution · `3` cancelled),
  so a failed run fails the job while the summary and artifacts still upload.
- Report steps (no issue automation): a summary step greps the printed
  validity/execution table into `$GITHUB_STEP_SUMMARY`, and the JSON artifact
  plus run log are uploaded (both on success and failure).

Note: the runner does not currently install or authenticate the LongBridge
CLI, so the preflight correctly reports `invalid` (exit 2) until the data
source is provisioned in CI. That is the intended failure mode: no fake
composite score, no green light on an unmeasurable suite.

## Baselines & promotion

Baseline JSON (dataset version, metrics, per-metric `maxDelta` thresholds) is
seeded from committed files in `scripts/eval/ci-baselines/`
(see `scripts/eval/ci-baselines/README.md` for the format). The committed
`marketlens-agent-v1` baseline carries real metric values but was recorded
with `gitSha: null`, so it cannot be traced to a specific source revision —
treat it as a loose reference, not a pinned regression anchor.

To promote a new/updated baseline:

1. Run the full benchmark locally:
   `bun run eval:full -- --mode live --model <provider>/<id> --judge-provider anthropic --judge-model <id> --save-baseline <name>`
   (only `valid` experiments can seed a baseline — invalid/inconclusive runs
   are refused; see the CLI `--help` for exact flags).
2. Copy the saved JSON into `scripts/eval/ci-baselines/<datasetVersion>.json`.
3. Review `thresholds` before committing: tight enough to catch real
   regressions, loose enough for evaluator noise at the dataset sample size.
4. Commit with a message explaining why expectations changed (dataset bump,
   evaluator fix, new regression cases, …).

## Cost guardrails

- Fixture smoke: zero API cost by construction (spec §74).
- Live eval: nightly cadence only, on-demand for experiments — never a
  per-commit trigger (spec §73, §79).
- All live runs cap spend via the CLI's `--max-cases`, sampling, concurrency
  and `--timeout-ms` flags; the nightly workflow relies on sane defaults and
  reviewers should keep them sane when dispatching manually.
- Secrets are passed through env from repo secrets only; the workflows never
  echo them or write them to logs.