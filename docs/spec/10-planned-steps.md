Part of the [Anthill Factory specification](../../FACTORY_SPEC.md).

## 10. Planned steps

The step contract is sized for these; none is built yet.

| Step | Position | Behaviour |
|---|---|---|
| `context` | after `judge`, before `plan` | Gathers what the task needs to know (related code, earlier decisions, documents) into the `context` slot (§6), which a person can also fill by attachment. |
| `change-summary` | before `open-pr` | Writes a short companion document for the reviewer: what changed and why, in plain language, with before/after comparisons where they help. |
| `ci-watch` | after `report` | Follows the PR's CI and merge state; sets `done` or `discarded`; reports CI failures to the thread. |
