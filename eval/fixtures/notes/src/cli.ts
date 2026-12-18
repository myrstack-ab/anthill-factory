import { resolve } from 'node:path';
import { formatNote, formatTable, formatTagCounts } from './format.ts';
import { addNote, getNote, listNotes, removeNote, tagCounts, tagNote } from './notes.ts';
import { openFileStore } from './store.ts';
import type { NoteStore } from './store.ts';
import { parseTagList } from './tags.ts';
import type { Clock } from './types.ts';
import { NotesError } from './types.ts';

export const USAGE = `Usage: notes [--file <path>] <command> [arguments]

Commands:
  add <title> [--body <text>] [--tags <a,b>]   add a note
  list                                         list the notes, newest first
  show <id>                                    show one note
  remove <id>                                  remove a note
  tag <id> [+tag ...] [-tag ...]               add (+) or remove (-) tags
  tags                                         list the tags in use

The notes file defaults to ./notes.json, or $NOTES_FILE when set.`;

/** What a command needs from outside: the store, where output goes, the clock. */
export interface CliIo {
  store: NoteStore;
  out: (line: string) => void;
  clock: Clock;
}

/** Thrown for a malformed command line; the message is shown with the usage. */
export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

export interface ParsedArgs {
  positionals: string[];
  options: Record<string, string>;
}

/**
 * Splits arguments into positionals and `--name value` / `--name=value` options. Every option
 * takes a value; `--` ends option parsing. `allowed` lists the option names a command accepts.
 */
export function parseArgs(args: readonly string[], allowed: readonly string[]): ParsedArgs {
  const positionals: string[] = [];
  const options: Record<string, string> = {};
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--') {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (!arg.startsWith('--') || arg === '--') {
      positionals.push(arg);
      continue;
    }
    const eq = arg.indexOf('=');
    const name = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
    if (!allowed.includes(name)) throw new UsageError(`unknown option --${name}`);
    let value: string | undefined;
    if (eq >= 0) value = arg.slice(eq + 1);
    else {
      value = args[i + 1];
      i += 1;
    }
    if (value === undefined) throw new UsageError(`--${name} needs a value`);
    options[name] = value;
  }
  return { positionals, options };
}

function one(positionals: string[], what: string): string {
  if (positionals.length === 0) throw new UsageError(`missing ${what}`);
  if (positionals.length > 1) throw new UsageError(`unexpected argument: ${positionals[1]}`);
  return positionals[0]!;
}

function none(positionals: string[]): void {
  if (positionals.length > 0) throw new UsageError(`unexpected argument: ${positionals[0]}`);
}

/** Runs one command against the store. */
export function runCommand(command: string, args: readonly string[], io: CliIo): void {
  switch (command) {
    case 'add': {
      const { positionals, options } = parseArgs(args, ['body', 'tags']);
      if (positionals.length === 0) throw new UsageError('missing title');
      const note = addNote(
        io.store,
        { title: positionals.join(' '), body: options.body ?? '', tags: options.tags === undefined ? [] : parseTagList(options.tags) },
        io.clock,
      );
      io.out(`added ${note.id}: ${note.title}`);
      return;
    }
    case 'list': {
      const { positionals } = parseArgs(args, []);
      none(positionals);
      io.out(formatTable(listNotes(io.store)));
      return;
    }
    case 'show': {
      const { positionals } = parseArgs(args, []);
      io.out(formatNote(getNote(io.store, one(positionals, 'note id')), io.clock()));
      return;
    }
    case 'remove': {
      const { positionals } = parseArgs(args, []);
      const note = removeNote(io.store, one(positionals, 'note id'));
      io.out(`removed ${note.id}: ${note.title}`);
      return;
    }
    case 'tag': {
      // Tag arguments start with `+` or `-`, so they are taken as they are, not parsed as options.
      const [id, ...changes] = args;
      if (id === undefined) throw new UsageError('missing note id');
      const add = changes.filter((c) => c.startsWith('+')).map((c) => c.slice(1));
      const remove = changes.filter((c) => c.startsWith('-')).map((c) => c.slice(1));
      const other = changes.find((c) => !c.startsWith('+') && !c.startsWith('-'));
      if (other !== undefined) throw new UsageError(`a tag change starts with + or -: ${other}`);
      if (add.length + remove.length === 0) throw new UsageError('no tag changes given');
      const note = tagNote(io.store, id, add, remove, io.clock);
      io.out(`${note.id}: ${note.tags.length > 0 ? note.tags.map((t) => `#${t}`).join(' ') : 'no tags'}`);
      return;
    }
    case 'tags': {
      const { positionals } = parseArgs(args, []);
      none(positionals);
      io.out(formatTagCounts(tagCounts(io.store)));
      return;
    }
    default:
      throw new UsageError(`unknown command: ${command}`);
  }
}

/**
 * The CLI: `notes [--file <path>] <command> …`. Returns the exit code: 0 on success, 1 for a
 * refused request (`NotesError`), 2 for a malformed command line. Errors go to `err`.
 */
export function main(
  argv: readonly string[],
  env: Record<string, string | undefined> = process.env,
  out: (line: string) => void = (line) => console.log(line),
  err: (line: string) => void = (line) => console.error(line),
  clock: Clock = Date.now,
): number {
  let args = [...argv];
  let file = env.NOTES_FILE ?? 'notes.json';
  if (args[0] === '--file' || args[0]?.startsWith('--file=')) {
    const value = args[0] === '--file' ? args[1] : args[0].slice('--file='.length);
    if (value === undefined || value === '') {
      err('--file needs a value');
      return 2;
    }
    file = value;
    args = args.slice(args[0] === '--file' ? 2 : 1);
  }
  const [command, ...rest] = args;
  if (command === undefined || command === 'help' || command === '--help') {
    out(USAGE);
    return command === undefined ? 2 : 0;
  }
  try {
    runCommand(command, rest, { store: openFileStore(resolve(file)), out, clock });
    return 0;
  } catch (error) {
    if (error instanceof UsageError) {
      err(`${error.message}\n\n${USAGE}`);
      return 2;
    }
    if (error instanceof NotesError) {
      err(error.message);
      return 1;
    }
    throw error;
  }
}

if (import.meta.main) {
  process.exitCode = main(process.argv.slice(2));
}
