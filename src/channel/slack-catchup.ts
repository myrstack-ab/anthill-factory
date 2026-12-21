/**
 * Catching up on Slack messages the listener missed while it was down (WATCH_SPEC.md §3a).
 *
 * Socket Mode delivers an event only to an open connection, and Slack does not promise to deliver
 * it later. The listener therefore keeps a small journal: when it was last connected, and the
 * messages it has already taken in. On start it reads each bound channel's history since then
 * and passes every message it never received to the intake, which acknowledges and queues it
 * like a live event.
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import type { MentionIntake, MessageEvent } from './slack.js';

/** The journal file of a factory home. */
export function slackJournalPath(home: string): string {
  return join(home, 'slack-intake.json');
}

/** Message keys remembered across restarts, newest last. */
export const JOURNAL_SEEN_LIMIT = 1000;
/** How often the listener records that it is still connected. */
export const JOURNAL_HEARTBEAT_MS = 60_000;
/** Read back this far before the last recorded connection: covers the time since the last heartbeat. */
export const CATCH_UP_OVERLAP_MS = 2 * 60_000;
/** Never read back further than this: older messages are left alone and logged as skipped. */
export const CATCH_UP_MAX_MS = 24 * 60 * 60_000;
/** Threads started this long before the gap are still read for replies posted in the gap. */
export const CATCH_UP_THREAD_LOOKBACK_MS = 7 * 24 * 60 * 60_000;
/** Pages read per channel history and per thread. */
export const CATCH_UP_MAX_PAGES = 20;
const PAGE_SIZE = 200;

interface JournalFile {
  /** Epoch ms of the last moment the listener was known to be connected. */
  connectedAt?: number;
  /** `<channel>/<ts>` keys (and `click/…` keys) the intake already took in. */
  seen?: string[];
}

export interface SlackJournal {
  /** When the previous process was last connected; undefined on the first start. */
  readonly lastConnectedAt: number | undefined;
  /** Keys the previous processes took in, oldest first. */
  readonly seen: readonly string[];
  /** Records a key the intake took in. The write happens in the background. */
  remember(key: string): void;
  /** Records that the listener is connected now. The write happens in the background. */
  touch(): void;
  /** Resolves once every write asked for so far is on disk. */
  flush(): Promise<void>;
}

/** Opens the journal; a missing or unreadable file is a first start. Writes are atomic (tmp + rename). */
export async function openSlackJournal(file: string, options: { now: () => number; log: (line: string) => void }): Promise<SlackJournal> {
  let state: JournalFile = {};
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8')) as unknown;
    if (typeof parsed === 'object' && parsed !== null) state = parsed as JournalFile;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      options.log(`slack: journal ${file} unreadable, starting without it — ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const lastConnectedAt = typeof state.connectedAt === 'number' ? state.connectedAt : undefined;
  const seen = Array.isArray(state.seen) ? state.seen.filter((k): k is string => typeof k === 'string').slice(-JOURNAL_SEEN_LIMIT) : [];
  const keys = [...seen];
  let connectedAt = lastConnectedAt;
  let chain: Promise<void> = Promise.resolve();

  const save = (): void => {
    const body = JSON.stringify({ connectedAt, seen: keys } satisfies JournalFile);
    chain = chain
      .then(async () => {
        await mkdir(dirname(file), { recursive: true });
        const tmp = `${file}.${process.pid}.tmp`;
        await writeFile(tmp, body);
        await rename(tmp, file);
      })
      .catch((err: unknown) => options.log(`slack: could not write journal ${file} — ${err instanceof Error ? err.message : String(err)}`));
  };

  return {
    lastConnectedAt,
    seen,
    remember(key) {
      keys.push(key);
      if (keys.length > JOURNAL_SEEN_LIMIT) keys.splice(0, keys.length - JOURNAL_SEEN_LIMIT);
      save();
    },
    touch() {
      connectedAt = options.now();
      save();
    },
    flush: () => chain,
  };
}

// ---- reading history ----

/** A message as `conversations.history` / `conversations.replies` return it (the fields read here). */
export interface HistoryMessage {
  ts?: string;
  thread_ts?: string;
  user?: string;
  text?: string;
  subtype?: string;
  bot_id?: string;
  reply_count?: number;
  latest_reply?: string;
}

interface HistoryPage {
  messages?: HistoryMessage[];
  has_more?: boolean;
  response_metadata?: { next_cursor?: string };
}

/** The part of the Slack Web API the catch-up reads. */
export interface HistoryApi {
  conversations: {
    history(args: { channel: string; oldest: string; limit: number; cursor?: string }): Promise<HistoryPage>;
    replies(args: { channel: string; ts: string; oldest: string; limit: number; cursor?: string }): Promise<HistoryPage>;
  };
}

/** Epoch ms → a Slack `ts`. */
export function tsFromMs(ms: number): string {
  return (ms / 1000).toFixed(6);
}

function tsValue(ts: string): number {
  return Number(ts);
}

async function readPages(
  fetch: (cursor: string | undefined) => Promise<HistoryPage>,
  onPage: (messages: HistoryMessage[]) => void,
): Promise<boolean> {
  let cursor: string | undefined;
  for (let page = 0; page < CATCH_UP_MAX_PAGES; page += 1) {
    const result = await fetch(cursor);
    onPage(result.messages ?? []);
    cursor = result.response_metadata?.next_cursor || undefined;
    if (result.has_more !== true || cursor === undefined) return true;
  }
  return false;
}

/**
 * Every message posted after `since` (epoch ms) in `channel`: top-level messages, and replies in
 * threads started up to `CATCH_UP_THREAD_LOOKBACK_MS` earlier. Oldest first, each once.
 */
export async function missedMessages(
  client: HistoryApi,
  channel: string,
  since: number,
  log: (line: string) => void,
): Promise<MessageEvent[]> {
  const sinceTs = tsFromMs(since);
  const found = new Map<string, MessageEvent>();
  const add = (m: HistoryMessage): void => {
    if (m.ts === undefined || tsValue(m.ts) <= tsValue(sinceTs) || found.has(m.ts)) return;
    found.set(m.ts, { channel, ts: m.ts, thread_ts: m.thread_ts, user: m.user, text: m.text, subtype: m.subtype, bot_id: m.bot_id });
  };
  const threads: string[] = [];
  const complete = await readPages(
    (cursor) => client.conversations.history({ channel, oldest: tsFromMs(since - CATCH_UP_THREAD_LOOKBACK_MS), limit: PAGE_SIZE, ...(cursor === undefined ? {} : { cursor }) }),
    (messages) => {
      for (const m of messages) {
        add(m);
        if (m.ts !== undefined && (m.reply_count ?? 0) > 0 && m.latest_reply !== undefined && tsValue(m.latest_reply) > tsValue(sinceTs)) threads.push(m.ts);
      }
    },
  );
  if (!complete) log(`slack: catch-up read only the newest ${CATCH_UP_MAX_PAGES * PAGE_SIZE} messages of ${channel}`);
  for (const ts of threads) {
    const whole = await readPages(
      (cursor) => client.conversations.replies({ channel, ts, oldest: sinceTs, limit: PAGE_SIZE, ...(cursor === undefined ? {} : { cursor }) }),
      (messages) => {
        for (const m of messages) add(m);
      },
    );
    if (!whole) log(`slack: catch-up read only part of thread ${channel}/${ts}`);
  }
  return [...found.values()].sort((a, b) => tsValue(a.ts) - tsValue(b.ts));
}

/** Where the catch-up starts: just before the last connection, at most `CATCH_UP_MAX_MS` back. */
export function catchUpSince(lastConnectedAt: number, now: number): { since: number; clipped: boolean } {
  const wanted = lastConnectedAt - CATCH_UP_OVERLAP_MS;
  const floor = now - CATCH_UP_MAX_MS;
  return wanted < floor ? { since: floor, clipped: true } : { since: wanted, clipped: false };
}

/**
 * Reads back what the listener missed since the journal's last connection and hands each message
 * to the intake. Nothing on a first start (no journal). A channel whose history cannot be read is
 * logged and skipped. Returns how many messages were taken in.
 */
export async function catchUpMissed(options: {
  client: HistoryApi;
  intake: Pick<MentionIntake, 'catchUp'>;
  channels: Iterable<string>;
  lastConnectedAt: number | undefined;
  now: number;
  log: (line: string) => void;
}): Promise<number> {
  const { log } = options;
  if (options.lastConnectedAt === undefined) return 0;
  const { since, clipped } = catchUpSince(options.lastConnectedAt, options.now);
  if (clipped) {
    log(`slack: down since ${new Date(options.lastConnectedAt).toISOString()}; catching up only from ${new Date(since).toISOString()}, earlier messages are not read back`);
  }
  let taken = 0;
  for (const channel of options.channels) {
    let messages: MessageEvent[];
    try {
      messages = await missedMessages(options.client, channel, since, log);
    } catch (err) {
      log(`slack: catch-up could not read ${channel}; messages posted there since ${new Date(since).toISOString()} may be lost — ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    for (const message of messages) {
      if (await options.intake.catchUp(message)) {
        taken += 1;
        log(`slack: caught up on ${channel}/${message.ts}, posted while the listener was down`);
      }
    }
  }
  return taken;
}
