# Attaching files to interactive session replies

## What it does
An interactive Slack session can now show local files (screenshots, images, logs) in its thread. The agent names the files in its answer, and the listener uploads them with the reply text. It uses `channel.postFiles`, the same upload path the sketch step uses.

## How to use it (agent side)
The session's structured output is `{ reply, close, attachments? }`. `attachments` is an optional list of `{ path, title? }`:

- `path` is absolute or relative to the checkout.
- `title` is optional. It defaults to the file name.
- There can be at most 10 files.

Example: `{ "reply": "Sketches for FAC-72", "close": false, "attachments": [{ "path": "data/work/FAC-72/sketches/round-1/1.png", "title": "Round 1, sketch 1" }] }`

`src/prompts/session.md` tells the agent this.

## Rules
A file is uploaded only if it passes these checks, with symlinks resolved:
- It exists.
- It is a regular file.
- It is readable.
- It lies inside the checkout or the factory home.

A file that fails is not uploaded. The reply is still posted, with one line per skipped file: `- Not attached <path>: <reason>`. The reasons are `not found`, `not a file`, `not readable`, `outside the checkout and the factory home` and `more than 10 files`. A path named twice is uploaded once.

A reply with no files is posted with `post`, as before. If the upload itself fails, the reply is posted as text with `- Files not attached: <error>`, and the failure is logged.

## Where it is described
The behaviour is in `FACTORY_SPEC.md` (§4.7 index row), `docs/spec/04.7-interactive-sessions.md` and `README.md`.
