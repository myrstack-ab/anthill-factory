Part of the [Anthill Factory specification](../../FACTORY_SPEC.md).

## 7. Verification

Verification answers three separate questions, each with its own mechanism:

| Question | Mechanism | Who answers |
|---|---|---|
| Is the target defined in checkable terms? | Acceptance criteria | `judge`, before any code is written |
| Does the change break anything or go out of bounds? | Gates and the red/green proof | the harness, by running commands |
| Does the change do, for a user, what the task intends? | Acceptance test (§7.6) | a planner that never sees the change, and a tester agent that uses the built project |
| Does the change do what was asked, and only that? | Review | a reviewer agent with a fresh context |

A human reading the pull request is the final check.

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
the run with reason `proof inconclusive: test command timed out`. A project
with no `test` command skips the proof (`ran: false`). The second worktree is
removed in every case. Writes the artifact `prove`:
`{ ran, redExitCode, tail }`.

### 7.4 Review (agent)

The reviewer starts with a fresh context and read access to the worktree. Its
input is the task description, the acceptance criteria, the diff from the base
commit, the `gates`, `prove` and `accept` artifacts (in the `config-change` flow, which has neither a `prove` nor an `accept` step, the `config-check` artifact instead), and the task's references (§4.5:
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
- the acceptance test (§7.6) under `## Acceptance test`: the verdict, one row per
  scenario (criteria, result, what was observed), the program the step started, and
  where the plan and the evidence lie (the run directory, relative to the factory home);
- the number of rewinds the run used, with their findings' first lines.

### 7.6 Acceptance test (harness + agents)

Unit tests show what the implementer thought to test; review reads the code.
Neither uses the product. The `accept` step, between `prove` and `review` in
the `one-shot` and `solution` flows, checks the task's *intent* the way a
person would: at the command line, over HTTP, in a browser.

1. **Plan, blind to the change** (agent `accept-plan`, model
   `models.accept-plan`, default `sonnet`). Input: the task (its intent when
   there is one, else its description), the acceptance criteria, the project's
   stack, commands and `accept` block (§8). Read access to a temporary worktree
   at the **base commit**, so it learns how a user runs the project today and
   never sees the diff, the spec or the implementer's account. It returns one to
   five scenarios `{ id, title, criteria, setup, steps, expected }` in user
   terms (exact command lines, requests, pages) and `notes`. The harness writes
   them to `<run>/acceptance-plan.md` and the artifact `accept-plan`. A rewind
   reuses the plan, so the bar does not move once the code has been seen.
2. **Start** (harness): when `accept.start` is configured, it runs in the
   worktree in its own process group with `PORT` (and `{port}` in `start` and
   `url`) set to a free port, output to `<evidence>/server.log`; the harness
   waits up to `accept.ready-timeout-seconds` for `accept.url` to answer.
3. **Test** (agent `accept`, model `models.accept`, default `sonnet`, access
   `write` with Bash; the write tools reach only the evidence directory
   `<run>/accept/<n>/` (`n` counts the step's executions in the run, so a
   failed round's evidence survives the rewind) and a scratch directory; the shell refuses git writes). It
   builds what a user would run, carries out every scenario, and saves per
   scenario a transcript (`<id>-transcript.txt`) and, for pages, screenshots
   (Playwright with headless Chromium; the step launches it once to check and, when it does not start on the machine, tells the tester there is no browser so it tests over HTTP and says so in the summary). It returns
   per scenario `{ id, verdict: 'pass' | 'fail' | 'blocked', observed, evidence }`
   and a `summary`. `blocked` means the environment, not the change, kept the
   scenario from running (a missing credential or service).
4. **Tidy** (harness, always): stops the started program's process group (TERM,
   then KILL), kills every process whose working directory is in the worktree,
   the scratch or the evidence directory, resets the worktree to the commit
   `gates` made (dropping edits, new files and commits the tester left) and
   deletes the scratch directory. What it did is recorded under `cleanup`.

The overall verdict is computed by the harness: `fail` when any scenario
failed; else `blocked` when any is blocked, or a planned scenario was not
reported, or the plan has none; else `pass`. `fail` returns `rewind` to
`implement` with findings `acceptance test failed` and, per failed scenario,
its steps, what was expected and what was observed (the first line names the
failed scenario ids, as the report's rewind list shows it); it counts against
`limits.rewinds`. `blocked` and `pass` continue; `review` receives the artifact
as evidence of behaviour (it does not replace the `test` and `inspect` rules,
§7.4) and the report shows it (§7.5). With `accept.enabled: false` the step
writes `verdict: 'skipped'` and calls no agent. Writes the artifact `accept`:
`{ verdict, kind?, reason?, scenarios, summary, evidenceDir?, server?, cleanup }`;
the same object goes to `<evidence>/result.json`, so each round's verdict is
kept beside its evidence.

Known limits: the tester's Bash is not sandboxed beyond the prompt's rules and
the tidy step; a project whose user-facing surface needs secrets or remote
services is mostly `blocked`.

**Merge gate.** The report's section starts with a line `Verdict: pass|fail|blocked|skipped|none`
(`none`: the flow has no accept step), and the PR body is the report. The PR
review gate (§16) reads that line and auto-merges only on `pass` (or `none`, or
when the project has `accept.enabled: false`, which keeps the old behaviour).
`fail`, `blocked`, `skipped` or a missing/unreadable section leave the PR for a
person, with the reason. A `fail` that exhausts `limits.rewinds` aborts the run
(§4.3) before any PR exists, so `fail` at the gate is a defensive case (an edited
body or a hand-made PR).
