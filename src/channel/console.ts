import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import type { Button, Channel, ChannelFile, ThreadMessage, ThreadRef } from './channel.js';
import { PRESENCE_REACTION, STATUS_REACTIONS, type StatusReaction } from './status.js';

const threadFileSchema = z.array(z.object({ ts: z.string(), user: z.string(), text: z.string(), factory: z.boolean().optional() }));

export interface ConsoleChannel extends Channel {
  /** Every `post`, in order. */
  posts: { thread: ThreadRef; text: string; buttons?: readonly Button[] }[];
  /** Every `postFiles`, in order. */
  filePosts: { thread: ThreadRef; text: string; files: ChannelFile[] }[];
  /** Every `setStatus`, in order. */
  statuses: { thread: ThreadRef; status: StatusReaction }[];
}

/**
 * A ts source in Slack's `<seconds>.<microseconds>` form, from the clock, strictly increasing across
 * calls, so messages the console channel posts order after each other and after earlier messages.
 */
function createTsClock(now: () => number = Date.now): () => string {
  let last = 0n;
  return () => {
    let micros = BigInt(now()) * 1000n;
    if (micros <= last) micros = last + 1n;
    last = micros;
    const seconds = micros / 1_000_000n;
    const fraction = (micros % 1_000_000n).toString().padStart(6, '0');
    return `${seconds}.${fraction}`;
  };
}

/**
 * A Channel for running without Slack. `readThread` returns the messages of
 * the JSON file `threadFile` (an array of `{ ts, user, text }`), whatever the
 * thread asked for; `setStatus` and `post` write one line each to `out`; `postFiles` writes the text line
 * and one line per file (title and path). `post` and `postFiles` resolve with a clock-based ts in
 * Slack's `<seconds>.<microseconds>` form, strictly increasing within one channel.
 */
export function createConsoleChannel(
  threadFile: string,
  out: (line: string) => void = (line) => void process.stdout.write(`${line}\n`),
): ConsoleChannel {
  const nextTs = createTsClock();
  const channel: ConsoleChannel = {
    posts: [],
    filePosts: [],
    statuses: [],
    async setStatus(thread, status) {
      channel.statuses.push({ thread, status });
      out(`[status ${thread.channel}/${thread.threadTs} :${PRESENCE_REACTION}: :${STATUS_REACTIONS[status]}:]`);
    },
    async readThread(_thread, _options): Promise<ThreadMessage[]> {
      const parsed = threadFileSchema.safeParse(JSON.parse(await readFile(threadFile, 'utf8')));
      if (!parsed.success) {
        throw new Error(`${threadFile}: expected a JSON array of { ts, user, text } messages`);
      }
      return parsed.data;
    },
    async post(thread, text, options) {
      channel.posts.push({ thread, text, ...(options?.buttons !== undefined ? { buttons: options.buttons } : {}) });
      out(`[post ${thread.channel}/${thread.threadTs}] ${text}`);
      return { ts: nextTs() };
    },
    async postFiles(thread, text, files) {
      channel.filePosts.push({ thread, text, files: files.map((file) => ({ ...file })) });
      out(`[post ${thread.channel}/${thread.threadTs}] ${text}`);
      for (const file of files) out(`[file ${file.title}] ${file.path}`);
      return { ts: nextTs() };
    },
  };
  return channel;
}
