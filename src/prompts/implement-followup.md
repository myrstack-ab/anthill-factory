# System
This file's system section is not sent. A follow-up resumes the `implement` agent's own session, which keeps the system prompt of `implement.md`.

# Prompt
## Findings
The `{{from}}` step rejected the attempt you just made with these findings:

{{findingsBlock}}

## Brief
{{brief}}

{{readingRule}}## How to work
The working directory holds your attempt, uncommitted or committed by the harness. Fix only what the findings name and keep the rest of the attempt. Re-read a file only when the findings concern it or you need an exact detail you do not remember, by range (`sed -n 'a,bp'` or `Read` with `offset` and `limit`), using the brief's references. Then run the project's commands to check your fix; the factory runs them again itself.

The rules of your system prompt and of the first prompt still hold: work only inside the working directory, do not commit or push, do not touch protected paths, do not delete or weaken tests, stay within the size limits. Call `escalate`, with a message describing the problem, when the findings cannot be fixed within those rules.

## What to return
`summary`: a few sentences on what you changed in this attempt and which test covers which criterion, and every departure from the spec with its reason.
