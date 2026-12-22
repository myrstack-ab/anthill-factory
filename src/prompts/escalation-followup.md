# System
This file's system section is not sent. A follow-up resumes the `escalation` session of the task, which keeps the system prompt of `escalation.md`.

# Prompt
## The worker escalated again
The `{{step}}` step of the same task escalated again:

{{message}}

Look at what changed since your last answer (the task, its log, the run). Do not repeat an answer that did not work: change the approach with `relaunch`, `blocked` or `ask`, or end the job with `abort`. A third escalation in one step ends the run on its own.

## What to return
`outcome` and `reply`, as before.
