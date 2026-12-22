Part of the [Anthill Factory specification](../../FACTORY_SPEC.md).

## 9. Agents

`judge` also returns `flow: { name: one-shot | solution | investigate, reason }` (§4.2); it is stored as the task's `flow`, logged as `judge: flow <name> — <reason>` and written to the `judge` artifact.

| Step | Access | Output |
|---|---|---|
| `overseer` | read (`cwd` the factory checkout, read root `<home>`; `maxTurns` 30; a persistent named session, §4.8), extra tools `get_task`, `list_tasks`, `list_runs`, `read_run`, `read_task_log`, `read_github_issue`, `list_feedback`, `read_feedback` (the controller's read-only tools), `read_factory_log`, `journal`; never `shutdown_factory` | `{ expected, explanation, next, action: 'none' \| 'file' \| 'ask', fix?, question?, suggestion?, journal }`; its follow-ups `overseer-compact` (`{ noted }`) and `overseer-journal` (`haiku`, access none, `{ summary }`) |
| `controller` | read (`cwd` `<home>/runs`, read roots `<home>/tasks`, `work`, `watch`; no project clones; `maxTurns` 30), extra tools `get_task`, `list_tasks(includeClosed?)` (read-only, pull request state read by the harness), `list_runs`, `read_run`, `read_task_log`, `read_github_issue` (read-only, §4.2), `file_task` (records a task to file), `update_task`, `resume_task`, `close_task`, `reopen_task` (status `discarded` / back to `triaged`; a close cancels a waiting or queued job, §4.2), `stop_task` (records a stop of a run in flight; carried out when the agent is done, §4.2), `import_github_issue`, `review_pull_request` (runs the §16 gate on one pull request), `shutdown_factory` (posts an "are you sure"; the confirmation is checked by code, §4.2), `github` (controller only: one allowlisted `gh` command on the project's repository, no shell: `pr view|checks|list|diff`, `issue view|list`, `repo view`, `run list|view`, `release list`, GET-only `api`, and `pr merge`; token from the registered GitHub App, refused when none is registered; output redacted and capped. Shell `gh` stays denied to every agent) | `{ outcome: 'done' \| 'ask'; reply: string; keys?: string[]; then?: 'change' \| 'question' \| 'session' \| 'debug' \| 'product-debug' }`; `then` is the follow-on workflow (§4.2), `debug` only in project `anthill-factory`, `product-debug` only elsewhere |
| `extract` | none | `{ requests: { sourceTs, title, type, description }[] }` |
| `judge` | read (project clone) | `{ auto: boolean; reason: string; criteria: { method, text }[]; description?: string; plan: { sketch: 'none' \| 'single' \| 'options'; reason: string } }` |
| `survey` | read (project clone; reads the work directory), reader agents | `{ brief: string; note: string }` (§4.5) |
| `plan` | files (project clone; reads the work directory; writes only the draft directory), reader agents | `{ signoff: { needed: boolean; reason: string }; note: string }`; the design is the draft file `spec.md` (§4.5) |
| `sketch` | files (round directory; reads the project clone), extra tool `preview` | `{ options: { n; file; title; summary; viewport? }[] }` (§4.5) |
| `sign-off` | none (runs inside `plan-sign-off` and `sketch-sign-off`) | `{ decision: 'approve' \| 'revise' \| 'reject' \| 'none'; option?; feedback?; by?; quote? }` (§4.5) |
| `implement` | write (worktree; reads the work directory); reader agents when the `brief` slot is empty | `{ summary: string }` |
| `configure` | write (worktree; reads the work directory), reader agents; its prompt holds the project config reference (§8.1) | `{ summary: string }` (the `config-change` flow, §4.2); may change only `projects/*.yml` |
| `revise` | write (worktree), git read-only (§9.1), reader agents | `{ summary: string }` (the `revision` flow, §4.2) |
| `factory-debug` | read (detached worktree of the factory at `origin/<base>`; reads the work package), extra tool `git` (read-only: log, show, diff, blame, grep, rev-parse, rev-list, ls-files, ls-tree, cat-file, shortlog, describe, merge-base, name-rev, status; no shell, no write command), reader agents on the step's model; no Slack tool. Only in project `anthill-factory`, as the thread step of a `debug` request | `{ diagnosis: string; evidence: string[]; nextSteps: string[]; fix?: { title: string; type: 'bug' \| 'feature' \| 'tweak'; description: string } }` (§4.2, docs/specs/factory-debug.md §4) |
| `accept-plan` | read (a temporary worktree at the base commit) | `{ scenarios: { id; title; criteria; setup; steps; expected }[]; notes }` (§7.6) |
| `accept` | write (cwd the worktree; write tools reach the evidence and scratch directories only; Bash with read-only git) | `{ scenarios: { id; verdict: 'pass' \| 'fail' \| 'blocked'; observed; evidence }[]; summary }` (§7.6) |
| `review` | read (worktree and the work directory) | §7.4 |
| `investigate` | read (project clone), reader agents | `{ answer: string; sources: string[] }` (§4.2) |

Each agent step has a model in `factory.yml` `models`; `implement`, `survey`, `plan`,
`sketch`, `investigate`, `sign-off`, `controller` and `revise` default to `sonnet`, `sonnet`, `opus`, `sonnet`, `sonnet`, `haiku`,
`sonnet` and `sonnet` when it names none; `factory-debug` defaults to `opus`; `product-debug` (read-only agent in a detached worktree at `base`, extra tool `git`; output `{ diagnosis, evidence, nextSteps }`) defaults to `sonnet`, overridden by a project's `debug.model`.

**Reader agents.** A request with `readers: { model }` gives its agent one
subagent, `reader`: a read-only code reader (`Read`, `Glob`, `Grep`, the
path rules of its parent) that answers one focused question about the
repository with facts and `path:line` references. The parent starts one with
the `Agent` tool, several in parallel when the questions are independent; the
reader's answer is the tool's result, so the files it read stay out of the
parent's context. Its system prompt is `src/prompts/reader.md` (a `# System`
section only); its model is `models.reader` (default `haiku`). `survey`,
`plan` and `investigate` have reader agents, and `implement` when the task
has no brief (§4.5); `judge`, `sketch`, `review` and `implement` with a brief
have none. Readers need `cwd`.

Access levels grant these built-in tools; every level but `none` needs `cwd`:

| Access | Tools |
|---|---|
| `none` | none |
| `read` | `Read`, `Glob`, `Grep` |
| `files` | `Read`, `Glob`, `Grep`, `Write`, `Edit` |
| `write` | `Read`, `Glob`, `Grep`, `Edit`, `Write`, `Bash` |

Steps call agents through one interface so tests can substitute a fake:

```ts
interface AgentRequest<T> {
  step: string;
  system: string;
  prompt: string;
  access: 'none' | 'read' | 'files' | 'write';
  cwd?: string;
  readRoots?: string[];                           // extra directories the read tools may reach
  writeRoots?: string[];                          // the directories the write tools may reach, instead of cwd
  tools?: SdkTool[];                              // extra in-process tools (SDK `tool()` definitions)
  schema: z.ZodType<T>;
  model: string;
  transcriptPath: string;
  timeoutMs?: number;                             // default: the project's step timeout
  onAttempt?: (usage: AgentUsage) => void;       // tokens and cost of each attempt (§4.4)
  session?: { id: string; resume: boolean };     // a named agent session (§9.1)
  readers?: { model: string };                    // reader agents on this model (above); needs cwd
}
interface AgentActivity {
  tools: Record<string, number>;                 // tool_use blocks per tool name, all attempts
  reads: string[];                               // files read, in call order, duplicates kept: Read file_path
                                                 // values and the files of reading shell commands (§9.1)
  searches: string[];                            // `Grep <pattern> [in <path>]` / `Glob <pattern> [in <path>]`
  delegated?: { reads: string[]; searches: string[] };  // the reader agents' reads and searches, once a reader used a tool
}
type AgentResult<T> =
  | { kind: 'ok'; output: T; costUsd: number; sessionId?: string; activity: AgentActivity }
  | { kind: 'abort'; reason: string }
  | { kind: 'escalated'; result: StepResult }   // the controller ended an escalation
  | { kind: 'error'; message: string };
interface AgentRunner { run<T>(req: AgentRequest<T>): Promise<AgentResult<T>>; }
```

A step maps `abort` and `error` to an `abort` step result and `escalated` to the step result the controller chose (§4.9). Worker agents (`judge`, `survey`, `ideation`, `plan`, `sketch`, `sign-off`, `implement`, `configure`, `revise`, `accept-plan`, `accept`, `review`, `investigate`) have `escalate` and no `abort`; the other agents have `abort`. Prompts are
markdown files under `src/prompts/`, one per step, with `{{name}}`
placeholders; `plan-followup.md` and `implement-followup.md` hold the prompts
of a resumed `plan` and `implement` call (§8 `agents.session`). `tools`,
`reads` and `searches` are the main agent's; an `Agent` call counts in `tools`.
