# Docs restructuring plan

Survey only; no docs are rewritten by this task. README.md (540 lines) mixes setup, feature
reference and operations. Eight `*_SPEC.md` files sit at top level (2,059 lines); `docs/spec/`
(23 files, ~2,200 lines) already holds the maintained contract that `FACTORY_SPEC.md` indexes.

Target layout: `docs/features/<feature>.md` (product view); `docs/specs/` for the condensed kept
top-level specs (distinct from the existing `docs/spec/`, the maintained contract, which stays as is);
a short `README.md` with links.

## Feature-doc guidelines

- Product-oriented: what it does and why it is valuable, in plain words.
- How to exercise it: the exact entry point (command, mention phrase, URL, config key).
- Reference key implementing files (`src/...`) by path; no detailed code explanation.
- May end with a few brief high-level acceptance criteria.
- Short (aim under ~100 lines). Link to the contract in `docs/spec/` instead of repeating it.

## 1. Feature inventory

README line ranges are from the current file.

| Feature doc (`docs/features/`) | Fed by (README / specs) | Key source | Entry points |
|---|---|---|---|
| `slack-intake.md` — Slack setup, channels, mention → task | README Slack setup 37-87, Running 209-261 | `src/channel/slack.ts`, `src/pipeline/thread.ts`, `slack-app-manifest.yml` | Mention the bot in a project channel; `factory slack` |
| `controller.md` — single entry point; commands on filed tasks (implement/again/one-shot/force/stop/close/reopen/status/shutdown, limit overrides, asking back) | README Flows (controller part) 262-321, Controlling a filed task 341-384; FACTORY_SPEC §4.2 | `src/steps/controller.ts`, `src/prompts/controller.md`, `src/runs/stop.ts` | Mention phrases ("stop FAC-12", "what's blocked?", "close everything up to FAC-15"); circumstances: new request, task key given, ambiguity → bot asks back |
| `flows.md` — `one-shot`, `solution`, `revision`; judge; steps | README Flows 262-321; ROUTE_SPEC, PLAN_SPEC, SURVEY_SPEC (rationale only) | `src/steps/judge.ts`, `survey.ts`, `plan.ts`, `implement.ts`, `review.ts`, `prove.ts`, `open-pr.ts`, `src/pipeline/runner.ts` | `flow:` in task file; "one-shot FAC-7", "run FAC-6 through the solution workflow" |
| `plan-sketch-signoff.md` — plan, mock-ups, sign-off gates, several tasks per thread, unsupervised mode | README 385-457 | `src/steps/plan.ts`, `sketch.ts`, `sign-off.ts`, `ideation.ts`, `src/pipeline/buttons.ts` | Slack thread buttons/replies approve, revise, reject; "run FAC-12 again from the plan step" |
| `interactive-sessions.md` | README 322-340; docs/spec/04.7 | `src/session/*`, `src/steps/session.ts`, `src/prompts/session.md` | "start an interactive session [with opus]"; stop with :octagonal_sign: |
| `github-issues.md` — issue import | README GitHub issues 142-162 | `src/intake/github-issues.ts`, `src/git/issues.ts` | `github-issues` config; auto-import label; "import issue #12" |
| `pr-watch.md` — PR follow-up (merge conflicts, review comments → `revision` flow) | README PR watching 163-182; docs/spec/15 | `src/pr-watch/watcher.ts`, `src/steps/revision.ts`, `revise` prompt | Task in `validation`; "address the comments on the FAC-21 PR" |
| `github-app.md` | README GitHub App 88-114; GITHUB_APP_SPEC | `src/git/github-app.ts`, `src/git/github.ts` | App credentials in config |
| `admin-gui.md` — read-only web dashboard | README Watch 492-497 | `src/web/*` (`server.ts`, `api.ts`, `ui/`) | `http://127.0.0.1:4280/` (`web.host`/`web.port`); task detail `#/tasks/<ID>`; `/api/v1/overview`, `/api/v1/tasks/:id` |
| `watch.md` — self-updating run, shutdown | README Watch 458-503; WATCH_SPEC | `src/watch/*`, `src/listener-stop.ts` | `factory watch`; "shut down the factory" |
| `factory-debug.md` — debug/diagnose requests (factory project only) | the old factory-debug spec | `src/steps/factory-debug.ts`, `product-debug.ts`, `src/debug/package.ts`, `src/runs/diagnosis.ts` | Mention asking to diagnose a run, in the `anthill-factory` project (`then: debug`) |
| `projects-and-config.md` — prerequisites, where to run, configuration, adding a project, state on disk, agent session strategies | README 8-36, 115-141, 183-208, 504-529; EVAL_SPEC Part A; docs/macos-server.md (link only) | `src/config.ts`, `src/tasks/store.ts`, `src/runs/rundir.ts`, `factory.yml` | `factory.yml`; `factory config`; `factory run/retry/attach` |

Not a feature doc: README Development 530-540 stays in README (plus loop-back eval pointer).

## 2. Spec inventory (top-level files)

| File | Lines | Verdict | Reason |
|---|---|---|---|
| README.md | 540 | split, then slim | Content moves to feature docs; see item 12 |
| FACTORY_SPEC.md | 35 | keep in place | Index of the maintained contract in `docs/spec/`; update links only |
| EVAL_SPEC.md | 560 | keep-and-condense (Part B → `docs/specs/loop-back-eval.md`); Part A folded into `projects-and-config.md` | Eval harness design and the session-strategy rationale are non-obvious; the scripted-scenario detail is bulk |
| old factory-debug spec (removed) | 177 | fold into `factory-debug.md`; keep a condensed `docs/specs/factory-debug.md` for the restrictions | Factory-only gating and the output rules are non-obvious |
| GITHUB_APP_SPEC.md | 92 | fold into `github-app.md`; condense any residue to `docs/specs/` | Small; auth fallback and bot-identity decisions worth keeping |
| PLAN_SPEC.md | 147 | delete | Its header says the maintained contract is in FACTORY_SPEC; it only records the original build design |
| ROUTE_SPEC.md | 277 | delete | Same: superseded by FACTORY_SPEC §4.5/§5/§6; build-time design only |
| SURVEY_SPEC.md | 316 | keep-and-condense (to ≤80 lines in `docs/specs/survey-and-readers.md`) | No pointer to a maintained contract; keep the reader/brief rationale, drop build detail. Check against `docs/spec/09-agents.md` first and delete if fully covered |
| WATCH_SPEC.md | 213 | keep-and-condense (`docs/specs/watch.md`), fold overview into `watch.md` | `docs/spec/14-watch.md` is only 28 lines; the drain/verify/update rationale lives here. File also has a BOM and mojibake: fix when condensing |

Also out of scope but noted: `docs/macos-server.md` (234, ops guide, keep in place and link),
`architecture/model.c4` (107, leave), `docs/spec/*` (maintained contract, leave).

## 3. Work items

Each item reads only the listed inputs (plus the named source files); all stay under ~1,000 lines of
doc input. Items 1-11 are independent and can run in parallel; item 12 runs last. Each item touches
at most 3 files and updates links that point to a removed/moved file.

1. `slack-intake.md` — README 37-87, 209-261 (~110 lines).
2. `controller.md` — README 262-321 (controller part), 341-384; `docs/spec/03-trigger-and-slack.md` (~250).
3. `flows.md` — README 262-321; `docs/spec/04.2-pipelines.md` (272).
4. `plan-sketch-signoff.md` — README 385-457; `docs/spec/04.5` (390) and `04.6` (47).
5. `interactive-sessions.md` — README 322-340; `docs/spec/04.7` (76).
6. `github-issues.md` + `pr-watch.md` — README 142-182; `docs/spec/15` (11).
7. `github-app.md` — README 88-114; GITHUB_APP_SPEC (92); then condense residue.
8. `admin-gui.md` + `watch.md` — README 458-503; WATCH_SPEC (213); `docs/spec/14`; then `docs/specs/watch.md`.
9. `factory-debug.md` — the old factory-debug spec (177); condense to `docs/specs/factory-debug.md`.
10. `projects-and-config.md` — README 8-36, 115-141, 183-208, 504-529; EVAL_SPEC Part A (first ~250 lines).
11. Specs group: condense EVAL_SPEC Part B and SURVEY_SPEC to `docs/specs/`; delete PLAN_SPEC.md and ROUTE_SPEC.md (after confirming FACTORY_SPEC §4.2/4.5/5/6/8/9/10 cover them); update links in FACTORY_SPEC.md and README (~900 lines in).
12. Final: slim README.md to a short overview (what it is, quick start, link list to `docs/features/*`, `docs/specs/`, `FACTORY_SPEC.md`, Development). Verify no dangling links (`grep -rn "_SPEC.md"`). Input: README (540) plus the new feature file names.

This restructuring moves text and changes no behaviour.
