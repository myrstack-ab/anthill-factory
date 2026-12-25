Part of the [Anthill Factory specification](../../FACTORY_SPEC.md).

## 6. Factory home

All runtime state lives under one directory, the factory home (config `home`,
default `./data`, ignored by the code repo's git):

```
<home>/
  tasks/<ID>.md            task files
  tasks/sequence           highest allocated task number
  runs/<ID>/<n>/           one directory per task run (n = 1, 2, …)
  runs/threads/<ts>/       one directory per thread-pipeline run
  repos/<project>/         the factory's own clone of each project
  worktrees/<ID>-<n>/      one git worktree per task run, removed at exit
  work/<ID>/               the task's work directory, kept across runs
  controller/<channel>-<threadTs>.json  the controller's open question in a thread (§4.2)
  feedback/<channel>-<messageTs>/  one feedback report per `/feedback` message (below)
  feedback/archive/<name>/ reports the controller marked handled (below)
  jobs/runs/<run id>/      one scheduled job run: run.json, transcript.jsonl, pr-body.md, resume.json while an order waits (§17)
  overseer/journal.md      the overseer's journal; survives restarts (§4.8)
  runs/overseer/           the overseer's run directory: its agent transcripts (§4.8)
  logs/factory.log         the listener's log file (below)
  logs/archive/factory-<time>.log  earlier log files, kept 7 days (below)
```

### Log file

`factory slack` writes everything it used to print to stdout or stderr to one file,
`<home>/logs/factory.log`: info and error lines interleaved in the order they happened, plus uncaught
errors and crashes. An info line is `<ISO time> <message>`; an error line is `<ISO time> ERROR <message>`, so the overseer's `read_factory_log` can filter to errors (§4.8). When the listener starts,
the previous `factory.log` is moved to `logs/archive/factory-<timestamp>.log` (the timestamp is the
ISO time with `:` and `.` replaced by `-`; a name clash gets `-2`, `-3`, …), a fresh `factory.log` is
begun, and archived logs more than 7 days old (by the time in their name) are deleted. Rotation and
clean-up happen only at start. The terminal shows one `factory: logging to <path>` line.

### Feedback reports

`feedback/<channel>-<messageTs>/` (unsafe characters become `_`; a name clash gets `-2`, `-3`, …). The
report is built in `feedback/.partial-…` and renamed, so a folder is always complete. Nothing prunes
reports. The controller's tools `list_feedback`, `read_feedback` and `archive_feedback` (§4.2) read them
(`report.json`, `feedback.md`, `thread.md`; `data/` and `attachments/` are listed by path only) and
move a handled report to `feedback/archive/<name>/` (a name clash gets `-2`, `-3`, …). The listing
leaves out `archive` and `.partial-…` folders; an archived report can still be read by name.

```
report.json     index: version, createdAt, project, thread, messageTs, user, message,
                attachments [{ id, name, mimetype?, path? | error? }],
                linked { tasks, paths }, errors
feedback.md     the feedback message
thread.json     { channel, threadTs, messages: [{ ts, user, name?, text, factory?, files? }] }
thread.md       the thread, one line per message
attachments/    NN-<safe name>: files of the /feedback message
data/           copies mirroring the home layout: tasks/<ID>.md, runs/<ID>/, work/<ID>/ of the thread's
                tasks; runs/threads/<ts>/; sessions/<channel>-<threadTs>.json;
                runs/sessions/<channel>-<threadTs>/; controller/<key>.json, controller/shutdown-<key>.json
```

The work directory holds the task's **slots** — named results one run leaves
for later steps and later runs. A slot is the file `<slot>.md`, or an
attachment `<slot>.attach` holding the path of an existing document
(absolute, or relative to the factory home); never both. A slot is filled
when its file is non-empty or its attachment points at an existing file.
Steps read and write slots through `src/work/workdir.ts`; the `spec`,
`sketches` and sign-off formats are in `src/work/slots.ts`, the `brief`
format in `src/steps/brief.ts` (§4.5).

| Slot | Producer | Consumers | Attachable |
|---|---|---|---|
| `context` | a person, `factory attach <ID> context <path>` | `survey`, `plan`, `sketch`, `implement`, `review` | yes |
| `brief` | `survey` | `plan`, `sketch`, `implement` | no |
| `spec` | `plan`, or a person, `factory attach <ID> spec <path>` (then `plan` does not run) | `plan-sign-off`, `sketch`, `implement`, `review`, `open-pr` | yes |
| `sketches` | `sketch` | `sketch-sign-off`, `implement`, `review` (through `signoff-sketches`) | no |
| `signoff-plan` | `plan-sign-off` | `implement`, `review`, `open-pr` | no |
| `signoff-sketches` | `sketch-sign-off` | `judge` (its criterion), `implement`, `review`, `open-pr` | no |

Beside the slots it holds `spec/<ID>-spec-round-<k>.md` (the spec as posted
for each plan round), `sketches/round-<k>/` (one directory per sketch round:
the option files and their pictures), `plan-draft/spec.md` (the file the
`plan` agent writes the design into, §4.5), `suspended.json` while a run of the
task waits (§4.1), `order.json` while a run order stands (§4.2), `pr-watch.json` (the PR watcher's counters, §15) and
`sessions.json`, the last agent call of `judge`, `plan` and `implement`:

```ts
{
  judge?: SessionRecord; plan?: SessionRecord; implement?: SessionRecord;
}
interface SessionRecord {
  id: string;          // the SDK session id; a record is written only when the SDK reported one
  cwd: string;         // the cwd of the call
  resumable: boolean;  // the call ran in a named session the SDK kept, under the id it reported
  run: number;         // the run number
  round?: number;      // plan: the spec round the call wrote
  attempt?: number;    // implement: 1 + rewinds
  reads: string[];     // the files the call read, de-duplicated, in order of first read
  searches: string[];  // its Grep and Glob calls
  delegated?: { reads: string[]; searches: string[] };  // its reader agents' reads and searches, when it had any
  at: string;          // ISO time the call ended
}
```

Every `ok` call of `judge`, `plan` or `implement` writes its step's record
(`src/work/sessions.ts`); the `warm` and `notes` strategies (§8) read the
records of `plan` and `implement`, and `warm` resumes only a `resumable` record.
The `judge` record is never `resumable`: `survey` reads it as its starting
point (§4.5). The notes block lists the call's own reads and searches, then
its reader agents' under the line `Read by reader agents:`, at most 200
entries in all.
`resetFrom` (§4.2) removes the record of `judge`, `plan` and `implement` when the
step is the start step or later in the task's flow, and the exit routine
deletes the file together with `order.json`.

The branch of a task run is `factory/<ID>-<slug>` for run 1 and
`factory/<ID>-<slug>-<n>` for run `n` > 1, so a later run never collides with
a branch an earlier run pushed.

Globs in the project config (`tests`, `protected`) match forward-slash paths
relative to the repository root and are anchored there: `go.sum` matches only
the root file, `**/go.sum` matches it at any depth.

A run directory holds the step artifacts as `<name>.json`, agent transcripts
as `agent-<step>.jsonl`, `report.md`, `run.json`, and `metrics.json` (§4.4).
The `survey` artifact is `{ baseSha, chars, costUsd, readerCalls }` (§4.5).
Besides the steps' own artifacts a task run has `process` (`{ pid }`, written
at the start: it tells a crashed run from a live one), `order` (the run order
it started with, when there is one), `workspace` (`{ branch, baseSha }`, from
`prepare`) and `ending`. Every task run and thread run also has `factory`
(`{ commit }`: HEAD of the factory checkout when the run started, `null` when
unknown; runs made before it existed have none). The thread run of a `debug`
request also holds `debug-package/`, the work package of the `factory-debug` step
(§4.2, docs/specs/factory-debug.md §4: request, thread, a copy of the data files of the
target thread's tasks and runs, commits, an index).
