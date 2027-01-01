Part of the [Anthill Factory specification](../../FACTORY_SPEC.md).

## 7. Verification

Verification answers three separate questions, each with its own mechanism:

| Question | Mechanism | Who answers |
|---|---|---|
| Is the target defined in checkable terms? | Acceptance criteria | `judge`, before any code is written |
| Does the change break anything or go out of bounds? | Gates and the red/green proof | the harness, by running commands |
| Does the change do what was asked, and only that? | Review | a reviewer agent with a fresh context |

A human reading the pull request is the fourth and final check.

### 7.1 Acceptance criteria

`judge` writes a numbered list of criteria. Each is one observable outcome and
carries the method that will show it:

| Method | Meaning | Shown by |
|---|---|---|
| `test` | An automated test in the change demonstrates it. | a named test, passing in `gates`, proven in `prove` |
| `inspect` | Reading the diff settles it (copy, config, a renamed label). | `review`, citing file and line |
| `human` | Only a person can judge it (look, feel, wording quality). | manual check steps in the PR |

A task is `auto: yes` only when all of these hold; otherwise `auto: no` with
the reason:

- the request is unambiguous enough to write concrete, observable criteria;
- at least one criterion is `test` or `inspect`;
- the change is confined to the project repository and avoids protected paths;
- the change plausibly fits the size limits of the chosen flow (§4.2).

### 7.2 Gates (harness)

Gates are deterministic. The harness runs them; an agent's claim that a
command passed is never evidence.

**Baseline** (in `prepare`, in the fresh worktree at the base commit): the
project's `install`, `build`, `lint` and `test` commands (those configured)
must exit 0. A baseline command that fails is run once more; when the second
attempt passes, the baseline passes, the `baseline` artifact records
`flaky: true` for that command, and the verification report says so. A
baseline that is red twice aborts the run with reason
`baseline failed: <command>` and is never attributed to the change.

**After `implement`** (the harness first commits all changes in the worktree
as `<ID>: <title>`), in this order, stopping at the first failure:

| Gate | Passes when |
|---|---|
| `change-exists` | the diff from the base commit is non-empty |
| `size` | files changed ≤ `limits.files` and lines added + removed ≤ `limits.lines`, as raised by the task's flow (§4.2) |
| `protected` | no changed file matches a `protected` glob |
| `tests-kept` | no file matching a `tests` glob is deleted |
| `tests-added` | when any criterion has method `test`: the diff adds or modifies a file matching a `tests` glob |
| `build`, `lint`, `test` | each configured command exits 0 |

A failed gate returns `rewind` to `implement`; the findings are the gate name
and the last 60 lines of the command output (or the offending paths).
`gates` writes the artifact `gates`: per gate `{ name, passed, command?, exitCode?, tail? }`.

### 7.3 Red/green proof (harness)

Runs when any criterion has method `test` and the change touches at least one
file that is not a test file; otherwise `continue` at once. A change made only
of test files (repairing a flaky test, adding coverage) has no production
change whose absence could turn its tests red, so the proof does not apply:
the artifact records `{ ran: false, reason: 'test-only change' }`, the
verification report says the proof was not applicable, and the review is the
check on those tests.

1. Create a second worktree at the base commit.
2. Copy into it every file from the change that matches a `tests` glob.
3. Run the project's `install` command there, when configured. A non-zero
   exit or a timeout aborts the run with reason `proof setup failed: <command>`.
4. Run the project's `test` command there.

The proof holds when the `test` command exits non-zero (the new tests fail, or
fail to compile, without the change); `gates` has already shown they pass
with it. An exit 0 returns `rewind` to `implement` with findings
`the new tests pass without the change`. A timeout proves nothing and aborts
the run with reason `proof inconclusive: test command timed out`. A task whose
flow is `revision` skips the proof: the harness decides from the flow alone (never
the judge or a criterion method), creates no second worktree, runs no command and
writes `{ ran: false, reason: 'the flow skips prove' }`. A project
with no `test` command skips the proof (`ran: false`). The second worktree is
removed in every case. Writes the artifact `prove`:
`{ ran, redExitCode, tail }`.

### 7.4 Review (agent)

The reviewer starts with a fresh context and read access to the worktree. Its
input is the task description, the acceptance criteria, the diff from the base
commit, the `gates` and `prove` artifacts (in the `config-change` flow, which has no `prove` step, the `config-check` artifact instead), and the task's references (§4.5:
the spec, the sign-offs, the approved sketch). It never receives the
implementer's summary or transcript.

It returns:

```ts
{
  criteria: { n: number; verdict: 'met' | 'not-met' | 'cannot-tell'; evidence: string; manualSteps?: string }[];
  scopeFindings: { text: string; blocking: boolean }[];
  summary: string;
}
```

`evidence` is the test name for `test` and `file:line` for `inspect`. For each
`human` criterion the verdict is `cannot-tell` and `manualSteps` tells a
person how to check it. `scopeFindings` are changes in the diff that neither
a criterion nor the description calls for, and weakened existing tests.

The review passes when every `test` and `inspect` criterion is `met` and no
scope finding is blocking. Otherwise it returns `rewind` to `implement` with
the failing criteria and blocking findings as text.

### 7.5 Verification report

`report.md` is the pull request body and the task's evidence. It contains:

- the task: id, title, type, a link to the Slack thread;
- one table row per criterion: method, verdict, evidence;
- manual check steps for `human` criteria, as a checklist;
- the task's intent, under `## Intent`, before the spec, so reviewers can check whether the pull request satisfies it (§4.5);
- the spec's summary, when the task has a spec (§4.5);
- each sign-off a person gave before the build (§4.5), intent first, then plan: who (Slack
  user id), when, the plan round or the option and sketch round, a link to
  their message, and their message quoted;
- gate results (command, exit code) and the red/green result;
- the change types (§7.6), as `- Change types: ui, feature`, or `unclassified`, and any proposed new types;
- the proof and report (§7.6), under `## Proof and report` between the sign-off and the criteria, when proof is required;
- the number of rewinds the run used, with their findings' first lines.

The red/green proof of §7.3 is a different thing from the proof of §7.6 and stays the `prove` step.

### 7.6 Change types, proof and report

**Change types.** A change has a list of one or more types, not one: `business-logic` (expected behaviour changes; the spec changed), `fix` (the solution did not follow the spec and now does), `feature` (a new behaviour or scenario), `non-functional` (no spec or UI change: performance, refactoring), `docs` (prose or comments only), `ui` (a visual component: styling, components, composition or flow; copy alone does not count), `config` (non-code changes that affect what or how the application does), `infra` (infrastructure definitions: IaC, deployment templates, pipelines), `model` (domain, database or DTO models, or business concepts), `api` (the exposed programmatic or integration surface), `integration` (the application consumes another API differently), `dependencies` (adds or changes dependencies in the build tool) and `other` (an escape hatch; the classifier names the missing category in `proposedTypes`). A type outside this list is rejected. The task `type` (`bug | feature | tweak`, §5) describes the task and is unchanged.

**`classify` (agent, model `models.classify`, default `haiku`).** Runs after `implement` in `one-shot` and `solution`. It reads the implementer's summary and the changed files (read-only, git read-only) and returns `changeTypes`, `proposedTypes` and a reason; the `classify` artifact is rewritten on every attempt. `config-change` has no `classify`: its change is always `['config']`.

**`proof-report` (agent, model `models.proof-report`, default `sonnet`).** Runs after `prove`, so after `gates`. It is one step for what the task calls the proof step (the material) and the report step (its digest); `report` stays the Slack step. From the classification and the project's `proof` settings it works out the required kinds:

| Kind | Change type | Material | Report |
|---|---|---|---|
| `screenshots` | `ui` | at least one image captured by a script that runs the project | `REPORT.md` |
| `load-test` | `non-functional` | the load-test script and its results | `REPORT.md` |
| `spec-change` | `business-logic` | the change to the spec | `REPORT.md` |
| `feature-docs` | `feature` | documentation of the feature | `REPORT.md` |

With no required kind, the step writes an empty artifact and makes no agent call: no proof means no report. Otherwise an agent that did not write the change runs the project, writes scripts and material, and writes `REPORT.md` (what shipped and what follows) into `<proof.dir>/<task-id>/<kind>/`. Its write tools reach only those directories and its git is read-only. For each kind it returns `produced`, `change-defect` (the work does not do what the task says) or `unable` (the environment failed). The harness then:

- aborts with `proof agent changed files outside the proof directory` when any uncommitted path lies outside the material directories;
- rewinds to `implement` on a `change-defect`, with findings starting `proof found a defect in the change`; the rewind counts against `limits.rewinds`, and the next attempt runs `classify`, `gates`, `prove` and `proof-report` again;
- aborts with `proof material missing: <kind> (<type>): <what>` when a required kind has no material (for `screenshots` at least one image; for the others a file other than `REPORT.md`) or lacks a required `REPORT.md`. This is the build failing for a UI change with no screenshots;
- otherwise commits the material as `proof: <task-id>` and records links at that commit (`https://github.com/<repo>/blob/<sha>/<path>?raw=true`) and each report, cut to 6000 characters. The commit comes after `gates`, so the build, lint and test commands do not check it and the size limits do not count it; `review` sees it in the diff.

**Per-project config.** The optional `proof` block (§8) sets `dir` (default `.factory/proof`) and, per kind, `proof` and `report` (both default `true`). A kind with `proof: false` is not enforced and has no report, whatever its `report` says. With no block every kind is on.

**Pull request body.** `## Proof and report` lists one `### <kind> (<type>)` per required kind: the inlined report, images as `![path](url)`, other files as links. It is omitted when no proof is required.
