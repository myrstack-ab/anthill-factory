import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { threadContext } from '../channel/channel.js';
import { callAgent, dataBlock, oneLine, projectVars, taskBlock } from '../agents/prompt.js';
import { isFactoryProject } from '../factory-project.js';
import { postFiledPrompt } from '../pipeline/filed-prompt.js';
import { TASK_TYPES } from '../types.js';
import type { EscalationAnswer, RunContext, SdkTool, StepResult } from '../types.js';
import { writeQuestion } from '../work/order.js';
import { workDirPath } from '../work/workdir.js';
import { CONTROLLER_MAX_TURNS, applyFile, applyResume, createControllerTools, flowsText, sessionGitHubTool } from './controller.js';
import type { ControllerOptions, ControllerSession } from './controller.js';

/** The third escalation of a run in one step ends the run (FAC-57). */
export const ESCALATION_LIMIT = 3;

/** `<home>/work/<ID>/escalation.json`: the controller session of a task's escalations. */
export interface EscalationRecord {
  /** The SDK session id of the controller session, made at the first escalation. */
  sdkSessionId: string;
  startedAt: string;
  /** Controller turns so far: 0 starts the session, more resumes it. */
  turns: number;
  /** `<run>:<step>` → how many times the step escalated in that run. */
  counts: Record<string, number>;
  /** Set when the controller halted the task to run it again; the task pipeline starts that run. */
  relaunch?: { startAt: string; keepResults: boolean };
}

const ESCALATION_FILE = 'escalation.json';
const file = (home: string, taskId: string): string => join(workDirPath(home, taskId), ESCALATION_FILE);

export async function readEscalation(home: string, taskId: string): Promise<EscalationRecord | undefined> {
  try {
    return JSON.parse(await readFile(file(home, taskId), 'utf8')) as EscalationRecord;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

export async function writeEscalation(home: string, taskId: string, record: EscalationRecord): Promise<void> {
  const target = file(home, taskId);
  await mkdir(workDirPath(home, taskId), { recursive: true });
  const tmp = `${target}.${process.pid}.tmp`;
  await writeFile(tmp, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  await rename(tmp, target);
}

export async function clearEscalation(home: string, taskId: string): Promise<void> {
  await rm(file(home, taskId), { force: true });
}

const escalationSchema = z.object({
  outcome: z.enum(['continue', 'abort', 'relaunch', 'blocked', 'ask']).describe('continue: answer the worker so it goes on. abort: end the job. relaunch: the task was halted and resume_task recorded a new run. blocked: file_blocker recorded the blocking task(s). ask: ask the people in Slack.'),
  reply: z.string().trim().min(1).describe('continue: what the worker is told. abort: why the job ends. relaunch: why. blocked: the report for Slack. ask: the question for Slack.'),
});

/** The `file_blocker` tool: records a task that blocks the escalating task. */
function fileBlockerTool(session: ControllerSession): SdkTool {
  return tool(
    'file_blocker',
    'Records a new task that blocks the escalating task: it is filed (status new) and the escalating task is set to wait for it when you finish with outcome blocked. Call it once per blocking task.',
    {
      title: z.string().describe('A short title.'),
      type: z.enum(TASK_TYPES),
      description: z.string().describe('What is wanted, complete, with why the other task needs it.'),
    },
    async (args) => {
      if (args.title.trim() === '' || args.description.trim() === '') {
        return { content: [{ type: 'text' as const, text: 'nothing recorded: the title and the description must not be empty' }], isError: true };
      }
      session.files.push({ title: args.title.trim(), type: args.type, description: args.description });
      return { content: [{ type: 'text' as const, text: `recorded as blocker #${session.files.length - 1}; filed when you finish with outcome blocked` }] };
    },
  ) as unknown as SdkTool;
}

function endAbort(reason: string, detail?: string): EscalationAnswer {
  return { kind: 'end', result: { kind: 'abort', reason, ...(detail !== undefined ? { detail } : {}) } };
}

/**
 * Handles one escalation of a worker agent (FAC-57): counts it, and either ends the run when the step
 * has escalated `ESCALATION_LIMIT` times in this run, or lets the controller answer in the task's
 * escalation session. Never throws.
 */
export async function escalate(ctx: RunContext, step: string, message: string, options: ControllerOptions = {}): Promise<EscalationAnswer> {
  try {
    return await handle(ctx, step, message, options);
  } catch (err) {
    return endAbort('harness error in escalation', err instanceof Error ? (err.stack ?? err.message) : String(err));
  }
}

async function handle(ctx: RunContext, step: string, message: string, options: ControllerOptions): Promise<EscalationAnswer> {
  const task = ctx.task;
  if (task === undefined) return endAbort('harness error in escalation', 'no task in the run context');
  const home = ctx.factory.home;
  const record: EscalationRecord = (await readEscalation(home, task.id)) ?? { sdkSessionId: randomUUID(), startedAt: new Date().toISOString(), turns: 0, counts: {} };
  const key = `${basename(ctx.run.path)}:${step}`;
  const count = (record.counts[key] ?? 0) + 1;
  record.counts[key] = count;
  await writeEscalation(home, task.id, record);
  await ctx.tasks.appendLog(task.id, `escalation ${count} at ${step}: ${oneLine(message)}`);
  if (count >= ESCALATION_LIMIT) {
    return endAbort(`escalation limit reached (${ESCALATION_LIMIT}) at ${step}`, message);
  }

  const session: ControllerSession = {
    keys: [task.id],
    requestedBy: `escalation from ${step}`,
    request: message,
    escalating: task.id,
    updates: [],
    resumes: new Map(),
    stops: new Map(),
    files: [],
  };
  const first = record.turns === 0;
  const fresh = await ctx.tasks.read(task.id);
  const isFactory = isFactoryProject(ctx.project);
  const vars: Record<string, string> = first
    ? {
        ...projectVars(ctx.project),
        flows: flowsText(isFactory),
        task: taskBlock(fresh),
        thread: dataBlock('thread', JSON.stringify(threadContext(await ctx.channel.readThread(ctx.thread)), null, 2)),
        log: dataBlock('log', fresh.log.join('\n') || '(empty)'),
        run: dataBlock('run', `Run directory: ${ctx.run.path}\n${JSON.stringify(await ctx.run.timeline(), null, 2)}`),
        step,
        message: dataBlock('message', message),
      }
    : { project: ctx.project.name, step, message: dataBlock('message', message) };
  const called = await callAgent(ctx, {
    step: 'escalation',
    access: 'read',
    cwd: join(home, 'runs'),
    readRoots: ['tasks', 'work', 'watch'].map((name) => join(home, name)).filter((dir) => existsSync(dir)),
    maxTurns: CONTROLLER_MAX_TURNS,
    tools: [...createControllerTools(ctx, session, options), sessionGitHubTool(ctx, session, options), fileBlockerTool(session)],
    schema: escalationSchema,
    vars,
    session: { id: record.sdkSessionId, resume: record.turns > 0 },
    ...(first ? {} : { followup: 'escalation-followup' as const }),
  });
  record.turns += 1;
  await writeEscalation(home, task.id, { ...((await readEscalation(home, task.id)) ?? record), turns: record.turns });
  if (!called.ok) {
    const r: StepResult = called.result;
    return endAbort(`escalation failed at ${step}: ${r.kind === 'abort' ? r.reason : r.kind}`, r.kind === 'abort' ? r.detail : undefined);
  }

  const { outcome, reply } = called.output;
  switch (outcome) {
    case 'continue':
      return { kind: 'reply', text: reply };
    case 'abort':
      return endAbort(`controller aborted ${step}: ${oneLine(reply)}`);
    case 'relaunch': {
      const resume = session.resumes.get(task.id);
      if (resume === undefined) return endAbort(`escalation failed at ${step}: relaunch without a recorded resume_task`);
      await applyResume(ctx, resume);
      const current = (await readEscalation(home, task.id)) ?? record;
      await writeEscalation(home, task.id, { ...current, relaunch: { startAt: resume.startAt, keepResults: resume.keepResults } });
      return { kind: 'end', result: { kind: 'stop', status: 'blocked', reason: `halted by the controller to relaunch from ${resume.requested}` } };
    }
    case 'blocked': {
      if (session.files.length === 0) return endAbort(`escalation failed at ${step}: blocked without a recorded file_blocker`);
      const posted = await ctx.channel.post(ctx.thread, `${task.id} is blocked at ${step}: ${reply}`);
      const filed = await applyFile(ctx, session.files, session.requestedBy, posted.ts);
      const ids = filed.map((f) => f.taskId);
      const current = await ctx.tasks.read(task.id);
      await ctx.tasks.update(task.id, { after: [...new Set([...(current.after ?? []), ...ids])] });
      await ctx.tasks.appendLog(task.id, `waits for ${ids.join(', ')} (blockers filed from the escalation at ${step})`);
      for (const f of filed) await postFiledPrompt(ctx.channel, ctx.thread, { id: f.taskId, type: f.type, title: f.title });
      const result: StepResult = { kind: 'stop', status: 'blocked', reason: `waits for ${ids.join(', ')}` };
      return { kind: 'end', result };
    }
    case 'ask': {
      await ctx.channel.post(ctx.thread, reply);
      await writeQuestion(home, ctx.thread, { question: reply, keys: [task.id] });
      return { kind: 'end', result: { kind: 'stop', status: 'waiting', reason: `waiting for guidance: ${oneLine(reply)}` } };
    }
  }
}
