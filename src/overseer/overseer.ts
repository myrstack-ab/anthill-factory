/**
 * The overseer (FAC-47): one persistent agent session that handles every failed job, one at a time.
 * It decides whether the failure was meant to happen, explains it in the job's thread, files a fix
 * task when it is sure of a bug, and asks for confirmation when it is not. Its journal outlives the
 * session; near the compaction threshold it updates the journal and compacts, or restarts.
 */
import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { z } from 'zod';
import { callAgent, dataBlock, loadPrompt, oneLine, renderTemplate } from '../agents/prompt.js';
import type { JobFailedEvent } from '../bus.js';
import type { Channel } from '../channel/channel.js';
import { postFiledPrompt } from '../pipeline/filed-prompt.js';
import { overseerSettings, stepModel } from '../config.js';
import type { FactoryConfig } from '../config.js';
import type { PullRequestStatusReader } from '../git/github.js';
import { slackMessageLink } from '../report.js';
import { createOverseerRunDir } from '../runs/rundir.js';
import type { RunDir } from '../runs/rundir.js';
import type { SessionContext } from '../session/manager.js';
import { CONTROLLER_MAX_TURNS } from '../steps/controller.js';
import type { ControllerSession } from '../steps/controller.js';
import { factoryDebugSchema } from '../steps/factory-debug.js';
import type { RunContext } from '../types.js';
import { openJournal } from './journal.js';
import type { Journal } from './journal.js';
import { createOverseerTools } from './tools.js';

/** "FAC-1 (aborted at gates, thread <link>)"; parts that are unknown are left out, `''` when nothing is known. */
export function taskReference(event: Pick<JobFailedEvent, 'taskId' | 'thread' | 'ending'>): string {
  const key = typeof event.taskId === 'string' ? event.taskId.trim() : '';
  const thread = event.thread as Partial<JobFailedEvent['thread']> | undefined;
  const channel = thread?.channel?.trim() ?? '';
  const ts = thread?.threadTs?.trim() ?? '';
  const link = channel !== '' && /^\d+\.\d+$/.test(ts) ? slackMessageLink(channel, ts) : '';
  const ending = event.ending === undefined ? '' : `${event.ending.kind} at ${event.ending.step}`;
  const details = [ending, link === '' ? '' : `thread ${link}`].filter((p) => p !== '').join(', ');
  return [key, details === '' ? '' : key === '' ? details : `(${details})`].filter((p) => p !== '').join(' ');
}

function suggestionPost(event: JobFailedEvent, suggestion: string): string {
  const ref = taskReference(event);
  return ref === '' ? `Overseer suggestion: ${suggestion}` : `Overseer suggestion — ${ref}: ${suggestion}`;
}

/** The model that summarizes a journal that grew too long. */
export const JOURNAL_SUMMARY_MODEL = 'haiku';
/** Compaction starts when the context reaches this share of `overseer.compact-tokens`. */
export const COMPACT_AT = 0.9;

export const overseerSchema = z.object({
  expected: z.boolean().describe('True when the failure was supposed to happen, for example a task for another project.'),
  explanation: z.string().trim().min(1).describe('What happened and why, short.'),
  next: z.string().trim().min(1).describe('What you do next.'),
  action: z.enum(['none', 'file', 'ask']).describe('file: you are sure of a bug with an identifiable cause. ask: you are unsure, or the fix is risky or not obvious. none: nothing to fix.'),
  fix: factoryDebugSchema.shape.fix.unwrap().extend({ project: z.string() }).optional().describe('The fix task, for action file, or the proposed fix for action ask.'),
  question: z.string().trim().min(1).optional().describe('For action ask: the question for the people in the thread.'),
  suggestion: z.string().trim().min(1).optional().describe('A systemic improvement you noticed over several incidents.'),
  journal: z.string().trim().min(1).describe('The note for your journal about this incident.'),
});
export type OverseerOutput = z.infer<typeof overseerSchema>;

const wrapUpSchema = z.object({ noted: z.string().trim().min(1) });
const summarySchema = z.object({ summary: z.string().trim().min(1) });

export interface OverseerDeps {
  factory: FactoryConfig;
  channel: Channel;
  /** The factory checkout: the agent's working directory. */
  cwd: string;
  /** The project's agent runner, task store and config; undefined for an unknown project. */
  contextFor(project: string): SessionContext | undefined;
  /** Posts a systemic suggestion to the overseer's channel. */
  notify?: (text: string) => Promise<void>;
  pullRequestStatus?: PullRequestStatusReader;
  /** Default `randomUUID`. */
  newSessionId?: () => string;
  log: (line: string) => void;
}

export interface Overseer {
  /** Queues the event; events are handled one at a time. Never throws. */
  handle(event: JobFailedEvent): void;
  /** Resolves when no event is queued or in flight. */
  idle(): Promise<void>;
}

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export function createOverseer(deps: OverseerDeps): Overseer {
  const { factory, log } = deps;
  const home = factory.home;
  const settings = overseerSettings(factory);
  const newSessionId = deps.newSessionId ?? ((): string => randomUUID());
  let sessionId = newSessionId();
  let turns = 0;
  let readBack = false;
  let chain: Promise<void> = Promise.resolve();
  /** The context of the incident in hand, for the journal's haiku summary. */
  let current: { context: SessionContext; event: JobFailedEvent; run: RunDir } | undefined;

  const contextOf = (context: SessionContext, event: JobFailedEvent, run: RunDir): RunContext => ({
    factory,
    project: context.project,
    channel: deps.channel,
    thread: event.thread,
    tasks: context.tasks,
    agents: context.agents,
    run,
    rewinds: 0,
  });

  const journal: Journal = openJournal(home, {
    limit: settings.journalChars,
    log,
    async summarize(text, limit) {
      if (current === undefined) return undefined;
      const ctx = contextOf(current.context, current.event, current.run);
      const called = await callAgent(ctx, {
        step: 'overseer',
        followup: 'overseer-journal',
        as: 'overseer-journal',
        model: JOURNAL_SUMMARY_MODEL,
        access: 'none',
        schema: summarySchema,
        vars: { journal: dataBlock('journal', text), limit: String(limit), half: String(Math.floor(limit / 2)) },
      });
      return called.ok ? called.output.summary : undefined;
    },
  });

  const post = async (event: JobFailedEvent, text: string): Promise<void> => {
    try {
      await deps.channel.post(event.thread, text);
    } catch (err) {
      log(`overseer: post failed for ${event.taskId} — ${errText(err)}`);
    }
  };

  const projectNames = (): string => Object.values(factory.slack.channels).filter((n, i, all) => all.indexOf(n) === i).join(', ');

  const varsFor = async (event: JobFailedEvent): Promise<Record<string, string>> => {
    const framed = turns === 0 || readBack;
    const text = framed ? ((await journal.read()).trim() || '(empty: nothing noted yet)') : '';
    return {
      event: dataBlock('failure', JSON.stringify({ ...event, ending: { ...event.ending, ...(event.ending.detail !== undefined ? { detail: event.ending.detail.slice(0, 2000) } : {}) } }, null, 2)),
      projects: projectNames(),
      journal: framed ? `Your journal, read back${turns === 0 ? ' (this is a new session)' : ' after a compaction'}:\n${dataBlock('journal', text)}` : '(in your session)',
    };
  };

  const act = async (what: string, event: JobFailedEvent, action: () => Promise<void>): Promise<void> => {
    try {
      await action();
    } catch (err) {
      log(`overseer: ${what} failed for ${event.taskId} — ${errText(err)}`);
    }
  };

  const outcomes = async (context: SessionContext, event: JobFailedEvent, out: OverseerOutput): Promise<void> => {
    const lines = [`Overseer — ${event.taskId} ${event.ending.kind} at ${event.ending.step}: ${out.explanation}`, `Next: ${out.next}`];
    let action = out.action;
    if (action === 'file' && (out.fix === undefined || !Object.values(factory.slack.channels).includes(out.fix.project))) action = 'ask';
    const fix = out.fix;
    if (action === 'file' && fix !== undefined) {
      await act('filing the fix task', event, async () => {
        const source = `overseer:${event.taskId}/${event.runDir === undefined ? event.at : basename(event.runDir)}`;
        const found = await context.tasks.findBySource(source);
        if (found !== undefined) {
          lines.push(`Fix already filed as ${found.id}.`);
          return;
        }
        const task = await context.tasks.create({ title: fix.title, type: fix.type, project: fix.project, source, description: fix.description });
        await context.tasks.appendLog(task.id, 'filed by the overseer');
        lines.push(`Fix filed as ${task.id} (not started).`);
        await postFiledPrompt(deps.channel, event.thread, task);
      });
    } else if (action === 'ask') {
      lines.push(out.question ?? 'I am not sure this should be fixed. Should I look further?');
      if (fix !== undefined) lines.push(`Proposed fix: ${fix.title} — reply mentioning me to have it filed`);
    }
    if (out.suggestion !== undefined) {
      if (deps.notify !== undefined) {
        const notify = deps.notify;
        await act('posting the suggestion', event, () => notify(suggestionPost(event, out.suggestion ?? '')));
      } else {
        lines.push(`Suggestion: ${out.suggestion}`);
      }
    }
    await post(event, lines.join('\n'));
    await act('the journal', event, () => journal.append(`${event.taskId} ${event.cause}: ${out.journal}`));
  };

  const compactOrRestart = async (ctx: RunContext, tools: ReturnType<typeof createOverseerTools>, vars: Record<string, string>, event: JobFailedEvent): Promise<void> => {
    try {
      const wrapped = await callAgent(ctx, {
        step: 'overseer',
        followup: 'overseer-compact',
        model: stepModel(factory, 'overseer'),
        access: 'read',
        cwd: deps.cwd,
        readRoots: [home],
        session: { id: sessionId, resume: true },
        maxTurns: CONTROLLER_MAX_TURNS,
        tools,
        schema: wrapUpSchema,
        vars,
      });
      if (!wrapped.ok) log(`overseer: journal wrap-up failed — ${wrapped.result.kind === 'abort' ? wrapped.result.reason : 'no result'}`);
      let compacted = false;
      if (ctx.agents.compact !== undefined) {
        const template = await loadPrompt('overseer');
        const result = await ctx.agents.compact({
          sessionId,
          model: stepModel(factory, 'overseer'),
          cwd: deps.cwd,
          system: renderTemplate(template.system, vars),
          transcriptPath: ctx.run.transcriptPath('overseer-compact'),
        });
        if (result.kind === 'ok') compacted = true;
        else log(`overseer: compaction unavailable — ${result.message}`);
      }
      if (compacted) {
        readBack = true;
        log('overseer: session compacted');
        return;
      }
    } catch (err) {
      log(`overseer: compaction failed — ${errText(err)}`);
    }
    sessionId = newSessionId();
    turns = 0;
    readBack = false;
    log(`overseer: session restarted after ${event.taskId} (context near the limit)`);
  };

  const process_ = async (event: JobFailedEvent): Promise<void> => {
    const context = deps.contextFor(event.project);
    if (context === undefined) {
      log(`overseer: no project ${event.project}; skipping ${event.taskId}`);
      return;
    }
    const run = await createOverseerRunDir(home);
    current = { context, event, run };
    const ctx = contextOf(context, event, run);
    const keys = (await context.tasks.list()).filter((t) => t.project === context.project.name).map((t) => t.id);
    const session: ControllerSession = { keys, requestedBy: 'overseer', request: `failure of ${event.taskId}`, updates: [], resumes: new Map(), stops: new Map(), files: [] };
    const tools = createOverseerTools(ctx, session, journal, { ...(deps.pullRequestStatus !== undefined ? { pullRequestStatus: deps.pullRequestStatus } : {}) });
    const vars = await varsFor(event);
    let endTokens: number | null = null;
    const called = await callAgent(ctx, {
      step: 'overseer',
      model: stepModel(factory, 'overseer'),
      access: 'read',
      cwd: deps.cwd,
      readRoots: [home],
      session: { id: sessionId, resume: turns > 0 },
      maxTurns: CONTROLLER_MAX_TURNS,
      tools,
      schema: overseerSchema,
      vars,
      onAttempt: (usage) => {
        endTokens = usage.endTokens;
      },
    });
    if (!called.ok) {
      const r = called.result;
      const reason = r.kind === 'abort' ? r.reason : 'the agent did not finish';
      log(`overseer: ${event.taskId} not diagnosed — ${reason}${r.kind === 'abort' && r.detail !== undefined ? ` (${oneLine(r.detail, 300)})` : ''}`);
      if (turns === 0) sessionId = newSessionId();
      await post(event, `Overseer could not diagnose ${event.taskId}: ${oneLine(reason, 300)}`);
      return;
    }
    turns += 1;
    readBack = false;
    await outcomes(context, event, called.output);
    if (endTokens !== null && endTokens >= COMPACT_AT * settings.compactTokens) {
      await compactOrRestart(ctx, tools, vars, event);
    }
  };

  return {
    handle(event) {
      chain = chain.then(async () => {
        try {
          await process_(event);
        } catch (err) {
          log(`overseer: ${event.taskId} failed — ${errText(err)}`);
        }
      });
    },
    idle: () => chain,
  };
}
