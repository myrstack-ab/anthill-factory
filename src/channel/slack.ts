import { appendFile, mkdir, readFile, rm } from 'node:fs/promises';
import { CONTROL_FLAGS, parseControlFlags } from '../control-flags.js';
import type { FlagRegistry } from '../control-flags.js';
import { basename, dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { App, webApi as slackWebApi } from '@slack/bolt';
import type { webApi } from '@slack/bolt';
import { REQUEST_TYPES } from '../types.js';
import type { RequestType } from '../types.js';
import type { TriggerRule } from '../config.js';
import type { SessionManager } from '../session/manager.js';
import type { Channel, ChannelFile, PostOptions, ReadThreadOptions, ThreadFile, ThreadMessage, ThreadRef } from './channel.js';
import { PRESENCE_REACTION, STATUS_REACTIONS, type StatusReaction } from './status.js';
import { catchUpMissed, JOURNAL_HEARTBEAT_MS, type HistoryApi, type SlackJournal } from './slack-catchup.js';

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

/** A Slack user id as it appears in a mention `<@id>`. */
const USER_ID = /^[UW][A-Z0-9]+$/;

/**
 * Restores the live mentions `<@id>` of `mentions` in text that `neutraliseSlackText` escaped.
 * Ids that are not Slack user ids are ignored. Pure.
 */
export function restoreMentions(neutralised: string, mentions: readonly string[] = []): string {
  let out = neutralised;
  for (const id of mentions) {
    if (!USER_ID.test(id)) continue;
    out = out.replaceAll(`&lt;@${id}&gt;`, `<@${id}>`);
  }
  return out;
}

// ---- channel ----

/** The part of the Slack Web API client the channel uses. A Bolt `app.client` satisfies it. */
export interface SlackWebApi {
  reactions: Pick<webApi.WebClient['reactions'], 'add' | 'remove'>;
  conversations: Pick<webApi.WebClient['conversations'], 'replies' | 'info'>;
  chat: Pick<webApi.WebClient['chat'], 'postMessage' | 'update'>;
  users: Pick<webApi.WebClient['users'], 'info'>;
  auth: Pick<webApi.WebClient['auth'], 'test'>;
  files: Pick<webApi.WebClient['files'], 'uploadV2'>;
}

/** How `postFiles` looks for the message its upload became (see `createSlackChannel`). */
export interface ShareLookup {
  /** `conversations.replies` scans, the first right after the upload. */
  attempts: number;
  /** Wait between two scans. */
  intervalMs: number;
}

/** Ten scans one second apart. */
export const DEFAULT_SHARE_LOOKUP: ShareLookup = { attempts: 10, intervalMs: 1000 };

export interface SlackChannelOptions {
  /** URL prefixes that stay clickable in posted text (see `neutraliseSlackText`). Default none. */
  linkPrefixes?: readonly string[];
  /** How `postFiles` finds the ts of its message. Default `DEFAULT_SHARE_LOOKUP`. */
  shareLookup?: ShareLookup;
  /** Fetches a private file URL (tests replace it). Default: `fetch` with the bot token. */
  download?: (url: string) => Promise<Uint8Array>;
}

/** The largest file a feedback report downloads. */
export const MAX_FEEDBACK_FILE_BYTES = 50 * 1024 * 1024;

/** The files of a Slack message, mapped to `ThreadFile`s. */
function filesOf(message: unknown): ThreadFile[] {
  const raw = (message as { files?: unknown }).files;
  if (!Array.isArray(raw)) return [];
  const out: ThreadFile[] = [];
  for (const f of raw as Record<string, unknown>[]) {
    if (typeof f !== 'object' || f === null || typeof f.id !== 'string') continue;
    const url = typeof f.url_private_download === 'string' ? f.url_private_download : typeof f.url_private === 'string' ? f.url_private : undefined;
    out.push({
      id: f.id,
      name: typeof f.name === 'string' ? f.name : typeof f.title === 'string' ? f.title : f.id,
      ...(typeof f.title === 'string' ? { title: f.title } : {}),
      ...(typeof f.mimetype === 'string' ? { mimetype: f.mimetype } : {}),
      ...(typeof f.size === 'number' ? { size: f.size } : {}),
      ...(url === undefined ? {} : { url }),
    });
  }
  return out;
}

/** The local clock as a Slack ts (`<seconds>.<microseconds>`). */
export function clockTs(now: number = Date.now()): string {
  const millis = Math.floor(now);
  return `${Math.floor(millis / 1000)}.${String((millis % 1000) * 1000).padStart(6, '0')}`;
}

/** The ids of the files a `files.uploadV2` result reports. */
function uploadedFileIds(result: unknown): string[] {
  const ids: string[] = [];
  const completions = (result as { files?: unknown } | undefined)?.files;
  if (!Array.isArray(completions)) return ids;
  for (const completion of completions) {
    const files = (completion as { files?: unknown } | undefined)?.files;
    if (!Array.isArray(files)) continue;
    for (const file of files) {
      const id = (file as { id?: unknown } | undefined)?.id;
      if (typeof id === 'string') ids.push(id);
    }
  }
  return ids;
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
 * - `setStatus` shows the status on the thread's top-level message: `:ant:` always, plus exactly one status
 *   reaction (the new one is added before the previous is removed; already present or absent is not an error).
 * - `readThread` returns the messages of the thread, oldest first, as `{ ts, user, text }`;
 *   `user` is the author's user id, or the bot id for a bot message. The messages of the bot
 *   the client is authenticated as are among them, in thread order, marked `factory: true` (the thread root
 *   included: `conversations.replies` returns it first): its identity is resolved with
 *   `auth.test` on the first read and remembered; a failing `auth.test` fails the read.
 * - `post` sends the text, neutralised (the `<@id>` of `options.mentions` stay live mentions), as a reply in the thread, and resolves with the ts
 *   `chat.postMessage` returns (the local clock before the call, as a ts, if Slack returns none).
 * - `postFiles` uploads the files with `files.uploadV2` into the thread, the neutralised text as
 *   the initial comment, so text and files arrive as one message (needs the `files:write` scope).
 *   The upload result carries file ids, not the message: Slack shares the files asynchronously. The
 *   ts is the thread message (any author) whose `files` include an uploaded id, found by scanning
 *   `conversations.replies` up to `shareLookup.attempts` times, `shareLookup.intervalMs` apart; when
 *   no scan finds it, the local clock taken just before the upload, as a ts. Without files it is `post`.
 */
export function createSlackChannel(client: SlackWebApi, options: SlackChannelOptions = {}): Channel {
  const linkPrefixes = options.linkPrefixes ?? [];
  const shareLookup = options.shareLookup ?? DEFAULT_SHARE_LOOKUP;
  const download =
    options.download ??
    (async (url: string): Promise<Uint8Array> => {
      const token = (client as unknown as { token?: string }).token;
      const response = await fetch(url, token === undefined ? {} : { headers: { Authorization: `Bearer ${token}` } });
      if (!response.ok) throw new Error(`download failed: ${response.status}`);
      if ((response.headers.get('content-type') ?? '').toLowerCase().startsWith('text/html')) {
        throw new Error('download returned an HTML page: the Slack app probably lacks the files:read scope');
      }
      return new Uint8Array(await response.arrayBuffer());
    });

  /** The ts of the newest thread message carrying one of `ids`, or undefined. */
  const findShare = async (thread: ThreadRef, ids: ReadonlySet<string>): Promise<string | undefined> => {
    let found: string | undefined;
    let cursor: string | undefined;
    do {
      const page = await client.conversations.replies({
        channel: thread.channel,
        ts: thread.threadTs,
        limit: REPLIES_PAGE_SIZE,
        ...(cursor === undefined ? {} : { cursor }),
      });
      for (const message of page.messages ?? []) {
        if (message.ts === undefined) continue;
        if (!(message.files ?? []).some((file) => file.id !== undefined && ids.has(file.id))) continue;
        if (found === undefined || Number(message.ts) > Number(found)) found = message.ts;
      }
      const next = page.response_metadata?.next_cursor;
      cursor = next === undefined || next === '' ? undefined : next;
    } while (cursor !== undefined);
    return found;
  };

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

  const outgoing = (text: string, options: PostOptions): string =>
    restoreMentions(neutraliseSlackText(text, linkPrefixes), options.mentions);

  async function post(thread: ThreadRef, text: string, options: PostOptions = {}): Promise<{ ts: string }> {
    const before = clockTs();
    const body = outgoing(text, options);
    const buttons = options.buttons ?? [];
    const result = await client.chat.postMessage({
      channel: thread.channel,
      thread_ts: thread.threadTs,
      text: body,
      ...(buttons.length === 0
        ? {}
        : {
            blocks: [
              { type: 'section', text: { type: 'mrkdwn', text: body } },
              {
                type: 'actions',
                elements: buttons.map((b) => ({
                  type: 'button',
                  action_id: b.actionId,
                  text: { type: 'plain_text', text: b.label },
                  ...(b.value === undefined ? {} : { value: b.value }),
                  ...(b.style === undefined ? {} : { style: b.style }),
                })),
              },
            ],
          }),
      link_names: false,
      unfurl_links: false,
      unfurl_media: false,
    });
    return { ts: result.ts ?? before };
  }

  async function open(channel: string, text: string, options: PostOptions = {}): Promise<ThreadRef> {
    const before = clockTs();
    const result = await client.chat.postMessage({
      channel,
      text: outgoing(text, options),
      link_names: false,
      unfurl_links: false,
      unfurl_media: false,
    });
    return { channel, threadTs: result.ts ?? before };
  }

  const shown = new Map<string, StatusReaction>();
  const chains = new Map<string, Promise<void>>();

  const addReaction = async (thread: ThreadRef, name: string, ts: string = thread.threadTs): Promise<void> => {
    try {
      await client.reactions.add({ channel: thread.channel, timestamp: ts, name });
    } catch (err) {
      if (platformError(err) !== 'already_reacted') throw err;
    }
  };
  const removeReaction = async (thread: ThreadRef, name: string, ts: string = thread.threadTs): Promise<void> => {
    try {
      await client.reactions.remove({ channel: thread.channel, timestamp: ts, name });
    } catch (err) {
      if (platformError(err) !== 'no_reaction') throw err;
    }
  };
  const applyStatus = async (thread: ThreadRef, key: string, status: StatusReaction): Promise<void> => {
    const before = shown.get(key);
    if (before === status) return;
    if (before === undefined) await addReaction(thread, PRESENCE_REACTION);
    await addReaction(thread, STATUS_REACTIONS[status]);
    shown.set(key, status);
    const stale =
      before === undefined
        ? (Object.keys(STATUS_REACTIONS) as StatusReaction[]).filter((name) => name !== status)
        : [before];
    for (const name of stale) await removeReaction(thread, STATUS_REACTIONS[name]);
  };

  return {
    open,
    async userName(id: string): Promise<string> {
      try {
        const { user } = await client.users.info({ user: id });
        const display = user?.profile?.display_name?.trim();
        const real = user?.real_name?.trim() ?? user?.profile?.real_name?.trim();
        return display !== undefined && display !== '' ? display : real !== undefined && real !== '' ? real : id;
      } catch {
        return id;
      }
    },
    addReaction: (thread: ThreadRef, ts: string, name: string): Promise<void> => addReaction(thread, name, ts),
    removeReaction: (thread: ThreadRef, ts: string, name: string): Promise<void> => removeReaction(thread, name, ts),
    setStatus(thread: ThreadRef, status: StatusReaction): Promise<void> {
      const key = `${thread.channel}/${thread.threadTs}`;
      const previous = chains.get(key) ?? Promise.resolve();
      const run = previous.then(() => applyStatus(thread, key, status));
      chains.set(key, run.catch(() => undefined));
      return run;
    },

    async downloadFile(file: ThreadFile): Promise<Uint8Array> {
      if (file.url === undefined || file.url === '') throw new Error(`file ${file.id} has no download url`);
      if (file.size !== undefined && file.size > MAX_FEEDBACK_FILE_BYTES) throw new Error(`file ${file.id} is too large (${file.size} bytes)`);
      const bytes = await download(file.url);
      if (bytes.byteLength > MAX_FEEDBACK_FILE_BYTES) throw new Error(`file ${file.id} is too large (${bytes.byteLength} bytes)`);
      return bytes;
    },

    async readThread(thread: ThreadRef, readOptions: ReadThreadOptions = {}): Promise<ThreadMessage[]> {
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
          const isOwn =
            (own.userId !== undefined && message.user === own.userId) ||
            (own.botId !== undefined && message.bot_id === own.botId);
          messages.push({
            ts: message.ts,
            user: message.user ?? message.bot_id ?? 'unknown',
            text: message.text ?? '',
            ...(isOwn ? { factory: true } : {}),
            ...(readOptions.includeFiles === true ? { files: filesOf(message) } : {}),
          });
        }
        const next = page.response_metadata?.next_cursor;
        cursor = next === undefined || next === '' ? undefined : next;
      } while (cursor !== undefined);
      return messages;
    },

    post,

    async update(thread: ThreadRef, ts: string, text: string, options: PostOptions = {}): Promise<void> {
      const body = outgoing(text, options);
      await client.chat.update({
        channel: thread.channel,
        ts,
        text: body,
        blocks: [{ type: 'section', text: { type: 'mrkdwn', text: body } }],
      });
    },

    async postFiles(thread: ThreadRef, text: string, files: ChannelFile[], options: PostOptions = {}): Promise<{ ts: string }> {
      if (files.length === 0) return post(thread, text, options);
      const before = clockTs();
      const result = await client.files.uploadV2({
        channel_id: thread.channel,
        thread_ts: thread.threadTs,
        initial_comment: outgoing(text, options),
        file_uploads: files.map((file) => ({ file: file.path, filename: basename(file.path), title: file.title })),
      });
      const ids = new Set(uploadedFileIds(result));
      if (ids.size === 0) return { ts: before };
      for (let attempt = 1; attempt <= shareLookup.attempts; attempt += 1) {
        if (attempt > 1) await sleep(shareLookup.intervalMs);
        const ts = await findShare(thread, ids);
        if (ts !== undefined) return { ts };
      }
      return { ts: before };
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

// ---- directory (onboarding) ----

/** What the onboarding tool reads of the Slack workspace. */
export interface SlackDirectory {
  /** The workspace the bot token belongs to (`auth.test`); `{}` when it cannot be read. */
  workspace(): Promise<{ id?: string; name?: string }>;
  /** One channel by id (`conversations.info`). */
  channel(id: string): Promise<
    | { kind: 'found'; name: string; teamId?: string; isMember: boolean; archived: boolean }
    | { kind: 'missing' }
    | { kind: 'error'; error: string }
  >;
}

/** The `SlackDirectory` over a Web API client. */
export function createSlackDirectory(client: Pick<SlackWebApi, 'conversations' | 'auth'>): SlackDirectory {
  return {
    async workspace() {
      try {
        const res = await client.auth.test();
        return {
          ...(typeof res.team_id === 'string' ? { id: res.team_id } : {}),
          ...(typeof res.team === 'string' ? { name: res.team } : {}),
        };
      } catch {
        return {};
      }
    },
    async channel(id) {
      try {
        const res = await client.conversations.info({ channel: id });
        const c = res.channel as { name?: string; is_member?: boolean; is_archived?: boolean; context_team_id?: string; shared_team_ids?: string[] } | undefined;
        if (c === undefined) return { kind: 'missing' };
        const teamId = c.context_team_id;
        return { kind: 'found', name: c.name ?? id, ...(teamId !== undefined ? { teamId } : {}), isMember: c.is_member === true, archived: c.is_archived === true };
      } catch (err) {
        const data = (err as { data?: { error?: string } }).data;
        const code = data?.error ?? (err instanceof Error ? err.message : String(err));
        if (code === 'channel_not_found' || code.includes('channel_not_found')) return { kind: 'missing' };
        return { kind: 'error', error: code };
      }
    },
  };
}

/** The `SlackDirectory` over a Web API client built from the bot token alone. Makes no network call itself. */
export function createTokenSlackDirectory(botToken: string): SlackDirectory {
  return createSlackDirectory(new slackWebApi.WebClient(botToken));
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
  /** Set only when a trigger rule matched: the workflow to run instead of routing. */
  workflow?: RequestType | undefined;
  /** The registered control flags that led the message, in order; unset when there were none. */
  flags?: string[] | undefined;
  /** Set only for a `/feedback` request: the message after the flag (may be empty). */
  feedback?: string | undefined;
}

const FEEDBACK_FLAG = /^\s*(?:<@[A-Z0-9]+(?:\|[^>]*)?>\s*)+\/feedback(?=\s|$)\s*([\s\S]*)$/i;

/** The message after a leading `@mention /feedback`, trimmed, or `undefined` when the text is not a feedback request. */
export function feedbackFrom(text: string | undefined): string | undefined {
  if (text === undefined) return undefined;
  const match = FEEDBACK_FLAG.exec(text);
  return match === null ? undefined : (match[1] ?? '').trim();
}

/** The fields of an `app_mention` event the listener reads. */
export interface MentionEvent {
  channel: string;
  ts: string;
  thread_ts?: string | undefined;
  user?: string | undefined;
  text?: string | undefined;
}

/** The mention for an event, or `undefined` when the event's channel is not one of `channels`. */
export function mentionFrom(event: MentionEvent, channels: ReadonlySet<string>, registry: FlagRegistry = CONTROL_FLAGS): Mention | undefined {
  if (!channels.has(event.channel)) return undefined;
  const { flags } = parseControlFlags(event.text ?? '', registry);
  return {
    thread: { channel: event.channel, threadTs: event.thread_ts ?? event.ts },
    messageTs: event.ts,
    user: event.user ?? 'unknown',
    ...(flags.length > 0 ? { flags } : {}),
  };
}

/** The fields of a `message` event the listener reads. */
export interface MessageEvent {
  channel: string;
  ts: string;
  thread_ts?: string | undefined;
  user?: string | undefined;
  text?: string | undefined;
  subtype?: string | undefined;
  bot_id?: string | undefined;
}

/** A trigger rule ready to match: its channels, its compiled regex and its workflow. */
export interface CompiledTrigger {
  channels: ReadonlySet<string>;
  pattern: RegExp;
  workflow: RequestType;
}

/** Compiles rules: a rule without `channel` covers every channel of its project. */
export function compileTriggers(rules: readonly TriggerRule[], channels: Record<string, string>): CompiledTrigger[] {
  return rules.map((rule) => ({
    channels: new Set(
      rule.channel !== undefined
        ? [rule.channel]
        : Object.entries(channels)
            .filter(([, project]) => project === rule.project)
            .map(([id]) => id),
    ),
    pattern: new RegExp(rule.match),
    workflow: rule.workflow,
  }));
}

/**
 * The mention a top-level human message makes when a rule matches it, else `undefined`: edits,
 * deletes, bot posts, thread replies, empty text, and messages that mention the bot (the
 * `app_mention` path handles those) never match. With an unknown bot id any `<@` is skipped.
 */
export function triggerFrom(
  event: MessageEvent,
  rules: readonly CompiledTrigger[],
  selfUserId: string | undefined,
): Mention | undefined {
  if (event.subtype !== undefined || event.bot_id !== undefined || event.user === undefined) return undefined;
  if (event.thread_ts !== undefined && event.thread_ts !== event.ts) return undefined;
  const text = event.text ?? '';
  if (text === '') return undefined;
  if (selfUserId === undefined ? text.includes('<@') : text.includes(`<@${selfUserId}`)) return undefined;
  const rule = rules.find((r) => r.channels.has(event.channel) && r.pattern.test(text));
  if (rule === undefined) return undefined;
  return { thread: { channel: event.channel, threadTs: event.ts }, messageTs: event.ts, user: event.user, workflow: rule.workflow };
}

/** The fields of a `reaction_added` event the listener reads. */
export interface ReactionEvent {
  user?: string | undefined;
  reaction?: string | undefined;
  item?: { type?: string | undefined; channel?: string | undefined; ts?: string | undefined } | undefined;
}

/** A reaction on a message of a configured channel; undefined for anything else. */
export function reactionFrom(
  event: ReactionEvent,
  channels: ReadonlySet<string>,
): { channel: string; itemTs: string; user: string; reaction: string } | undefined {
  const { item } = event;
  if (item?.type !== 'message' || item.channel === undefined || item.ts === undefined) return undefined;
  if (!channels.has(item.channel) || event.user === undefined || event.reaction === undefined) return undefined;
  return { channel: item.channel, itemTs: item.ts, user: event.user, reaction: event.reaction };
}

/** One button click (`block_actions`) the listener accepted. */
export interface ButtonClick {
  thread: ThreadRef;
  /** The ts of the message the button is on. */
  messageTs: string;
  actionId: string;
  value: string;
  /** The user id of the clicker. */
  user: string;
  actionTs: string;
}

/** The action ids of the factory's buttons start with this. */
export const ACTION_NAMESPACE = 'factory.';

/** The click in a `block_actions` body, or undefined for a channel not in `channels` or an action outside the namespace. */
export function clickFrom(body: unknown, channels: ReadonlySet<string>): ButtonClick | undefined {
  const b = body as {
    channel?: { id?: string };
    container?: { message_ts?: string; thread_ts?: string };
    message?: { ts?: string; thread_ts?: string };
    user?: { id?: string };
    actions?: { action_id?: string; value?: string; action_ts?: string }[];
  } | null;
  const channel = b?.channel?.id ?? undefined;
  const action = b?.actions?.[0];
  const messageTs = b?.container?.message_ts ?? b?.message?.ts;
  if (channel === undefined || !channels.has(channel)) return undefined;
  if (action?.action_id === undefined || !action.action_id.startsWith(ACTION_NAMESPACE)) return undefined;
  if (messageTs === undefined) return undefined;
  return {
    thread: { channel, threadTs: b?.message?.thread_ts ?? b?.container?.thread_ts ?? messageTs },
    messageTs,
    actionId: action.action_id,
    value: action.value ?? '',
    user: b?.user?.id ?? 'unknown',
    actionTs: action.action_ts ?? messageTs,
  };
}

export interface MentionQueue {
  /**
   * Adds a job behind every job already queued. Never throws, never rejects. When the job's turn
   * comes while the queue is draining, `skip` runs instead of `job` (nothing runs without `skip`).
   */
  push(job: () => Promise<void>, skip?: () => Promise<void> | void): void;
  /** Jobs queued or running. */
  readonly pending: number;
  /** Resolves when every job queued so far has ended. */
  idle(): Promise<void>;
  /**
   * Stops starting jobs: the job in flight finishes; every job whose turn comes from now on,
   * queued or pushed later, gets its `skip` instead. Irreversible.
   */
  drain(): void;
  readonly draining: boolean;
}

/**
 * An in-memory queue that runs one job at a time, in arrival order. A job that throws or rejects
 * is passed to `onError` and the queue carries on with the next one.
 */
export function createMentionQueue(onError: (err: unknown) => void): MentionQueue {
  let tail: Promise<void> = Promise.resolve();
  let pending = 0;
  let draining = false;
  return {
    push(job, skip) {
      pending += 1;
      tail = tail
        .then(async () => {
          if (!draining) await job();
          else if (skip !== undefined) await skip();
        })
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
    drain() {
      draining = true;
    },
    get draining() {
      return draining;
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
  /**
   * Called from the queue instead of `onMention` once the listener is draining, for a mention
   * that was queued and not started or that arrived during the drain. A rejection is logged.
   */
  onDeferred?: (mention: Mention) => Promise<void>;
  /** Called from the queue for a button click, in order with the mentions. A rejection is logged. While draining the click is dropped (the buttons stay). */
  onClick?: (click: ButtonClick) => Promise<void>;
}

/** Mention ids remembered to drop an event Slack delivers twice. */
const DEDUPE_LIMIT = 1000;

function describe(err: unknown): string {
  return err instanceof Error ? (err.stack ?? err.message) : String(err);
}

/** The mention-intake core of the listener: dedupe, acknowledge, queue, replay and drain. No Slack. */
export interface MentionIntake {
  /** One `app_mention` event: ignored outside the channels or when already seen; else acknowledged and queued. */
  receive(event: MentionEvent): Promise<void>;
  /** One `message` event: queued like a mention when a trigger rule matches it; else ignored. */
  message(event: MessageEvent): Promise<void>;
  /** A reaction a user added; passed to the sessions. */
  reaction(event: { channel: string; itemTs: string; user: string; reaction: string }): void;
  /** One `block_actions` body: ignored outside the channels, outside the namespace or when already seen; else queued. */
  click(body: unknown): Promise<void>;
  /** Queues mentions (already acknowledged earlier) in order, without `onReceived`. */
  replay(mentions: readonly Mention[]): void;
  /**
   * One message read back from history after downtime (WATCH_SPEC.md §3a): a mention of the bot
   * goes the `receive` way, any other top-level message the trigger way. A message already taken
   * in, from a bot, an edit or the bot's own is ignored. True when the message was taken in.
   */
  catchUp(event: MessageEvent): Promise<boolean>;
  /** Drains the queue: the job in flight finishes, the rest go to `onDeferred`; resolves when the queue is idle. */
  drain(): Promise<void>;
}

export interface MentionIntakeOptions {
  channels: Iterable<string>;
  queue: MentionQueue;
  handlers: MentionHandlers;
  log: (line: string) => void;
  /** Trigger rules for `message`; default none. */
  triggers?: readonly CompiledTrigger[];
  /** The bot's user id, once known. */
  selfUserId?: () => string | undefined;
  /** Interactive sessions: a thread they own takes every human message, outside the queue. */
  sessions?: Pick<SessionManager, 'owns' | 'relay' | 'reaction'>;
  /** Keys taken in by earlier processes (the journal), oldest first: dropped as already seen. */
  seen?: Iterable<string>;
  /** Called with each key the intake takes in for the first time (to journal it). */
  onRemember?: (key: string) => void;
}

/** Builds the intake over a queue and the handlers. Effects: only the handlers and `log`. */
export function createMentionIntake(options: MentionIntakeOptions): MentionIntake {
  const { queue, handlers, log } = options;
  const channels = new Set(options.channels);
  const delivered = new Set<string>();
  for (const key of options.seen ?? []) {
    delivered.add(key);
    if (delivered.size > DEDUPE_LIMIT) delivered.delete(delivered.values().next().value!);
  }

  const remember = (key: string): boolean => {
    if (delivered.has(key)) return false;
    delivered.add(key);
    options.onRemember?.(key);
    if (delivered.size > DEDUPE_LIMIT) {
      const oldest = delivered.values().next().value;
      if (oldest !== undefined) delivered.delete(oldest);
    }
    return true;
  };

  const enqueue = (mention: Mention): void => {
    queue.push(
      () => handlers.onMention(mention),
      handlers.onDeferred === undefined ? undefined : () => handlers.onDeferred!(mention),
    );
  };

  const accept = async (mention: Mention): Promise<void> => {
    const key = `${mention.thread.channel}/${mention.messageTs}`;
    if (!remember(key)) return;
    if (handlers.onReceived !== undefined) {
      try {
        await handlers.onReceived(mention);
      } catch (err) {
        log(`slack: could not acknowledge ${key} — ${describe(err)}`);
      }
    }
    enqueue(mention);
  };
  const triggers = options.triggers ?? [];

  const intake: MentionIntake = {
    async receive(event) {
      const mention = mentionFrom(event, channels);
      if (mention === undefined) return;
      const feedback = feedbackFrom(event.text);
      if (feedback !== undefined) {
        await accept({ ...mention, feedback });
        return;
      }
      if (options.sessions?.owns(mention.thread) === true) {
        options.sessions.relay({ thread: mention.thread, ts: mention.messageTs, user: mention.user, text: event.text ?? '' });
        return;
      }
      await accept(mention);
    },

    async message(event) {
      if (!channels.has(event.channel)) return;
      const sessions = options.sessions;
      if (sessions !== undefined && event.thread_ts !== undefined && event.subtype === undefined && event.bot_id === undefined && event.user !== undefined) {
        const thread = { channel: event.channel, threadTs: event.thread_ts };
        if (sessions.owns(thread) && feedbackFrom(event.text) === undefined) {
          sessions.relay({ thread, ts: event.ts, user: event.user, text: event.text ?? '' });
          return;
        }
      }
      if (triggers.length === 0) return;
      const mention = triggerFrom(event, triggers, options.selfUserId?.());
      if (mention === undefined) return;
      await accept(mention);
    },

    reaction(event) {
      options.sessions?.reaction(event);
    },

    async click(body) {
      const click = clickFrom(body, channels);
      if (click === undefined || handlers.onClick === undefined) return;
      const key = `click/${click.thread.channel}/${click.actionTs}`;
      if (!remember(key)) return;
      queue.push(
        () => handlers.onClick!(click),
        () => log(`slack: click ${click.actionId} on ${click.messageTs} dropped while draining; the buttons stay`),
      );
    },

    replay(mentions) {
      for (const mention of mentions) {
        remember(`${mention.thread.channel}/${mention.messageTs}`);
        enqueue(mention);
      }
    },

    async catchUp(event) {
      if (!channels.has(event.channel) || delivered.has(`${event.channel}/${event.ts}`)) return false;
      if (event.bot_id !== undefined || event.user === undefined) return false;
      if (event.subtype !== undefined && event.subtype !== 'thread_broadcast') return false;
      const self = options.selfUserId?.();
      if (self === undefined || event.user === self) return false;
      if ((event.text ?? '').includes(`<@${self}`)) {
        await intake.receive(event);
        return true;
      }
      const mention = triggers.length === 0 ? undefined : triggerFrom({ ...event, subtype: undefined }, triggers, self);
      if (mention === undefined) return false;
      await accept(mention);
      return true;
    },

    async drain() {
      queue.drain();
      await queue.idle();
    },
  };
  return intake;
}

// ---- deferred mentions (WATCH_SPEC.md §3) ----

/** The deferred-mentions file of a factory home. */
export function deferredMentionsPath(home: string): string {
  return join(home, 'deferred-mentions.jsonl');
}

/** Appends one mention as a JSON line, creating the file and its directory when missing. */
export async function appendDeferredMention(file: string, mention: Mention): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const line = JSON.stringify({
    thread: mention.thread, messageTs: mention.messageTs, user: mention.user,
    ...(mention.workflow !== undefined ? { workflow: mention.workflow } : {}),
    ...(mention.flags !== undefined ? { flags: mention.flags } : {}),
    ...(mention.feedback !== undefined ? { feedback: mention.feedback } : {}),
  });
  await appendFile(file, `${line}\n`, 'utf8');
}

function isRequestType(value: unknown): value is RequestType {
  return typeof value === 'string' && (REQUEST_TYPES as readonly string[]).includes(value);
}

function isMention(value: unknown): value is Mention {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as { thread?: unknown; messageTs?: unknown; user?: unknown };
  if (typeof v.messageTs !== 'string' || typeof v.user !== 'string') return false;
  if (typeof v.thread !== 'object' || v.thread === null) return false;
  const t = v.thread as { channel?: unknown; threadTs?: unknown };
  return typeof t.channel === 'string' && typeof t.threadTs === 'string';
}

/** Parses deferred-mentions text: one mention per non-blank line, in order; a bad line is logged and skipped. Pure but for `log`. */
export function parseDeferredMentions(text: string, log: (line: string) => void): Mention[] {
  const mentions: Mention[] = [];
  text.split(/\r?\n/).forEach((line, index) => {
    if (line.trim() === '') return;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      value = undefined;
    }
    if (!isMention(value)) {
      log(`slack: deferred mention line ${index + 1} skipped — not a mention: ${line.slice(0, 200)}`);
      return;
    }
    const rawFlags = (value as { flags?: unknown }).flags;
    mentions.push({
      thread: { channel: value.thread.channel, threadTs: value.thread.threadTs },
      messageTs: value.messageTs,
      user: value.user,
      ...(isRequestType((value as { workflow?: unknown }).workflow) ? { workflow: (value as { workflow: RequestType }).workflow } : {}),
      ...(Array.isArray(rawFlags) && rawFlags.every((f) => typeof f === 'string') ? { flags: rawFlags as string[] } : {}),
      ...(typeof (value as { feedback?: unknown }).feedback === 'string' ? { feedback: (value as { feedback: string }).feedback } : {}),
    });
  });
  return mentions;
}

/** Reads and removes the deferred-mentions file; a missing file is no mentions. */
export async function takeDeferredMentions(file: string, log: (line: string) => void): Promise<Mention[]> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  const mentions = parseDeferredMentions(text, log);
  await rm(file, { force: true });
  return mentions;
}

// ---- parent IPC (WATCH_SPEC.md §2) ----

/** A message the listener sends to the watch. */
export type ListenerMessage = { type: 'ready' } | { type: 'drained' } | { type: 'shutdown' } | { type: 'update' };
/** A message the watch sends to the listener. */
export type WatchMessage = { type: 'drain'; restart?: boolean };

export function isDrainMessage(message: unknown): message is WatchMessage {
  return typeof message === 'object' && message !== null && (message as { type?: unknown }).type === 'drain';
}

/** True for the drain of a self-update restart: the listener posts no offline message (FAC-37). */
export function isRestartDrain(message: unknown): boolean {
  return isDrainMessage(message) && message.restart === true;
}

export interface SlackListenerOptions {
  tokens: SlackTokens;
  /** The channel ids the bot acts in (the keys of `slack.channels`); a mention elsewhere is ignored. */
  channels: Iterable<string>;
  /** URL prefixes that stay clickable in posted text. */
  linkPrefixes?: readonly string[];
  /** Trigger rules: top-level messages matching one start its workflow without a mention. */
  triggers?: readonly CompiledTrigger[];
  /** Interactive sessions: relayed thread messages, stop-sign reactions. */
  sessions?: Pick<SessionManager, 'owns' | 'relay' | 'reaction'>;
  /** Receives one line per logged event. Default `console.error`. */
  log?: (line: string) => void;
  /** The intake journal (WATCH_SPEC.md §3a): seen messages and the last connection, for `catchUp`. */
  journal?: SlackJournal;
}

export interface SlackListener {
  /** The `Channel` over this app's Web API client. */
  channel: Channel;
  queue: MentionQueue;
  /**
   * Registers the `app_mention` listener, verifies the bot token, queues `replay` (mentions
   * acknowledged by an earlier process) ahead of any new arrival, and opens the Socket Mode
   * connection.
   */
  start(handlers: MentionHandlers, replay?: readonly Mention[]): Promise<void>;
  /**
   * Reads back the messages posted while no listener was connected, since the journal's last
   * connection, and takes them in like live events; then keeps the journal's connection time
   * current. Call it once, after `start` and after interactive sessions are restored.
   */
  catchUp(): Promise<void>;
  /** Starts acting in one more channel (an onboarded project's), without a restart. */
  listen(channelId: string): void;
  /** Closes the connection. A run in flight carries on; queued mentions still run. */
  stop(): Promise<void>;
  /**
   * Stops starting runs: the mention run in flight finishes; queued mentions and mentions
   * arriving meanwhile go to `onDeferred`. The connection stays open, so mentions posted while
   * task runs finish are still recorded; `disconnect` closes it.
   */
  drain(): Promise<void>;
  /** Closes the connection after `drain`, once every run has ended. */
  disconnect(): Promise<void>;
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
  let intake: MentionIntake | undefined;
  let selfUserId: string | undefined;
  const triggers = options.triggers ?? [];
  const journal = options.journal;
  let heartbeat: NodeJS.Timeout | undefined;
  const closeJournal = async (): Promise<void> => {
    if (heartbeat !== undefined) {
      clearInterval(heartbeat);
      heartbeat = undefined;
      // Connected until now: the next start reads back from here.
      journal?.touch();
    }
    await journal?.flush();
  };

  app.error(async (error) => {
    log(`slack: listener error — ${describe(error)}`);
  });

  return {
    channel,
    queue,

    async start(handlers: MentionHandlers, replay: readonly Mention[] = []): Promise<void> {
      if (intake !== undefined) throw new Error('the Slack listener is already started');
      const started = createMentionIntake({
        channels,
        queue,
        handlers,
        log,
        triggers,
        selfUserId: () => selfUserId,
        ...(options.sessions !== undefined ? { sessions: options.sessions } : {}),
        ...(journal !== undefined ? { seen: journal.seen, onRemember: (key: string) => journal.remember(key) } : {}),
      });
      intake = started;
      app.event('app_mention', async ({ event }) => {
        await started.receive(event);
      });
      app.event('message', async ({ event }) => {
        await started.message(event as MessageEvent);
      });
      app.event('reaction_added', async ({ event }) => {
        const reaction = reactionFrom(event, channels);
        if (reaction !== undefined) started.reaction(reaction);
      });
      app.action({ type: 'block_actions', action_id: /^factory\./ }, async ({ ack, body }) => {
        await ack();
        await started.click(body);
      });
      await app.init();
      try {
        selfUserId = (await app.client.auth.test()).user_id;
      } catch (err) {
        log(`slack: could not look up the bot user id; no catch-up, and messages with a mention are skipped by trigger rules — ${describe(err)}`);
      }
      // Initialised: the Web API client works. No event arrives before `app.start`.
      started.replay(replay);
      await app.start();
    },

    async catchUp(): Promise<void> {
      if (intake === undefined) throw new Error('the Slack listener is not started');
      if (journal === undefined || heartbeat !== undefined) return;
      if (selfUserId === undefined) {
        log('slack: no catch-up — the bot user id is unknown');
      } else {
        try {
          await catchUpMissed({
            client: app.client as unknown as HistoryApi,
            intake,
            channels,
            lastConnectedAt: journal.lastConnectedAt,
            now: Date.now(),
            log,
          });
        } catch (err) {
          log(`slack: catch-up failed — ${describe(err)}`);
        }
      }
      // Only from here on: a crash during the catch-up leaves the old connection time, so the next start reads back again.
      journal.touch();
      heartbeat = setInterval(() => journal.touch(), JOURNAL_HEARTBEAT_MS);
      heartbeat.unref();
    },

    listen(channelId: string): void {
      channels.add(channelId);
    },

    async stop(): Promise<void> {
      await closeJournal();
      await app.stop();
    },

    async drain(): Promise<void> {
      if (intake === undefined) queue.drain();
      else await intake.drain();
      await queue.idle();
    },

    async disconnect(): Promise<void> {
      await closeJournal();
      await app.stop();
      // A mention that arrived while the connection was closing: deferred like the others.
      await queue.idle();
    },
  };
}
