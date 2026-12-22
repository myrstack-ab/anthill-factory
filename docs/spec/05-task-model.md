Part of the [Anthill Factory specification](../../FACTORY_SPEC.md).

## 5. Task model

One markdown file per task, `tasks/<ID>.md`, in the factory home (§6).

```markdown
---
id: FAC-12
title: Empty state on the projects page has no call to action
type: tweak
status: triaged
auto: yes
flow: solution                  # optional: one-shot, solution, investigate or revision (§4.2); judge sets it when undecided
sketch: none
signoff: no
ideation: no                  # optional: yes when an ideation stage writes the intent (§4.5); judge sets it when undecided
unsupervised: yes             # optional: no person sign-off; set only on an explicit request or by a caller (§4.5)
after: [FAC-11]               # optional: tasks that must be done or discarded before this one starts on its own; extract records it (§4.6)
project: spark
source: slack:C0123ABCD/1734251000.001200/1734251033.004500
---

## Description
What was asked, in the requester's terms, with the relevant quotes.

## Plan
- 2026-12-15 sketch: none — a copy fix with no visible design choice.
- 2026-12-15 signoff: no — a routine change whose design follows from the request.
- 2026-12-15 ideation: no — the request says what and why.

## Acceptance
1. [test] Visiting /projects with no projects shows a "Create project" button.
2. [human] The button matches the primary button style used elsewhere.

## Evidence
https://github.com/owner/repo/pull/34 — runs/FAC-12/1/report.md

## Log
- 2026-12-15T10:02:11Z filed by extract
- 2026-12-15T10:02:40Z judge: auto yes
```

| Field | Values |
|---|---|
| `id` | `<prefix>-<n>`; `n` allocated from the counter file `tasks/sequence` |
| `title` | one line |
| `type` | `bug`, `feature`, `tweak` — a closed set |
| `status` | `new`, `triaged`, `in-progress`, `validation`, `done`, `blocked`, `discarded`, `waiting` |
| `auto` | `yes`, `no`; absent until `judge` has run |
| `sketch` | plan field: `none`, `single`, `options`; absent until `judge` decides it (§4.5) |
| `signoff` | plan field: `yes`, `no`; absent until `plan` decides it (§4.5) |
| `unsupervised` | `yes`; absent unless asked for explicitly: no person signs anything off and the run goes straight to the pull request (§4.5) |
| `project` | the project config name |
| `source` | `slack:<channel>/<thread-ts>/<message-ts>` |
| `issue` | optional: `<owner>/<repo>#<number>` of the GitHub issue the task was imported from (§3); fixed at creation |

Status meanings: `new` filed; `triaged` judged; `in-progress` a run holds it;
`validation` a pull request is open (only the `revision` flow runs on such a task, §4.2); `done` the pull request merged, or an `investigate` question answered;
`blocked` a run aborted, or a controller stopped it (`<home>/work/<ID>/stopped.json`; only a controller request resumes it); `waiting` also after an escalation question (§4.9), resumed by the controller's `resume_task`; `<home>/work/<ID>/escalation.json` keeps the escalation session and is removed when the task completes or is discarded; `discarded` rejected by a human or PR closed
unmerged; `waiting` a run is suspended at a step, waiting for a person. The
reasons for `auto: no` and `blocked` are log lines.

The body has these `## ` sections in this order: Description, Plan,
Acceptance, Evidence, Log. Plan is optional: a file without it is valid, and
the store writes it only when it has entries. Plan entries are dated lines
`- <YYYY-MM-DD> <text>`, one per step run that decided a plan field (`judge`
for `sketch`, `plan` for `signoff`), giving the value it wrote and the reason
(§4.5). A person may set `sketch` or `signoff` in the file; no step changes a
field that holds a value.
Acceptance lines have the form `<n>. [<method>] <text>`.
