/**
 * The overseer's journal (FAC-47): notes it keeps for itself about the themes of the failures it
 * sees. A plain Markdown file under the factory home that outlives the session and the process.
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/** `<home>/overseer/journal.md` */
export function overseerJournalPath(home: string): string {
  return join(home, 'overseer', 'journal.md');
}

export interface Journal {
  /** The whole journal; empty when there is none yet. */
  read(): Promise<string>;
  /** Adds `- <ISO time> <entry>` on a new line. */
  append(entry: string): Promise<void>;
  /** Replaces the journal with `text`. */
  replace(text: string): Promise<void>;
}

export interface JournalOptions {
  /** The longest journal, in characters. */
  limit: number;
  /** Shortens a journal that passed the limit; undefined when it cannot. */
  summarize(text: string, limit: number): Promise<string | undefined>;
  now?: () => Date;
  log: (line: string) => void;
}

/** Cuts `text` to at most `limit` characters: oldest whole lines go first; a single line too long keeps its tail. */
export function truncateJournal(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const lines = text.split('\n');
  while (lines.length > 1 && lines.join('\n').length > limit) lines.shift();
  const kept = lines.join('\n');
  return kept.length > limit ? kept.slice(kept.length - limit) : kept;
}

/** Opens the journal of the factory at `home`. Writes are serialized and atomic (tmp file, rename). */
export function openJournal(home: string, options: JournalOptions): Journal {
  const file = overseerJournalPath(home);
  const now = options.now ?? ((): Date => new Date());
  let chain: Promise<unknown> = Promise.resolve();

  const load = async (): Promise<string> => {
    try {
      return await readFile(file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return '';
      throw err;
    }
  };

  const store = async (text: string): Promise<void> => {
    await mkdir(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    await writeFile(tmp, text, 'utf8');
    await rename(tmp, file);
  };

  const shorten = async (text: string): Promise<string> => {
    if (text.length <= options.limit) return text;
    let summary: string | undefined;
    try {
      summary = await options.summarize(text, options.limit);
    } catch (err) {
      options.log(`overseer: journal summary failed — ${err instanceof Error ? err.message : String(err)}`);
    }
    const chosen = summary !== undefined && summary.trim() !== '' ? summary.trim() : text;
    return truncateJournal(chosen.endsWith('\n') ? chosen : `${chosen}\n`, options.limit);
  };

  const enqueue = (work: () => Promise<void>): Promise<void> => {
    const next = chain.then(work);
    chain = next.catch(() => undefined);
    return next;
  };

  return {
    read: () => chain.then(load),
    append: (entry) =>
      enqueue(async () => {
        const before = await load();
        const line = `- ${now().toISOString()} ${entry.replace(/\s*\n\s*/g, ' ').trim()}\n`;
        await store(await shorten(before === '' || before.endsWith('\n') ? before + line : `${before}\n${line}`));
      }),
    replace: (text) => enqueue(async () => store(await shorten(text === '' || text.endsWith('\n') ? text : `${text}\n`))),
  };
}
