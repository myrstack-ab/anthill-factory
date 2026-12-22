/** Posts the watch's notification lines to a Slack channel (WATCH_SPEC.md §6). */
import { neutraliseSlackText } from '../channel/slack.js';

export const POST_MESSAGE_URL = 'https://slack.com/api/chat.postMessage';

/** The part of `fetch` the notifier uses. */
export type FetchFn = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

export interface Notifier {
  /** Posts one line. Never rejects: a failed post is logged and ignored. */
  notify(text: string): Promise<void>;
}

export interface NotifierOptions {
  /** `watch.notify`: the Slack channel id; absent → nothing is posted. */
  channel?: string | undefined;
  /** `SLACK_BOT_TOKEN`; absent or blank → nothing is posted. */
  token?: string | undefined;
  /** URL prefixes kept clickable in posted text (see `neutraliseSlackText`). */
  linkPrefixes?: readonly string[];
  fetch?: FetchFn;
  log: (line: string) => void;
}

/**
 * The notifier: `chat.postMessage` over plain `fetch` when both a channel and a bot token are
 * given, a no-op otherwise. A non-2xx response, `ok: false` or a thrown fetch is logged.
 */
export function createNotifier(options: NotifierOptions): Notifier {
  const channel = options.channel?.trim();
  const token = options.token?.trim();
  if (channel === undefined || channel === '' || token === undefined || token === '') {
    return { notify: async () => {} };
  }
  const fetchFn: FetchFn = options.fetch ?? ((url, init) => fetch(url, init));
  return {
    async notify(text: string): Promise<void> {
      try {
        const response = await fetchFn(POST_MESSAGE_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json; charset=utf-8', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ channel, text: neutraliseSlackText(text, options.linkPrefixes ?? []), link_names: false, unfurl_links: false, unfurl_media: false }),
        });
        if (!response.ok) {
          options.log(`notify failed — HTTP ${response.status}`);
          return;
        }
        const body = (await response.json()) as { ok?: unknown; error?: unknown };
        if (body.ok !== true) options.log(`notify failed — ${String(body.error ?? 'unknown error')}`);
      } catch (err) {
        options.log(`notify failed — ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  };
}
