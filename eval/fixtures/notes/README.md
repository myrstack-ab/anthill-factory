# notes

A small notes library and command-line tool. Notes are kept in one JSON file; each note has a
title, an optional body, tags, and creation and update times.

## Usage

```
node src/cli.ts [--file <path>] <command> [arguments]
```

| Command | What it does |
|---|---|
| `add <title> [--body <text>] [--tags <a,b>]` | Adds a note and prints its id. |
| `list` | Lists the notes as a table, newest first. |
| `show <id>` | Shows one note in full. |
| `remove <id>` | Removes a note. |
| `tag <id> [+tag ...] [-tag ...]` | Adds (`+`) or removes (`-`) tags. |
| `tags` | Lists the tags in use with their note counts. |

The notes file is `--file`, else `$NOTES_FILE`, else `./notes.json`. A missing file is an empty
notes list; it is created on the first change.

Exit codes: 0 success, 1 a refused request (unknown id, empty title, bad tag), 2 a malformed
command line.

## Library

`src/notes.ts` holds the domain functions (`addNote`, `getNote`, `removeNote`, `tagNote`,
`editNote`, `listNotes`, `notesTagged`, `searchNotes`, `tagCounts`); each takes a `NoteStore`
(`src/store.ts`): `openFileStore(path)` for a JSON file, `createMemoryStore()` for tests. Output
formatting is in `src/format.ts`.

## Development

Node 24 runs the TypeScript sources directly (type stripping); there are no dependencies.

```
node --test "test/**/*.test.ts"     # tests
tsc --noEmit -p tsconfig.json       # type check
```

Sources use only erasable TypeScript syntax and import each other with `.ts` extensions.
