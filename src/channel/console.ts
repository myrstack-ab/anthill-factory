import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import type { Channel, ThreadMessage, ThreadRef } from './channel.js';

const threadFileSchema = z.array(z.object({ ts: z.string(), user: z.string(), text: z.string() }));

export interface ConsoleChannel extends Channel {
  /** Every `post`, in order. */
  posts: { thread: ThreadRef; text: string }[];
  /** Every `ack`, in order. */
  acks: { thread: ThreadRef; messageTs: string }[];
}

/**
 * A Channel for running without Slack. `readThread` returns the messages of
 * the JSON file `threadFile` (an array of `{ ts, user, text }`), whatever the
 * thread asked for; `ack` and `post` write one line each to `out`.
 */
export function createConsoleChannel(
  threadFile: string,
  out: (line: string) => void = (line) => void process.stdout.write(`${line}\n`),
): ConsoleChannel {
  const channel: ConsoleChannel = {
    posts: [],
    acks: [],
    async ack(thread, messageTs) {
      channel.acks.push({ thread, messageTs });
      out(`[ack ${thread.channel}/${messageTs}]`);
    },
    async readThread(): Promise<ThreadMessage[]> {
      const parsed = threadFileSchema.safeParse(JSON.parse(await readFile(threadFile, 'utf8')));
      if (!parsed.success) {
        throw new Error(`${threadFile}: expected a JSON array of { ts, user, text } messages`);
      }
      return parsed.data;
    },
    async post(thread, text) {
      channel.posts.push({ thread, text });
      out(`[post ${thread.channel}/${thread.threadTs}] ${text}`);
    },
  };
  return channel;
}
