import { threadContext } from '../channel/channel.js';
import type { ThreadMessage } from '../channel/channel.js';
import type { RunContext, Step, StepResult } from '../types.js';

/** The `thread` artifact. */
export interface ThreadArtifact {
  channel: string;
  threadTs: string;
  messages: ThreadMessage[];
}

/** The `read-thread` step: fetches the thread's messages from the channel and writes `thread`. */
export const readThreadStep: Step = {
  name: 'read-thread',
  async run(ctx: RunContext): Promise<StepResult> {
    const messages = await ctx.channel.readThread(ctx.thread);
    const artifact: ThreadArtifact = {
      channel: ctx.thread.channel,
      threadTs: ctx.thread.threadTs,
      messages: threadContext(messages),
    };
    await ctx.run.write('thread', artifact);
    return { kind: 'continue' };
  },
};
