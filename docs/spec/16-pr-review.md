## 16. PR review (FAC-32)

A deterministic gate decides whether a pull request is approved and squash-merged. It calls **no model**: the code is `src/pr-review/`.

**Config.** The optional `pull-requests.auto-merge` block of a project file (§8): `mode` (`explicit_approve`, default, or `explicit_deny`) and `rules` (names from the hard-coded list, at least one, default `[docs-only]`). Without the block the defaults apply. An invalid mode, an unknown rule, an empty list or an unknown key is rejected.

**Rules.** A rule is a predicate over the pull request's changed files. `docs-only` passes when every changed path, and every rename source, is documentation: extension `.md .markdown .txt .rst .adoc .asciidoc`, or an extensionless `LICENSE`, `NOTICE`, `AUTHORS`, `CONTRIBUTORS`, `CHANGELOG`, `COPYING`. It fails on an empty changelist, and a sanity check fails any file with a known code extension as a dot-segment of its name (`notes.ts.md` fails). It never reads diff content, so a code file with only comment changes is code.

**Modes.** `explicit_approve`: eligible when some listed rule passes. `explicit_deny`: eligible unless a listed rule fails (every listed rule must pass).

**Run.** The gate reads the pull request (`gh pr view`, `gh api --paginate repos/<repo>/pulls/<n>/files`). A pull request that is not open, is a draft, has an incomplete file list or is not eligible is left untouched: no approval, no merge. Otherwise it approves (`gh pr review --approve`; GitHub's refusal to approve one's own pull request is tolerated, as the factory's App opened it) and merges (`gh pr merge --squash --match-head-commit <sha>`, so a push after the check is never merged). Result: `merged`, `ineligible` or `failed`, with reasons.

**Acceptance verdict (§7.6).** After the rules, the gate reads the `Verdict:` line of the `## Acceptance test` section of the PR body (the factory's report; `gh pr view --json body`). Auto-merge needs `pass`. `none` (a flow without an accept step) also passes, and so does a project with `accept.enabled: false`. `fail`, `blocked`, `skipped`, and a missing section or unreadable verdict give `ineligible` with a reason naming the acceptance test: the PR stays for human review. The verdict is only as trustworthy as the PR body; branch protection remains the hard control.

**Triggers.** (1) The controller's `review_pull_request(pr)` tool (§4.2), on a person's request, for a pull request of the project's repository. (2) The PR listener (§15): a project sets `pr-watch.green.workflow: pr-review`; the default is off, so no project reviews automatically unless its file says so. Only the factory's own green pull requests are seen that way.

**Limits.** A merge by the gate does not set the task to `done` (§13). The GitHub App needs the Contents and Pull requests write permissions; branch protection requiring another reviewer makes the merge `failed`.
