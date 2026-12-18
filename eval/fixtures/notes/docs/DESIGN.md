# Design

## Layers

1. **Store** (`src/store.ts`) — persistence only. A `NoteStore` holds notes in insertion order,
   hands out ids (`n1`, `n2`, … never reused) and saves. The file store writes the whole file
   atomically on `save`; the memory store keeps nothing. The store does no validation of note
   content beyond the file's shape.
2. **Domain** (`src/notes.ts`, `src/tags.ts`) — the rules. Titles are trimmed, non-empty and at
   most 120 characters; tags are normalised (lower case, no leading `#`, letters, digits, `-`,
   `_`). Every changing function saves the store before it returns. Lists are returned newest
   first by creation time; notes created in the same millisecond keep the later-added one first.
   Errors the user can cause are `NotesError` with a code (`not-found`, `invalid`).
3. **Presentation** (`src/format.ts`) — pure functions from notes to text. No function here reads
   the clock; callers pass `now`.
4. **CLI** (`src/cli.ts`) — argument parsing and dispatch. `main` takes its environment, output
   functions and clock as arguments so tests run it in-process. Usage errors exit 2, refused
   requests exit 1.

## Decisions

- One JSON file, rewritten on every change: the expected size is hundreds of notes.
- Ids are opaque strings; a store never reuses one, so an id in an old script cannot point at a
  different note later.
- Times are ISO 8601 UTC strings in the file and in the API; formatting converts them for
  display.
- No dependencies: the project runs on a bare Node 24 install.

## Extending

A new list option belongs in `src/notes.ts` (the domain decides what a list contains and its
order), its flag in `src/cli.ts`, and its rendering, if any, in `src/format.ts`. Each layer has
its own test file under `test/`.
