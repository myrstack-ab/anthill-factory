# Anthill Factory — Plan step and reusable sign-off gates Specification

> The maintained contract for the plan step and the sign-off gates is [FACTORY_SPEC.md](FACTORY_SPEC.md) §4.2, §4.5, §5, §6, §8, §9 and §10; this document records the design as it was specified.

This document specifies the `plan` step (an agent researches the change and
writes the solution design the implementer follows) and the **sign-off
gate**: one reusable step type that posts a subject to the task's thread and
holds the task until a person approves, asks for a revision, or rejects. The
factory runs two gates: one on the plan, one on the UI sketches. It builds on
FACTORY_SPEC.md §4.5 (route, sketches, sign-off), whose maintained text this
document's build folds into; section references `F§n` are to FACTORY_SPEC.md.

## 1. The task pipeline

| # | Step | Kind | Runs when |
|---|---|---|---|
| 1 | `judge` | agent (sonnet), read clone | always; decides `auto`, criteria and `sketch` |
| 2 | `plan` | agent (opus), read clone | the `spec` slot is empty, or the run carries findings from `plan-sign-off` |
| 3 | `plan-sign-off` | gate | `signoff: yes` and the `signoff-plan` slot is empty |
| 4 | `sketch` | agent, files access | `sketch` is `single`/`options` and the `sketches` slot is empty, or findings from `sketch-sign-off` |
| 5 | `sketch-sign-off` | gate | `sketch` is `single`/`options` and the `signoff-sketches` slot is empty |
| 6 | `prepare` | harness | always |
| 7 | `implement` | agent (sonnet), write worktree | always; builds according to the `spec` slot and the approved sketch |
| 8–12 | `gates`, `prove`, `review`, `open-pr`, `report` | as F§4.2 | |

A significant change with UI is signed off twice: first the overall plan and
solution design, then the sketches, which are drawn from the approved plan.

## 2. Plan fields

- `sketch` (`none` | `single` | `options`) — decided by `judge` when
  undecided, rules as F§4.5.
- `signoff` (`yes` | `no`) — whether the **plan** is signed off. Decided by
  `plan` when undecided: `yes` when the change is significant or non-obvious
  (a new feature or concept, a change to data, schema, public interfaces or
  behaviour that is hard to undo, a choice between materially different
  designs, or an interpretation of an unclear request); `no` otherwise.
  A decided value stands (a person may set it in the task file).
- Sketches are always signed off by `sketch-sign-off`; `sketch` no longer
  implies anything about `signoff`.
- Every step that writes an undecided field appends a dated `## Plan` entry
  with the values it wrote and the reason (F§5).

## 3. Slots

| Slot | Producer | Consumers | Attachable |
|---|---|---|---|
| `context` | a person by attachment | `plan`, `sketch`, `implement`, `review` | yes |
| `spec` | `plan` | `plan-sign-off`, `sketch`, `implement`, `review`, `open-pr` | yes — an attached spec skips `plan` |
| `sketches` | `sketch` | `sketch-sign-off`, `implement`, `review` | no |
| `signoff-plan` | `plan-sign-off` | `implement`, `review`, `open-pr` | no |
| `signoff-sketches` | `sketch-sign-off` | `implement`, `review`, `open-pr` | no |

The slot `signoff` is replaced by the two per-gate slots; slot contents keep
the F§4.5 sign-off format with `- Subject: plan` or `- Subject: sketches`.

## 4. `plan`

An agent (model `models.plan`, default `opus`; access `read`, cwd the project
clone at `origin/<base>`, the work directory as a read root) researches the
code and writes a proposal for the overall solution. Input: the task
(description, Plan entries, criteria), the project's `stack`, the `context`
slot, and on a revision round the previous `spec` slot and the person's
feedback (findings).

Output schema:

```ts
{
  summary: string;              // the solution in two or three sentences
  design: string;               // the approach: components, data shapes, flows, signatures to add or change
  changes: { path: string; intent: string }[];  // files to create or modify, one line of intent each
  implications: string;         // effects on the rest of the system: behaviour, data, interfaces, users, operations
  risks: string;                // what could go wrong and how the design limits it
  alternatives: string;         // designs considered and why not chosen; "none" when there was one obvious design
  testing: string;              // how the acceptance criteria will be shown (which tests)
  signoff: { needed: boolean; reason: string };
}
```

The harness writes the `spec` slot (markdown: `# Spec — <ID>`, `- Round: <k>`,
then `## Summary`, `## Design`, `## Changes`, `## Implications`, `## Risks`,
`## Alternatives`, `## Testing`), writes `signoff` from `signoff.needed` when
undecided (with a Plan entry), logs `plan: round <k>` and writes the artifact
`plan`. A round beyond `limits.revision-rounds` aborts with reason
`no sign-off after <n> plan rounds`.

## 5. The sign-off gate

`createSignOffGate(def)` builds a step from a gate definition; both gates are
instances, and a later gate is one more definition:

```ts
interface SignOffGate {
  name: string;                        // step name: 'plan-sign-off' | 'sketch-sign-off'
  slot: SlotName;                      // the decision slot it fills
  subject: 'plan' | 'sketches';        // written to the slot's Subject line
  applies(task: Task): boolean;        // the route says this gate runs
  revise: string;                      // the step a revision rewinds to ('plan' | 'sketch')
  roundOf(ctx): Promise<number>;       // the subject's current round
  post(ctx): Promise<{ text: string; files: { path: string; title: string }[] }>;  // the subject message
  options(ctx): Promise<number[]>;     // option numbers an answer may pick; [] for go/no-go
  approved(ctx, decision): Promise<{ slotBody: string; criteria?: Criterion[]; log: string }>;
}
```

The gate runs when `applies(task)` and its slot is empty. Its behaviour is the
F§4.5 sign-off for every gate: first entry posts the subject with the
requester pinged and the how-to-answer line, then `suspend` with `postedAt`
and the round; resume classifies the non-bot messages after `postedAt` with
the `sign-off` agent; `approve` fills the slot and continues; `revise` returns
`rewind` to `revise` with the feedback as findings and `budget: false`, or
aborts `no sign-off after <n> <subject> rounds` at `limits.revision-rounds`;
`reject` stops with `status: 'discarded'`; `none` posts the reminder and
suspends again. An option number is required only when `options` is
non-empty.

- **`plan-sign-off`** posts `<@requester> <ID>: plan for "<title>" — round
  <k>. I start once you sign off.`, the summary, the implications, the risks
  and the list of changes, with the full `spec` slot attached as
  `<ID>-spec-round-<k>.md`. Go/no-go.
- **`sketch-sign-off`** is the F§4.5 sketch sign-off (pictures, numbered
  options, the `[human]` criterion on approval).

## 6. References for the build

`sketch` receives the `spec` slot so the mock-ups follow the plan.
`implement` receives the `spec` slot and is told to implement according to
it — departing only where the code proves it wrong, and saying so in its
summary — plus the approved sketch. `review` receives the `spec` slot and
both sign-off slots; a departure from a plan a person signed off is a
blocking scope finding, a departure from an unsigned plan a non-blocking one.
`open-pr` adds the spec summary and both sign-offs to the verification report.

## 7. Configuration

- `models.plan` (default `opus`); `models.implement` default `sonnet`, and the
  repo's `factory.yml` sets `implement: sonnet`.
- Project `limits.revision-rounds` (default 3) bounds every gate's rounds;
  it replaces `limits.sketch-rounds`.

## 8. Build

One wave: implement, write-tests, run-tests in the one checkout. Build gate
`npm run typecheck`; tests `npm test`. The implementation folds this document
into FACTORY_SPEC.md (§4.2, §4.5, §5, §6, §8, §9, §10) and leaves a pointer
line at the top of this file.
