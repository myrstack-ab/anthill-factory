import type { FactoryConfig } from '../config.js';
import { stepModel } from '../config.js';
import { OVERRIDE_MODELS } from '../work/order.js';
import type { SessionLauncher } from '../session/manager.js';
import type { RunContext, Step, StepResult } from '../types.js';
import type { ThreadArtifact } from './read-thread.js';
import { NO_SESSIONS } from './controller.js';
import { triggerMessage } from './mention.js';

/** The model named in the launch message (whole word, any case), else the `session` default (sonnet). */
export function sessionModel(text: string, factory: FactoryConfig): string {
  let best: { model: string; at: number } | undefined;
  for (const model of OVERRIDE_MODELS) {
    const match = new RegExp(`(?<![A-Za-z0-9])${model}(?![A-Za-z0-9])`, 'i').exec(text);
    if (match !== null && (best === undefined || match.index < best.at)) best = { model, at: match.index };
  }
  return best?.model ?? stepModel(factory, 'session');
}

/** The `session` artifact. */
export interface SessionArtifact {
  model: string;
  launched: boolean;
}

/**
 * The `session` step (FACTORY_SPEC §4.7): launches an interactive session bound to the thread. From
 * then on the Slack listener relays every message of the thread to it, outside this pipeline.
 */
export function createInteractiveStep(options: { sessions?: SessionLauncher }): Step {
  return {
    name: 'session',
    async run(ctx: RunContext): Promise<StepResult> {
      if (options.sessions === undefined) return { kind: 'stop', reason: NO_SESSIONS };
      const thread = await ctx.run.read<ThreadArtifact>('thread');
      const message = triggerMessage(thread.messages, ctx.mentionTs);
      if (message === undefined) return { kind: 'stop', reason: 'nothing to act on' };
      const model = sessionModel(message.text, ctx.factory);
      const launched = await options.sessions.launch({ thread: ctx.thread, model, requestedBy: message.user, firstMessage: message });
      await ctx.run.write('session', { model, launched } satisfies SessionArtifact);
      return { kind: 'continue' };
    },
  };
}
