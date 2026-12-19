import { z } from 'zod';
import type { ThreadMessage } from '../channel/channel.js';
import { callAgent, dataBlock, projectVars } from '../agents/prompt.js';
import { isFactoryProject, requestTypesFor } from '../factory-project.js';
import { DEFAULT_REQUEST_TYPE } from '../types.js';
import type { RequestType, RunContext, Step, StepResult } from '../types.js';
import { existingTasksOf } from './extract.js';
import type { ThreadArtifact } from './read-thread.js';
import { lastRunOf } from '../runs/diagnosis.js';
import { clearQuestion, readQuestion } from '../work/order.js';
import type { ControllerQuestion } from '../work/order.js';
import { parseTaskSource } from './file.js';

/** The router's output schema in a project: `type` is one of `requestTypesFor(isFactory)`. */
export function routerSchemaFor(isFactory: boolean) {
  return z.object({ type: z.enum(requestTypesFor(isFactory) as [RequestType, ...RequestType[]]), reason: z.string() });
}

/** The router rules of the request types that exist only in the factory's own project (FACTORY_DEBUG_SPEC.md §3). */
export const FACTORY_TYPES_TEXT = `- \`debug\` (this project only): the request asks to debug or diagnose what went wrong in an interaction with the factory in a Slack thread (a link to a thread, or "this thread"): a failed run, a wrong answer, a stuck task, unexpected behaviour. A question about the factory's code that does not concern a specific interaction is \`question\`; a request to change how the factory behaves is \`change\`; a request to re-run or operate a filed task is \`controller\`.`;

/** The router rule of the request type that exists only outside the factory's own project. */
export const PRODUCT_TYPES_TEXT = `- \`product-debug\`: the request asks to debug, diagnose or find the cause of a problem in the product (a bug, an error, unexpected behaviour, a failing flow). A question about how something works is \`question\`; a request to change or fix something is \`change\`; a request to operate a filed task is \`controller\`.`;

/** The `{{projectTypes}}` prompt value: the rule of the project's own debug type (a line), by project kind. */
export function projectTypesText(isFactory: boolean): string {
  return `${isFactory ? FACTORY_TYPES_TEXT : PRODUCT_TYPES_TEXT}\n`;
}

/** The `router` artifact: the chosen type, why, whether it is the fallback, and the cost. */
export interface RouterArtifact {
  type: RequestType;
  reason: string;
  fallback: boolean;
  costUsd: number;
}

/** The thread message with ts `mentionTs`, else the last message; undefined for an empty thread. */
export function triggerMessage(thread: readonly ThreadMessage[], mentionTs: string | undefined): ThreadMessage | undefined {
  return thread.find((m) => m.ts === mentionTs) ?? thread[thread.length - 1];
}

/** The task keys `<PREFIX>-<n>` in the text (case-insensitive, on word boundaries), upper-cased, unique, in order. */
export function taskKeysIn(text: string, prefix: string): string[] {
  const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`(?<![A-Za-z0-9])${escaped}-(\\d+)(?![A-Za-z0-9])`, 'gi');
  const keys: string[] = [];
  for (const match of text.matchAll(pattern)) {
    const key = `${prefix.toUpperCase()}-${Number(match[1])}`;
    if (!keys.includes(key)) keys.push(key);
  }
  return keys;
}

/**
 * The tasks a `controller` request may act on: those the triggering message names, the thread's
 * other messages name, the open question is about, and those filed from the thread.
 */
export async function controllableKeys(
  ctx: RunContext,
  messages: readonly ThreadMessage[],
  trigger: ThreadMessage,
  asked: ControllerQuestion | undefined,
): Promise<string[]> {
  const prefix = ctx.factory.taskPrefix;
  return [
    ...new Set([
      ...taskKeysIn(trigger.text, prefix),
      ...messages.flatMap((m) => taskKeysIn(m.text, prefix)),
      ...(asked?.keys ?? []),
      ...(await ctx.tasks.listByThread(ctx.thread)).map((task) => task.id),
    ]),
  ];
}

/** What the factory knows of a task a message names, for the router. */
interface NamedTask {
  id: string;
  found: boolean;
  title?: string;
  status?: string;
  auto?: boolean;
  /** Whether it was filed from the thread at hand. */
  fromThisThread?: boolean;
  lastRun?: string;
}

async function namedTasksOf(ctx: RunContext, keys: readonly string[]): Promise<NamedTask[]> {
  const all = (await ctx.tasks.list()).filter((task) => task.project === ctx.project.name);
  return Promise.all(
    keys.map(async (id) => {
      const task = all.find((t) => t.id === id);
      if (task === undefined) return { id, found: false };
      const from = parseTaskSource(task.source)?.thread;
      const last = await lastRunOf(ctx.factory.home, id);
      return {
        id,
        found: true,
        title: task.title,
        status: task.status,
        ...(task.auto !== undefined ? { auto: task.auto } : {}),
        fromThisThread: from?.channel === ctx.thread.channel && from.threadTs === ctx.thread.threadTs,
        ...(last !== undefined ? { lastRun: `${last.ended} at ${last.step}: ${last.reason}` } : {}),
      };
    }),
  );
}

/**
 * The `router` step (FACTORY_SPEC §4.2): a haiku agent without tools classifies the request as
 * `change`, `question` or `controller`, and in the factory's own project also `debug`
 * (FACTORY_DEBUG_SPEC.md §3), in any other project `product-debug` instead; a type the project does not have counts as an unusable answer. It is told which of the named keys are filed tasks. A failed
 * or unusable answer falls back to `controller` when the message names a filed task of another thread
 * (a change request would file it again) or the controller waits for an answer in the thread, else to `change`. A `controller` answer stands
 * without a candidate task: a keyless request (a status report) runs the controller, which can read but change nothing.
 */
export const routerStep: Step = {
  name: 'router',
  async run(ctx: RunContext): Promise<StepResult> {
    const thread = await ctx.run.read<ThreadArtifact>('thread');
    let artifact: RouterArtifact;
    if (ctx.workflow !== undefined) {
      // A trigger rule named the workflow: no agent call.
      artifact = { type: ctx.workflow, reason: 'trigger rule', fallback: false, costUsd: 0 };
    } else if (thread.messages.length === 0) {
      artifact = { type: DEFAULT_REQUEST_TYPE, reason: 'empty thread', fallback: false, costUsd: 0 };
    } else {
      const existing = await existingTasksOf(ctx.factory.home, ctx.tasks, ctx.thread);
      const mention =
        ctx.mentionTs !== undefined
          ? `The request was made by the message with ts ${ctx.mentionTs}, the one that mentioned the bot.`
          : 'No single message is marked: classify the thread as a whole.';
      const message = triggerMessage(thread.messages, ctx.mentionTs);
      const named = await namedTasksOf(ctx, message === undefined ? [] : taskKeysIn(message.text, ctx.factory.taskPrefix));
      const asked = await readQuestion(ctx.factory.home, ctx.thread);
      const isFactory = isFactoryProject(ctx.project);
      const schema = routerSchemaFor(isFactory);
      const fallbackType: RequestType = asked !== undefined || named.some((t) => t.found && t.fromThisThread === false) ? 'controller' : DEFAULT_REQUEST_TYPE;
      const called = await callAgent(ctx, {
        step: 'router',
        access: 'none',
        schema,
        vars: {
          ...projectVars(ctx.project),
          thread: dataBlock('thread', JSON.stringify(thread.messages, null, 2)),
          tasks: dataBlock('tasks', JSON.stringify(existing, null, 2)),
          mention,
          named: named.length > 0 ? dataBlock('named', JSON.stringify(named, null, 2)) : 'None.',
          question: asked === undefined ? 'None.' : dataBlock('question', asked.question),
          projectTypes: projectTypesText(isFactory),
        },
      });
      if (!called.ok) {
        const r = called.result;
        const cause = r.kind === 'abort' ? r.reason : 'router failed';
        artifact = { type: fallbackType, reason: cause, fallback: true, costUsd: 0 };
      } else {
        const parsed = schema.safeParse(called.output);
        artifact = parsed.success
          ? { type: parsed.data.type, reason: parsed.data.reason, fallback: false, costUsd: called.costUsd }
          : { type: fallbackType, reason: 'invalid router output', fallback: true, costUsd: called.costUsd };
      }
    }
    // A thread that moved on to something else no longer answers the controller's question.
    if (artifact.type !== 'controller') await clearQuestion(ctx.factory.home, ctx.thread);
    ctx.requestType = artifact.type;
    await ctx.run.write('router', artifact);
    return { kind: 'continue' };
  },
};
