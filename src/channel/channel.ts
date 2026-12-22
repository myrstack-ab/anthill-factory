import type { StatusReaction } from './status.js';

/** The Slack thread (or its console stand-in) a run belongs to. */
export interface ThreadRef {
  channel: string;
  threadTs: string;
}

/** A file attached to a thread message. */
export interface ThreadFile {
  id: string;
  name: string;
  title?: string;
  mimetype?: string;
  size?: number;
  /** `url_private_download ?? url_private`. */
  url?: string;
}

export interface ThreadMessage {
  ts: string;
  user: string;
  text: string;
  /** True for a message the factory itself posted (the bot's user id or bot id); absent for everyone else. */
  factory?: boolean;
  /** The files attached to the message; set only when the read asked for `includeFiles`. */
  files?: ThreadFile[];
}

/** The messages written by people: the factory's own posts (`factory: true`) left out. */
export function fromPeople<T extends ThreadMessage>(messages: readonly T[]): T[] {
  return messages.filter((m) => m.factory !== true);
}

/**
 * The thread as an agent's context: in order, each ts once (the first wins), the ts in `omit` left out
 * (messages the prompt shows in another block), mapped to `{ ts, user, text, factory? }` (no files).
 */
export function threadContext(messages: readonly ThreadMessage[], omit: Iterable<string> = []): ThreadMessage[] {
  const seen = new Set<string>(omit);
  const out: ThreadMessage[] = [];
  for (const m of messages) {
    if (seen.has(m.ts)) continue;
    seen.add(m.ts);
    out.push({ ts: m.ts, user: m.user, text: m.text, ...(m.factory === true ? { factory: true } : {}) });
  }
  return out;
}

/** Options of `readThread`. */
export interface ReadThreadOptions {
  /** Fill `files` of each message. Default: left out. */
  includeFiles?: boolean;
}

/** A file to attach to a thread message: a path on disk and the title shown with it. */
export interface ChannelFile {
  path: string;
  title: string;
}

/** A button attached to a posted message. */
export interface Button {
  actionId: string;
  label: string;
  value?: string;
  style?: 'primary' | 'danger';
}

/** Options of a posted message. */
export interface PostOptions {
  /**
   * User ids the message pings: each `<@id>` of these ids in the text stays a live mention. Every
   * other `<…>` in the text is neutralised (Slack).
   */
  mentions?: readonly string[];
  /** Buttons shown under the text (Slack). Other channels ignore them. */
  buttons?: readonly Button[];
}

export interface Channel {
  readThread(thread: ThreadRef, options?: ReadThreadOptions): Promise<ThreadMessage[]>;
  /** Posts the text as a reply in the thread; resolves with the ts of the posted message. */
  post(thread: ThreadRef, text: string, options?: PostOptions): Promise<{ ts: string }>;
  /** Posts the text with the files attached as one reply in the thread; resolves with the ts of that message. */
  postFiles(thread: ThreadRef, text: string, files: ChannelFile[], options?: PostOptions): Promise<{ ts: string }>;
  /** Posts a top-level message that starts a new thread; resolves with that thread. Optional: only the Slack channel has it. */
  open?(channel: string, text: string, options?: PostOptions): Promise<ThreadRef>;
  /** Replaces the text of a message the bot posted and drops its buttons. Optional: callers skip it when absent. */
  update?(thread: ThreadRef, ts: string, text: string, options?: PostOptions): Promise<void>;
  /**
   * Shows the status on the thread's top-level message (`thread.threadTs`), beside the presence
   * reaction. Optional: callers skip it when absent.
   */
  setStatus?(thread: ThreadRef, status: StatusReaction): Promise<void>;
  /** Adds the reaction to the message `ts` of the thread (not `thread.threadTs`). Optional: callers skip it when absent. */
  addReaction?(thread: ThreadRef, ts: string, name: string): Promise<void>;
  /** Removes the bot's reaction from the message `ts` of the thread. Optional: callers skip it when absent. */
  removeReaction?(thread: ThreadRef, ts: string, name: string): Promise<void>;
  /** Downloads the bytes of a thread file. Optional: only the Slack channel has it. */
  downloadFile?(file: ThreadFile): Promise<Uint8Array>;
  /** The display name of a user id (Slack); optional, callers fall back to the id. */
  userName?(id: string): Promise<string>;
}
