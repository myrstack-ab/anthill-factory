import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { callAgent, dataBlock, projectVars } from '../agents/prompt.js';
import { DEFAULT_FLOW, FLOW_NAMES, FLOWS } from '../types.js';
import type { FlowName, RunContext, SdkTool, Step, StepResult, Task, TaskStatus } from '../types.js';
import { createWorkDir, readSuspended } from '../work/workdir.js';
import { taskKeysIn, triggerMessage } from './classify.js';
import { parseTaskSource } from './file.js';
import type { ThreadArtifact } from './read-thread.js';

/** The statuses of a task a controller may change or resume; the others have a run in flight or are finished. */
export const CONTROLLABLE_STATUSES: readonly TaskStatus[] = ['new', 'triaged', 'blocked', 'waiting', 'discarded'];

/** The task parameters `update_task` can change, each with the values it accepts. */
export const UPDATABLE = {
  auto: z.enum(['yes', 'no']),
  flow: z.enum(FLOW_NAMES),
} as const;

/** A run the controller asked for; the harness starts it after the agent has finished. */
export interface ResumeRequest {
  taskId: string;
  /** The step the person asked for. */
  requested: string;
  /** The step the run starts at: `prepare` for a step after it (no worktree outlives a run). */
  startAt: string;
  /** The thread the task was filed from; the run happens there. */
  thread: { channel: string; threadTs: string };
}

export interface ControllerSession {
  keys: string[];
  requestedBy: string;
  updates: string[];
  resumes: Map<string, ResumeRequest>;
}

/** The `controller` artifact. */
export interface ControllerArtifact {
  reply: string;
  updates: string[];
  resumes: ResumeRequest[];
  costUsd: number;
}

export const controllerSchema = z.object({ reply: z.string() });

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: true };
const ok = (text: string): ToolResult => ({ content: [{ type: 'text', text }] });
const fail = (text: string): ToolResult => ({ content: [{ type: 'text', text }], isError: true });

function flowOf(task: Task): FlowName {
  return task.flow ?? DEFAULT_FLOW;
}

/** The step a run for `step` starts at in `flow`: steps after `prepare` start at `prepare`. */
export function startStepFor(flow: FlowName, step: string): string {
  const steps = FLOWS[flow];
  const prepare = steps.indexOf('prepare');
  return prepare >= 0 && steps.indexOf(step) > prepare ? 'prepare' : step;
}

/** The three tools of the controller agent: `get_task`, `update_task`, `resume_task`. */
export function createControllerTools(ctx: RunContext, session: ControllerSession): SdkTool[] {
  const prefix = ctx.factory.taskPrefix;

  /** The task `key` names, or the error text. Normalising the key rules out paths. */
  const lookup = async (raw: string): Promise<{ task: Task } | { error: string }> => {
    const match = new RegExp(`^${prefix}-(\\d+)$`, 'i').exec(raw.trim());
    if (match === null) return { error: `not a task key: ${raw} (expected ${prefix}-<number>)` };
    const key = `${prefix.toUpperCase()}-${Number(match[1])}`;
    let task: Task;
    try {
      task = await ctx.tasks.read(key);
    } catch {
      return { error: `task not found: ${key}` };
    }
    if (task.project !== ctx.project.name) return { error: `task not found: ${key}` };
    return { task };
  };

  /** Extra checks for a tool that changes something. */
  const mutable = (task: Task): string | undefined => {
    if (!session.keys.includes(task.id)) {
      return `${task.id} is not named in the request; you may only change ${session.keys.join(', ') || '(no task)'}`;
    }
    if (!CONTROLLABLE_STATUSES.includes(task.status)) {
      return `${task.id} is ${task.status}: only tasks that are ${CONTROLLABLE_STATUSES.join(', ')} can be changed or resumed`;
    }
    return undefined;
  };

  const getTask = tool(
    'get_task',
    'Reads a filed task of this project by its key (for example FAC-12): status, parameters, description, acceptance criteria, recent log and the steps of its flow.',
    { key: z.string().describe('The task key, for example FAC-12.') },
    async (args) => {
      const found = await lookup(args.key);
      if ('error' in found) return fail(found.error);
      const { task } = found;
      const suspended = task.status === 'waiting' ? await readSuspended(createWorkDir(ctx.factory.home, task.id)).catch(() => undefined) : undefined;
      return ok(
        JSON.stringify(
          {
            id: task.id,
            title: task.title,
            type: task.type,
            status: task.status,
            auto: task.auto === undefined ? 'undecided' : task.auto ? 'yes' : 'no',
            flow: task.flow ?? `${DEFAULT_FLOW} (default)`,
            sketch: task.sketch ?? 'undecided',
            signoff: task.signoff === undefined ? 'undecided' : task.signoff ? 'yes' : 'no',
            description: task.description,
            acceptance: task.acceptance.map((c) => `${c.n}. [${c.method}] ${c.text}`),
            log: task.log.slice(-10),
            steps: FLOWS[flowOf(task)],
            ...(suspended === undefined ? {} : { waitingAt: suspended.step, waitingFor: suspended.waitingFor }),
          },
          null,
          2,
        ),
      );
    },
  );

  // `field`, `value` and `step` are plain strings validated in the handler: the SDK's object schema
  // would silently drop an unknown key, and an invented field must be a real error.
  const updateTask = tool(
    'update_task',
    `Changes one parameter of a task. Allowed fields: ${Object.keys(UPDATABLE).join(', ')} (auto: yes|no; flow: ${FLOW_NAMES.join('|')}). Nothing else can be changed.`,
    {
      key: z.string().describe('The task key, for example FAC-12.'),
      field: z.string().describe(`One of: ${Object.keys(UPDATABLE).join(', ')}.`),
      value: z.string().describe('The new value.'),
    },
    async (args) => {
      const found = await lookup(args.key);
      if ('error' in found) return fail(found.error);
      const { task } = found;
      const refused = mutable(task);
      if (refused !== undefined) return fail(refused);
      if (!Object.hasOwn(UPDATABLE, args.field)) {
        return fail(`field ${JSON.stringify(args.field)} cannot be updated; allowed fields: ${Object.keys(UPDATABLE).join(', ')}`);
      }
      const field = args.field as keyof typeof UPDATABLE;
      const parsed = UPDATABLE[field].safeParse(args.value);
      if (!parsed.success) {
        const allowed = UPDATABLE[field].options.join(', ');
        return fail(`${JSON.stringify(args.value)} is not a valid ${field}; allowed values: ${allowed}`);
      }
      const before = field === 'auto' ? (task.auto === undefined ? undefined : task.auto ? 'yes' : 'no') : task.flow;
      if (before === parsed.data) return ok(`${task.id}: ${field} is already ${parsed.data}; nothing changed`);
      if (session.resumes.has(task.id)) {
        return fail(`${task.id} already has a resume recorded; update before resuming (a change now could make the recorded step invalid)`);
      }
      await ctx.tasks.update(task.id, field === 'auto' ? { auto: parsed.data === 'yes' } : { flow: parsed.data as FlowName });
      const after = await ctx.tasks.read(task.id);
      const now = field === 'auto' ? (after.auto ? 'yes' : 'no') : after.flow;
      const line = `${field} ${now} (was ${before ?? 'undecided'})`;
      await ctx.tasks.appendLog(task.id, `controller: ${line}, asked by ${session.requestedBy}`);
      session.updates.push(`${task.id}: ${line}`);
      return ok(`${task.id}: ${line}`);
    },
  );

  const resumeTask = tool(
    'resume_task',
    'Records that a task is to run again from a step of its flow. Nothing runs until you have finished; the harness then starts the run. Steps after `judge` need auto: yes (use update_task first).',
    {
      key: z.string().describe('The task key, for example FAC-12.'),
      step: z.string().describe('A step of the task\'s flow, for example plan.'),
    },
    async (args) => {
      const found = await lookup(args.key);
      if ('error' in found) return fail(found.error);
      const { task } = found;
      const refused = mutable(task);
      if (refused !== undefined) return fail(refused);
      const flow = flowOf(task);
      const steps = FLOWS[flow];
      const step = args.step.trim();
      if (!steps.includes(step)) {
        return fail(`${JSON.stringify(args.step)} is not a step of the ${flow} flow; valid steps: ${steps.join(', ')}`);
      }
      if (steps.indexOf(step) > steps.indexOf('judge') && task.auto !== true) {
        return fail(`${task.id} is not auto-implementable (auto: ${task.auto === undefined ? 'undecided' : 'no'}), so it cannot run past judge; set auto to yes with update_task first`);
      }
      const source = parseTaskSource(task.source);
      if (source === undefined || source.thread.channel !== ctx.thread.channel) {
        return fail(`${task.id} was not filed from a thread of this channel; it cannot be resumed from here`);
      }
      const startAt = startStepFor(flow, step);
      session.resumes.set(task.id, { taskId: task.id, requested: step, startAt, thread: source.thread });
      const notes: string[] = [`${task.id}: will run from ${startAt} when you are done.`];
      if (startAt !== step) {
        notes.push(`${step} cannot start alone: worktrees are removed when a run ends, so the run restarts at ${startAt} and rebuilds from the kept plan and sign-offs. Say so in your reply.`);
      }
      if (steps.indexOf(startAt) <= steps.indexOf('plan') && existsSync(join(createWorkDir(ctx.factory.home, task.id).path, 'spec.attach'))) {
        notes.push('The task has an attached spec; it still stands and plan will pass over it.');
      }
      if (task.acceptance.length === 0) notes.push('The task has no acceptance criteria, so review has little to check; say so in your reply.');
      return ok(notes.join('\n'));
    },
  );

  return [getTask, updateTask, resumeTask] as unknown as SdkTool[];
}

/** The flows and their steps, one line each, for the prompt. */
function flowsText(): string {
  return FLOW_NAMES.map((name) => `- ${name}: ${FLOWS[name].join(', ')}`).join('\n');
}

/**
 * The `controller` step: an agent whose only tools are `get_task`, `update_task` and `resume_task`
 * carries out a request to control a filed task. The tools validate everything; resumes are only
 * recorded here and the thread pipeline starts them (FACTORY_SPEC §4.2).
 */
export const controllerStep: Step = {
  name: 'controller',
  async run(ctx: RunContext): Promise<StepResult> {
    const thread = await ctx.run.read<ThreadArtifact>('thread');
    const message = triggerMessage(thread.messages, ctx.mentionTs);
    if (message === undefined) return { kind: 'stop', reason: 'nothing to act on' };
    const keys = taskKeysIn(message.text, ctx.factory.taskPrefix);
    const session: ControllerSession = { keys, requestedBy: message.user, updates: [], resumes: new Map() };

    const called = await callAgent(ctx, {
      step: 'controller',
      access: 'none',
      tools: createControllerTools(ctx, session),
      schema: controllerSchema,
      vars: {
        ...projectVars(ctx.project),
        message: dataBlock('message', JSON.stringify(message, null, 2)),
        keys: keys.join(', '),
        flows: flowsText(),
      },
    });
    if (!called.ok) {
      session.resumes.clear();
      const result = called.result;
      if (result.kind === 'abort' && session.updates.length > 0) {
        return { ...result, reason: `${result.reason} (changes already made: ${session.updates.join('; ')})` };
      }
      return result;
    }

    const artifact: ControllerArtifact = {
      reply: called.output.reply,
      updates: session.updates,
      resumes: [...session.resumes.values()],
      costUsd: called.costUsd,
    };
    await ctx.run.write('controller', artifact);
    return { kind: 'continue' };
  },
};

/** The thread message for a controller run: the reply, each change, each run started. */
export function controllerMessage(artifact: ControllerArtifact, current: { channel: string; threadTs: string }): string {
  const lines: string[] = [artifact.reply.trim()];
  for (const update of artifact.updates) lines.push(`- Changed ${update}`);
  for (const resume of artifact.resumes) {
    let line = `- Resuming ${resume.taskId} from ${resume.startAt}`;
    if (resume.startAt !== resume.requested) line += ` (${resume.requested} needs a worktree, which no run keeps, so it rebuilds from the kept plan)`;
    if (resume.thread.channel !== current.channel || resume.thread.threadTs !== current.threadTs) {
      line += `; replies will appear in its own thread (${resume.thread.threadTs})`;
    }
    lines.push(line);
  }
  return lines.filter((l) => l !== '').join('\n');
}
