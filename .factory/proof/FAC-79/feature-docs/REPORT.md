# FAC-79: file attachments in interactive session replies

## What shipped
- The session output gains an optional `attachments: [{ path, title? }]` list, with at most 10 entries.
- A new `src/session/attachments.ts` validates each path. The file must exist, be a readable regular file, and lie inside the checkout or the factory home after symlinks are resolved. Duplicate paths are dropped.
- The session manager uploads the files that pass with the reply through `channel.postFiles`.
- A reply with no files still goes through `post`, so plain replies behave as before.
- Each rejected file adds a `- Not attached <path>: <reason>` line to the reply. If the upload throws, the reply falls back to text with a `- Files not attached: <error>` line, and the failure is logged.
- `src/prompts/session.md`, `docs/spec/04.7-interactive-sessions.md`, the `FACTORY_SPEC.md` index row and `README.md` are updated. The feature doc is `attachments.md` in this directory.

## Acceptance criteria
1. Covered by a manager test. It checks that the files and the reply text reach `postFiles` in one call, with the right thread and titles.
2. Covered by a manager test. Plain replies go through `post` and `postFiles` is not called.
3. Covered by unit tests in `test/session/attachments.test.ts` and manager tests. They cover a missing file, a directory, a path outside the allowed places, a symlink that points outside, an unreadable file, and the limit of 10. The reply text is still posted with a note.
4. The prompt, the spec and the README describe it.

## Verification
`npm test` passed: 2315 tests, 0 failures. I did not run a live Slack upload. The tests use a fake channel.

## Reviewer notes
- The allowed roots are the checkout and the factory home. Anything else, including files reached through symlinks, is refused.
- One formatting nit in `manager.ts`: `[called.output.reply.trim(),...session.updates…]` is missing a space after the comma.
