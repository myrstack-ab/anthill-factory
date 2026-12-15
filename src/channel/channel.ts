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

export interface Channel {
  /** Acknowledges the mentioning message (a reaction in Slack). */
  ack(thread: ThreadRef, messageTs: string): Promise<void>;
  readThread(thread: ThreadRef): Promise<ThreadMessage[]>;
  post(thread: ThreadRef, text: string): Promise<void>;
}
