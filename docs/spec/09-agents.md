Part of the [Anthill Factory specification](../../FACTORY_SPEC.md).

## 9. Agents

`judge` also returns `flow: { name: one-shot | solution | investigate, reason }` (§4.2); it is stored as the task's `flow`, logged as `judge: flow <name> — <reason>` and written to the `judge` artifact.

| Step | Access | Output |
|---|---|---|
| `router` | none | `{ type: 'change' \| 'question' \| 'controller'; reason: string }` (§4.2) |
| `controller` | none, extra tools `get_task`, `update_task`, `resume_task` | `{ outcome: 'done' \| 'ask'; reply: string }` (§4.2) |
| `extract` | none | `{ requests: { sourceTs, title, type, description }[] }` |
| `judge` | read (project clone) | `{ auto: boolean; reason: string; criteria: { method, text }[]; description?: string; plan: { sketch: 'none' \| 'single' \| 'options'; reason: string } }` |
| `plan` | files (project clone; reads the work directory; writes only the draft directory) | `{ signoff: { needed: boolean; reason: string }; note: string }`; the design is the draft file `spec.md` (§4.5) |
| `sketch` | files (round directory; reads the project clone), extra tool `preview` | `{ options: { n; file; title; summary; viewport? }[] }` (§4.5) |
| `sign-off` | none (runs inside `plan-sign-off` and `sketch-sign-off`) | `{ decision: 'approve' \| 'revise' \| 'reject' \| 'none'; option?; feedback?; by?; quote? }` (§4.5) |
| `implement` | write (worktree; reads the work directory) | `{ summary: string }` |
| `review` | read (worktree and the work directory) | §7.4 |
| `investigate` | read (project clone) | `{ answer: string; sources: string[] }` (§4.2) |

Each agent step has a model in `factory.yml` `models`; `implement`, `plan`,
`sketch`, `investigate`, `sign-off`, `router` and `controller` default to `sonnet`, `opus`, `sonnet`, `sonnet`, `haiku`,
`haiku` and `sonnet` when it names none.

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
}
interface AgentActivity {
  tools: Record<string, number>;                 // tool_use blocks per tool name, all attempts
  reads: string[];                               // files read, in call order, duplicates kept: Read file_path
                                                 // values and the files of reading shell commands (§9.1)
  searches: string[];                            // `Grep <pattern> [in <path>]` / `Glob <pattern> [in <path>]`
}
type AgentResult<T> =
  | { kind: 'ok'; output: T; costUsd: number; sessionId?: string; activity: AgentActivity }
  | { kind: 'abort'; reason: string }
  | { kind: 'error'; message: string };
interface AgentRunner { run<T>(req: AgentRequest<T>): Promise<AgentResult<T>>; }
```

A step maps `abort` and `error` to an `abort` step result. Prompts are
markdown files under `src/prompts/`, one per step, with `{{name}}`
placeholders; `plan-followup.md` and `implement-followup.md` hold the prompts
of a resumed `plan` and `implement` call (§8 `agents.session`).
