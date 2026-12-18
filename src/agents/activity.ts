import type { AgentActivity } from '../types.js';

// What an agent did with its tools, read off the SDK messages (EVAL_SPEC.md A2). Shared by the
// runner and the eval's transcript reader.

/** The programs whose file arguments `bashReadPaths` counts as files read. */
export const SHELL_READERS: readonly string[] = ['cat', 'head', 'tail', 'sed', 'nl', 'less', 'wc', 'grep', 'rg', 'get-content', 'gc', 'type'];

/** The readers whose first non-option argument is a script or pattern, not a file. */
const PATTERN_FIRST: readonly string[] = ['sed', 'grep', 'rg'];

/** The options of `sed`, `grep` and `rg` that carry the script or pattern in the next argument. */
const PATTERN_OPTIONS: readonly string[] = ['-e', '--expression', '--regexp'];

/** The shell tools whose `command` input `collectActivity` reads. */
export const SHELL_TOOLS: readonly string[] = ['Bash', 'PowerShell'];

type Piece = { kind: 'word'; text: string } | { kind: 'redirect'; bare: boolean } | { kind: 'separator' };

const REDIRECT = /^(\d*|&)(>>?|<<?<?)(&\d*)?/;

/**
 * Splits a command line into words, redirections and separators (`&&`, `||`, `;`, `|`, `&`,
 * newlines). Quotes group and are stripped; a separator inside quotes is text. Backslashes are
 * kept as written (Windows paths).
 */
function lex(command: string): Piece[] {
  const pieces: Piece[] = [];
  let i = 0;
  const n = command.length;
  while (i < n) {
    const ch = command[i]!;
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      i += 1;
      continue;
    }
    if (ch === '\n' || ch === ';' || ch === '|' || (ch === '&' && command[i + 1] !== '>')) {
      pieces.push({ kind: 'separator' });
      i += ch !== '\n' && command[i + 1] === ch ? 2 : 1;
      continue;
    }
    const redirect = REDIRECT.exec(command.slice(i));
    if (redirect !== null && redirect[0].length > 0 && /[<>]/.test(redirect[0])) {
      i += redirect[0].length;
      const bare = i >= n || command[i] === ' ' || command[i] === '\t';
      // `2>&1` names no file; `>file` and `> file` do (the next word, when bare).
      if (redirect[3] !== undefined) pieces.push({ kind: 'redirect', bare: false });
      else {
        pieces.push({ kind: 'redirect', bare });
        if (!bare) while (i < n && !/[\s;|&]/.test(command[i]!)) i += 1;
      }
      continue;
    }
    let word = '';
    while (i < n) {
      const c = command[i]!;
      if (c === "'" || c === '"') {
        const end = command.indexOf(c, i + 1);
        const stop = end < 0 ? n : end;
        word += command.slice(i + 1, stop);
        i = stop + 1;
        continue;
      }
      if (/[\s;|&<>]/.test(c)) break;
      word += c;
      i += 1;
    }
    pieces.push({ kind: 'word', text: word });
  }
  return pieces;
}

/** The program name of a word: its last path component, lower-cased, without `.exe`. */
function programName(word: string): string {
  return (word.split(/[\\/]/).pop() ?? word).toLowerCase().replace(/\.exe$/, '');
}

/** The file arguments of one simple command (its words), when its program reads files. */
function segmentReads(words: string[]): string[] {
  // Leading `NAME=value` assignments are environment, not the program.
  while (words.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0]!)) words.shift();
  const program = words.length > 0 ? programName(words[0]!) : '';
  if (!SHELL_READERS.includes(program)) return [];
  let patternTaken = !PATTERN_FIRST.includes(program);
  const paths: string[] = [];
  for (let k = 1; k < words.length; k += 1) {
    const word = words[k]!;
    if (word.startsWith('-')) {
      if (!patternTaken && PATTERN_OPTIONS.includes(word)) {
        patternTaken = true;
        k += 1;
      } else if (!patternTaken && /^(--expression=|--regexp=|-e.)/.test(word)) {
        patternTaken = true;
      }
      continue;
    }
    if (!patternTaken) {
      patternTaken = true;
      continue;
    }
    if (word === '' || /^\+?\d+$/.test(word)) continue;
    paths.push(word);
  }
  return paths;
}

/**
 * The files a shell command reads, by heuristic (EVAL_SPEC.md A2): the command is split on `&&`,
 * `||`, `;`, `|` and newlines; for each part whose program is `cat`, `head`, `tail`, `sed`, `nl`,
 * `less`, `wc`, `grep`, `rg`, `Get-Content`, `gc` or `type`, the arguments that are not options
 * (no leading `-`), not the `sed` script or `grep`/`rg` pattern (their first non-option argument,
 * or the argument of `-e`), and not numbers, quotes stripped, in order. Redirection targets are
 * not arguments. It never throws.
 */
export function bashReadPaths(command: string): string[] {
  try {
    const paths: string[] = [];
    let words: string[] = [];
    let skipNext = false;
    const flush = (): void => {
      paths.push(...segmentReads(words));
      words = [];
    };
    for (const piece of lex(command)) {
      if (piece.kind === 'separator') {
        flush();
        skipNext = false;
      } else if (piece.kind === 'redirect') {
        skipNext = piece.bare;
      } else if (skipNext) {
        skipNext = false;
      } else {
        words.push(piece.text);
      }
    }
    flush();
    return paths;
  } catch {
    return [];
  }
}

/** An empty activity record. */
export function emptyActivity(): AgentActivity {
  return { tools: {}, reads: [], searches: [] };
}

/** The name of the built-in tool that starts a subagent (SURVEY_SPEC.md §2.2). */
export const AGENT_TOOL = 'Agent';

/**
 * Adds the `tool_use` blocks of an `assistant` message to `activity` (EVAL_SPEC.md A2) and returns
 * how many tool calls, read calls and reader calls it held. A `Read` is a read call; a `Bash` or
 * `PowerShell` call is one when `bashReadPaths` finds a file in its command, and adds those files to
 * `reads`; an `Agent` call is a reader call. A message with a `parent_tool_use_id` comes from a
 * reader agent (SURVEY_SPEC.md §2.3): its reads and searches go to `activity.delegated`, and it adds
 * nothing to `tools` or the counts. Any other message adds nothing. It never throws.
 */
export function collectActivity(activity: AgentActivity, message: unknown): { toolCalls: number; readCalls: number; readerCalls: number } {
  const counted = { toolCalls: 0, readCalls: 0, readerCalls: 0 };
  try {
    const msg = message as { type?: unknown; parent_tool_use_id?: unknown; message?: { content?: unknown } };
    if (msg.type !== 'assistant' || !Array.isArray(msg.message?.content)) return counted;
    const delegated = typeof msg.parent_tool_use_id === 'string' && msg.parent_tool_use_id !== '';
    for (const block of msg.message.content as unknown[]) {
      const b = block as { type?: unknown; name?: unknown; input?: unknown };
      if (b === null || typeof b !== 'object' || b.type !== 'tool_use' || typeof b.name !== 'string') continue;
      const input = (typeof b.input === 'object' && b.input !== null ? b.input : {}) as Record<string, unknown>;
      let reads: string[] = [];
      let search: string | undefined;
      if (b.name === 'Read') {
        if (typeof input.file_path === 'string') reads = [input.file_path];
      } else if (SHELL_TOOLS.includes(b.name) && typeof input.command === 'string') {
        reads = bashReadPaths(input.command);
      } else if ((b.name === 'Grep' || b.name === 'Glob') && typeof input.pattern === 'string') {
        search = `${b.name} ${input.pattern}${typeof input.path === 'string' && input.path !== '' ? ` in ${input.path}` : ''}`;
      }
      if (delegated) {
        activity.delegated ??= { reads: [], searches: [] };
        activity.delegated.reads.push(...reads);
        if (search !== undefined) activity.delegated.searches.push(search);
        continue;
      }
      activity.tools[b.name] = (activity.tools[b.name] ?? 0) + 1;
      counted.toolCalls += 1;
      if (b.name === 'Read' || reads.length > 0) counted.readCalls += 1;
      if (b.name === AGENT_TOOL) counted.readerCalls += 1;
      activity.reads.push(...reads);
      if (search !== undefined) activity.searches.push(search);
    }
  } catch {
    // A malformed message adds nothing.
  }
  return counted;
}
