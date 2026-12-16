/** The Slack thread (or its console stand-in) a run belongs to. */
export interface ThreadRef {
  channel: string;
  threadTs: string;
}

export interface ThreadMessage {
  ts: string;
  user: string;
  text: string;
}

/** A file to attach to a thread message: a path on disk and the title shown with it. */
export interface ChannelFile {
  path: string;
  title: string;
}

export interface Channel {
  /** Acknowledges the mentioning message (a reaction in Slack). */
  ack(thread: ThreadRef, messageTs: string): Promise<void>;
  readThread(thread: ThreadRef): Promise<ThreadMessage[]>;
  /** Posts the text as a reply in the thread; resolves with the ts of the posted message. */
  post(thread: ThreadRef, text: string): Promise<{ ts: string }>;
  /** Posts the text with the files attached as one reply in the thread; resolves with the ts of that message. */
  postFiles(thread: ThreadRef, text: string, files: ChannelFile[]): Promise<{ ts: string }>;
}
