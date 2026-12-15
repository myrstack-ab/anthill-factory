import { App, webApi as slackWebApi } from '@slack/bolt';
import type { webApi } from '@slack/bolt';
import type { Channel, ThreadMessage, ThreadRef } from './channel.js';

/** The reaction `ack` adds to the mentioning message. */
export const ACK_REACTION = 'eyes';

/** The environment variables holding the Slack secrets. */
export const SLACK_BOT_TOKEN = 'SLACK_BOT_TOKEN';
export const SLACK_APP_TOKEN = 'SLACK_APP_TOKEN';

/** A Slack setup problem found before connecting: a missing token. */
export class SlackConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SlackConfigError';
  }
}

export interface SlackTokens {
  /** Bot token (`xoxb-…`): Web API calls. */
  botToken: string;
  /** App-level token (`xapp-…`): the Socket Mode connection. */
  appToken: string;
}

/** Reads both tokens from the environment; a missing or blank one throws a `SlackConfigError` naming it. */
export function readSlackTokens(env: Readonly<Record<string, string | undefined>> = process.env): SlackTokens {
  const read = (name: string): string => {
    const value = env[name]?.trim();
    if (value === undefined || value === '') {
      throw new SlackConfigError(`${name} is not set (environment or .env)`);
    }
    return value;
  };
  return { botToken: read(SLACK_BOT_TOKEN), appToken: read(SLACK_APP_TOKEN) };
}

// ---- outgoing text ----

const URL_PATTERN = /https?:\/\/[^\s<>|]+/g;
const TRAILING_PUNCTUATION = /[.,;:!?)\]}'"]+$/;

function escapeControl(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

/**
 * Makes text safe to post to Slack: `&`, `<` and `>` become `&amp;`, `&lt;` and `&gt;`, so no part
 * of the text can form Slack control syntax (`<!channel>`, `<@U…>`, `<url|label>`).
 *
 * A URL that starts with one of `linkPrefixes` is the exception: it is emitted as an explicit Slack
 * link (`<url>`) and stays clickable. Such a URL ends at whitespace, `<`, `>` or `|`, and trailing
 * sentence punctuation is left outside the link.
 *
 * A code block — the text between a pair of triple backticks — keeps its backticks and line breaks
 * and gets the escaping only: a URL inside it is never turned into a link, so the block shows the
 * text as written. Triple backticks without a closing pair are ordinary text. Pure.
 */
export function neutraliseSlackText(text: string, linkPrefixes: readonly string[] = []): string {
  // Odd parts are the insides of closed code blocks.
  const parts = text.split('```');
  const closed = parts.length % 2 === 1 ? parts.length : parts.length - 1;
  let out = '';
  for (let i = 0; i < parts.length; i += 1) {
    if (i > 0) out += '```';
    const part = parts[i]!;
    out += i % 2 === 1 && i < closed ? escapeControl(part) : neutraliseProse(part, linkPrefixes);
  }
  return out;
}

function neutraliseProse(text: string, linkPrefixes: readonly string[]): string {
  const prefixes = linkPrefixes.filter((prefix) => prefix !== '');
  let out = '';
  let last = 0;
  for (const match of text.matchAll(URL_PATTERN)) {
    const url = match[0].replace(TRAILING_PUNCTUATION, '');
    if (!prefixes.some((prefix) => url.startsWith(prefix))) continue;
    out += `${escapeControl(text.slice(last, match.index))}<${escapeControl(url)}>`;
    last = match.index + url.length;
  }
  return out + escapeControl(text.slice(last));
}

// ---- channel ----

/** The part of the Slack Web API client the channel uses. A Bolt `app.client` satisfies it. */
export interface SlackWebApi {
  reactions: Pick<webApi.WebClient['reactions'], 'add'>;
  conversations: Pick<webApi.WebClient['conversations'], 'replies'>;
  chat: Pick<webApi.WebClient['chat'], 'postMessage'>;
  auth: Pick<webApi.WebClient['auth'], 'test'>;
}

export interface SlackChannelOptions {
  /** URL prefixes that stay clickable in posted text (see `neutraliseSlackText`). Default none. */
  linkPrefixes?: readonly string[];
}

/** Messages requested per `conversations.replies` page. */
export const REPLIES_PAGE_SIZE = 200;

function platformError(err: unknown): string | undefined {
  if (typeof err !== 'object' || err === null) return undefined;
  const data = (err as { data?: unknown }).data;
  if (typeof data !== 'object' || data === null) return undefined;
  const code = (data as { error?: unknown }).error;
  return typeof code === 'string' ? code : undefined;
}

/**
 * The `Channel` over the Slack Web API.
 * - `ack` adds the `eyes` reaction to the message (a reaction that is already there is not an error).
 * - `readThread` returns the messages of the thread, oldest first, as `{ ts, user, text }`;
 *   `user` is the author's user id, or the bot id for a bot message. The messages of the bot
 *   the client is authenticated as are never among them: its identity is resolved with
 *   `auth.test` on the first read and remembered; a failing `auth.test` fails the read.
 * - `post` sends the text, neutralised, as a reply in the thread.
 */
export function createSlackChannel(client: SlackWebApi, options: SlackChannelOptions = {}): Channel {
  const linkPrefixes = options.linkPrefixes ?? [];

  let self: Promise<{ userId: string | undefined; botId: string | undefined }> | undefined;
  const resolveSelf = (): Promise<{ userId: string | undefined; botId: string | undefined }> => {
    if (self === undefined) {
      const pending = client.auth.test().then((identity) => {
        if (identity.user_id === undefined && identity.bot_id === undefined) {
          throw new Error('slack: auth.test returned neither a user id nor a bot id');
        }
        return { userId: identity.user_id, botId: identity.bot_id };
      });
      // A failed lookup is not remembered; the next read asks again.
      pending.catch(() => {
        if (self === pending) self = undefined;
      });
      self = pending;
    }
    return self;
  };

  return {
    async ack(thread: ThreadRef, messageTs: string): Promise<void> {
      try {
        await client.reactions.add({ channel: thread.channel, timestamp: messageTs, name: ACK_REACTION });
      } catch (err) {
        if (platformError(err) !== 'already_reacted') throw err;
      }
    },

    async readThread(thread: ThreadRef): Promise<ThreadMessage[]> {
      const own = await resolveSelf();
      const seen = new Set<string>();
      const messages: ThreadMessage[] = [];
      let cursor: string | undefined;
      do {
        const page = await client.conversations.replies({
          channel: thread.channel,
          ts: thread.threadTs,
          limit: REPLIES_PAGE_SIZE,
          ...(cursor === undefined ? {} : { cursor }),
        });
        for (const message of page.messages ?? []) {
          if (message.ts === undefined || seen.has(message.ts)) continue;
          seen.add(message.ts);
          if (own.userId !== undefined && message.user === own.userId) continue;
          if (own.botId !== undefined && message.bot_id === own.botId) continue;
          messages.push({
            ts: message.ts,
            user: message.user ?? message.bot_id ?? 'unknown',
            text: message.text ?? '',
          });
        }
        const next = page.response_metadata?.next_cursor;
        cursor = next === undefined || next === '' ? undefined : next;
      } while (cursor !== undefined);
      return messages;
    },

    async post(thread: ThreadRef, text: string): Promise<void> {
      await client.chat.postMessage({
        channel: thread.channel,
        thread_ts: thread.threadTs,
        text: neutraliseSlackText(text, linkPrefixes),
        link_names: false,
        unfurl_links: false,
        unfurl_media: false,
      });
    },
  };
}

/**
 * The `Channel` over a Web API client built from the bot token alone: no Socket Mode connection,
 * no listener. Building it makes no network call.
 */
export function createSlackTokenChannel(botToken: string, options: SlackChannelOptions = {}): Channel {
  return createSlackChannel(new slackWebApi.WebClient(botToken), options);
}

// ---- mentions ----

/** One `app_mention` the listener accepted. */
export interface Mention {
  /** The thread the mention is in; a mention outside a thread is its own thread. */
  thread: ThreadRef;
  /** The ts of the mentioning message. */
  messageTs: string;
  /** The user id of the author, `unknown` when Slack gives none. */
  user: string;
}

/** The fields of an `app_mention` event the listener reads. */
export interface MentionEvent {
  channel: string;
  ts: string;
  thread_ts?: string | undefined;
  user?: string | undefined;
}

/** The mention for an event, or `undefined` when the event's channel is not one of `channels`. */
export function mentionFrom(event: MentionEvent, channels: ReadonlySet<string>): Mention | undefined {
  if (!channels.has(event.channel)) return undefined;
  return {
    thread: { channel: event.channel, threadTs: event.thread_ts ?? event.ts },
    messageTs: event.ts,
    user: event.user ?? 'unknown',
  };
}

export interface MentionQueue {
  /** Adds a job behind every job already queued. Never throws, never rejects. */
  push(job: () => Promise<void>): void;
  /** Jobs queued or running. */
  readonly pending: number;
  /** Resolves when every job queued so far has ended. */
  idle(): Promise<void>;
}

/**
 * An in-memory queue that runs one job at a time, in arrival order. A job that throws or rejects
 * is passed to `onError` and the queue carries on with the next one.
 */
export function createMentionQueue(onError: (err: unknown) => void): MentionQueue {
  let tail: Promise<void> = Promise.resolve();
  let pending = 0;
  return {
    push(job) {
      pending += 1;
      tail = tail
        .then(job)
        .catch((err: unknown) => {
          try {
            onError(err);
          } catch {
            // the error sink itself failed; nothing left to tell
          }
        })
        .finally(() => {
          pending -= 1;
        });
    },
    get pending() {
      return pending;
    },
    idle() {
      return tail;
    },
  };
}

export interface MentionHandlers {
  /**
   * Called as soon as a mention arrives, before it is queued and while an earlier run may still be
   * going (the acknowledgement). A rejection is logged and the mention is queued regardless.
   */
  onReceived?: (mention: Mention) => Promise<void>;
  /** Called from the queue: one mention at a time, in arrival order. A rejection is logged. */
  onMention: (mention: Mention) => Promise<void>;
}

export interface SlackListenerOptions {
  tokens: SlackTokens;
  /** The channel ids the bot acts in (the keys of `slack.channels`); a mention elsewhere is ignored. */
  channels: Iterable<string>;
  /** URL prefixes that stay clickable in posted text. */
  linkPrefixes?: readonly string[];
  /** Receives one line per logged event. Default `console.error`. */
  log?: (line: string) => void;
}

export interface SlackListener {
  /** The `Channel` over this app's Web API client. */
  channel: Channel;
  queue: MentionQueue;
  /** Registers the `app_mention` listener, verifies the bot token and opens the Socket Mode connection. */
  start(handlers: MentionHandlers): Promise<void>;
  /** Closes the connection. A run in flight carries on; queued mentions still run. */
  stop(): Promise<void>;
}

/** Mention ids remembered to drop an event Slack delivers twice. */
const DEDUPE_LIMIT = 1000;

function describe(err: unknown): string {
  return err instanceof Error ? (err.stack ?? err.message) : String(err);
}

/**
 * A Bolt app in Socket Mode that listens to `app_mention` only. Constructing it makes no
 * network call; `start` does.
 */
export function createSlackListener(options: SlackListenerOptions): SlackListener {
  const log = options.log ?? ((line: string) => console.error(line));
  const channels = new Set(options.channels);
  const app = new App({
    token: options.tokens.botToken,
    appToken: options.tokens.appToken,
    socketMode: true,
    // Without this the constructor already calls Slack (`auth.test`); `start` does it instead.
    deferInitialization: true,
  });
  const channel = createSlackChannel(app.client, { linkPrefixes: options.linkPrefixes ?? [] });
  const queue = createMentionQueue((err) => log(`slack: mention handler failed — ${describe(err)}`));
  const delivered = new Set<string>();
  let registered = false;

  app.error(async (error) => {
    log(`slack: listener error — ${describe(error)}`);
  });

  return {
    channel,
    queue,

    async start(handlers: MentionHandlers): Promise<void> {
      if (registered) throw new Error('the Slack listener is already started');
      registered = true;
      app.event('app_mention', async ({ event }) => {
        const mention = mentionFrom(event, channels);
        if (mention === undefined) return;

        const key = `${mention.thread.channel}/${mention.messageTs}`;
        if (delivered.has(key)) return;
        delivered.add(key);
        if (delivered.size > DEDUPE_LIMIT) {
          const oldest = delivered.values().next().value;
          if (oldest !== undefined) delivered.delete(oldest);
        }

        if (handlers.onReceived !== undefined) {
          try {
            await handlers.onReceived(mention);
          } catch (err) {
            log(`slack: could not acknowledge ${key} — ${describe(err)}`);
          }
        }
        queue.push(() => handlers.onMention(mention));
      });
      await app.init();
      await app.start();
    },

    async stop(): Promise<void> {
      await app.stop();
    },
  };
}
