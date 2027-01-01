import { THINKING_REACTION } from '../channel/status.js';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { callAgent, dataBlock, oneLine, projectVars } from '../agents/prompt.js';
import type { Channel, ChannelFile, ThreadRef } from '../channel/channel.js';
import type { FactoryConfig, ProjectConfig } from '../config.js';
import type { SubmitOutcome, TaskJob } from '../dispatch/dispatcher.js';
import type { PullRequestStatusReader } from '../git/github.js';
import type { ImportOneResult } from '../intake/github-issues.js';
import { confirmsShutdown, SHUTDOWN_CANCELLED_MESSAGE, SHUTDOWN_MESSAGE } from '../pipeline/shutdown.js';
import { startTask } from '../pipeline/thread.js';
import { createSessionRunDir } from '../runs/rundir.js';
import { applyFile, applyResume, applyStop } from '../steps/controller.js';
import type { ControllerSession } from '../steps/controller.js';
import type { TaskStore } from '../tasks/store.js';
import type { AgentRunner, RunContext } from '../types.js';
import type { Timers } from '../watch/supervisor.js';
import { clearShutdown, readShutdown } from '../work/order.js';
import { checkAttachments } from './attachments.js';
import { readSessionRecords, removeSessionRecord, writeSessionRecord } from './store.js';
import type { RelayedMessage, SessionRecord } from './store.js';
import { createSessionTools } from './tools.js';

export type { RelayedMessage, SessionRecord } from './store.js';

/** A session closes after this long without a message. */
export const SESSION_IDLE_MS = 30 * 60_000;
/** The reactions on the top-level message that close the session. */
export const STOP_REACTIONS: readonly string[] = ['octagonal_sign'];

export type CloseReason = 'asked' | 'idle' | 'stop-sign' | 'terminated';

export interface LaunchInput {
  thread: ThreadRef;
  model: string;
  requestedBy: string;
  /** The message that asked for the session; it is the first message the agent gets. */
  firstMessage: { ts: string; user: string; text: string };
}

export interface SessionLauncher {
  /** Opens a session in the thread; false when one is already open there. */
  launch(input: LaunchInput): Promise<boolean>;
}

export interface SessionSummary {
  thread: ThreadRef;
  project: string;
  model: string;
  startedBy: string;
  startedAt: string;
  lastActivityAt: string;
  turns: number;
  /** Relayed messages not yet given to the agent. */
  pending: number;
  /** A turn is in flight. */
  busy: boolean;
}

export interface SessionControl {
  /** The open sessions, oldest first. */
  list(): SessionSummary[];
  /** Ends the open session in `thread`; false (and nothing changes) when none is open there. */
  terminate(thread: ThreadRef, by: string): Promise<boolean>;
}

export interface SessionManager extends SessionLauncher, SessionControl {
  owns(thread: ThreadRef): boolean;
  /** Hands a thread message to the session of its thread. Never throws. */
  relay(message: { thread: ThreadRef; ts: string; user: string; text: string }): void;
  /** A reaction was added; a stop sign on the top-level message closes the session. Never throws. */
  reaction(event: { channel: string; itemTs: string; user: string; reaction: string }): void;
  close(thread: ThreadRef, reason: CloseReason, by?: string): Promise<void>;
  /** On start: loads the saved sessions. */
  restore(): Promise<void>;
  /** On drain or stop: waits for the turns in flight, saves the sessions, clears the timers. */
  suspend(): Promise<void>;
  /** Resolves when no turn is in flight. */
  idle(): Promise<void>;
}

export interface SessionContext {
  project: ProjectConfig;
  agents: AgentRunner;
  tasks: TaskStore;
}

export interface SessionManagerDeps {
  factory: FactoryConfig;
  channel: Channel;
  contextFor(channel: string): SessionContext | undefined;
  timers: Timers;
  /** The factory checkout: the agent's working directory. */
  cwd: string;
  dispatch?: (job: TaskJob) => SubmitOutcome;
  dispatchState?: () => { ongoing: number; concurrency: number; pending: number };
  shutdown?: () => Promise<void>;
  importIssue?: (project: string, number: number) => Promise<ImportOneResult>;
  requestUpdate?: () => Promise<boolean>;
  pullRequestStatus?: PullRequestStatusReader;
  log: (line: string) => void;
}

export const sessionSchema = z.object({
  reply: z.string().trim().min(1).describe('The message posted in the thread, short.'),
  close: z.boolean().describe('True only when someone asked to end this session.'),
  attachments: z
    .array(
      z.object({
        path: z.string().trim().min(1).describe('A local file: absolute, or relative to the checkout.'),
        title: z.string().trim().min(1).optional().describe('Shown with the file; default its file name.'),
      }),
    )
    .optional()
    .describe('Local files to attach to the reply, for example screenshots. Only files in the checkout or the factory home.'),
});

export function launchMessage(model: string): string {
  return `Interactive session started (model: ${model}). Every message in this thread now goes to the agent, with the sender's name, and its replies come here. The session ends when someone asks to shut it down, after 30 minutes without messages, or when someone reacts with :octagonal_sign: on the top-level message.`;
}

export function closedMessage(reason: CloseReason, by?: string): string {
  switch (reason) {
    case 'asked':
      return `Interactive session ended: asked by ${by ?? 'the agent'}`;
    case 'idle':
      return 'Interactive session ended: no messages for 30 minutes';
    case 'stop-sign':
      return `Interactive session ended: :octagonal_sign: reaction by ${by ?? 'someone'}`;
    case 'terminated':
      return `Interactive session ended: terminated by ${by ?? 'the controller'}`;
  }
}

export const RESUMED_MESSAGE = 'Interactive session resumed after a factory restart.';

interface Live {
  record: SessionRecord;
  seen: Set<string>;
  timer: unknown;
  running: Promise<void> | undefined;
  closed: boolean;
  suspending: boolean;
  /** In-flight :brain: add per message ts: messages whose reply is pending. */
  thinking: Map<string, Promise<void>>;
}

const keyOf = (thread: ThreadRef): string => `${thread.channel}/${thread.threadTs}`;

export function createSessionManager(deps: SessionManagerDeps): SessionManager {
  const { timers, log } = deps;
  const home = deps.factory.home;
  const lives = new Map<string, Live>();
  const names = new Map<string, string>();
  const stamp = (): string => new Date(timers.now()).toISOString();

  const nameOf = async (id: string): Promise<string> => {
    const cached = names.get(id);
    if (cached !== undefined) return cached;
    let name = id;
    try {
      name = (await deps.channel.userName?.(id)) ?? id;
    } catch {
      name = id;
    }
    names.set(id, name);
    return name;
  };

  const post = async (thread: ThreadRef, text: string): Promise<void> => {
    try {
      await deps.channel.post(thread, text);
    } catch (err) {
      log(`session ${keyOf(thread)}: post failed — ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const postWithFiles = async (thread: ThreadRef, text: string, files: ChannelFile[]): Promise<void> => {
    if (files.length === 0) {
      await post(thread, text);
      return;
    }
    try {
      await deps.channel.postFiles(thread, text, files);
    } catch (err) {
      const why = oneLine(err instanceof Error ? err.message : String(err), 300);
      log(`session ${keyOf(thread)}: upload failed — ${why}`);
      await post(thread, `${text}\n- Files not attached: ${why}`);
    }
  };

  const save = async (live: Live): Promise<void> => {
    try {
      await writeSessionRecord(home, live.record);
    } catch (err) {
      log(`session ${keyOf(live.record.thread)}: could not save — ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const armTimer = (live: Live, ms: number): void => {
    if (live.timer !== undefined) timers.clearTimeout(live.timer);
    live.timer = timers.setTimeout(() => {
      void manager.close(live.record.thread, 'idle');
    }, ms);
  };

  const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

  const think = (live: Live, ts: string): void => {
    const thread = live.record.thread;
    if (deps.channel.addReaction === undefined || live.thinking.has(ts)) return;
    let added: Promise<void>;
    try {
      added = deps.channel.addReaction(thread, ts, THINKING_REACTION);
    } catch (err) {
      added = Promise.reject(err);
    }
    live.thinking.set(
      ts,
      added.catch((err) => log(`session ${keyOf(thread)}: could not add :brain: to ${ts} — ${errText(err)}`)),
    );
  };

  const unthink = async (live: Live, timestamps: string[]): Promise<void> => {
    const thread = live.record.thread;
    for (const ts of timestamps) {
      const added = live.thinking.get(ts);
      if (added === undefined) continue;
      live.thinking.delete(ts);
      await added;
      try {
        await deps.channel.removeReaction?.(thread, ts, THINKING_REACTION);
      } catch (err) {
        log(`session ${keyOf(thread)}: could not remove :brain: from ${ts} — ${errText(err)}`);
      }
    }
  };

  /** The harness alone sets the status reaction; a failure is logged, never thrown. */
  const showStatus = async (thread: ThreadRef, status: 'conversing' | 'done'): Promise<void> => {
    try {
      await deps.channel.setStatus?.(thread, status);
    } catch (err) {
      log(`session ${keyOf(thread)}: status reaction failed — ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const finalize = async (live: Live, reason: CloseReason, by?: string): Promise<void> => {
    await unthink(live, [...live.thinking.keys()]);
    await removeSessionRecord(home, live.record.thread).catch(() => undefined);
    await showStatus(live.record.thread, 'done');
    await post(live.record.thread, closedMessage(reason, by));
  };

  /** Marks the session closed at once: no more relays, no timer. */
  const markClosed = (live: Live): boolean => {
    if (live.closed) return false;
    live.closed = true;
    if (lives.get(keyOf(live.record.thread)) === live) lives.delete(keyOf(live.record.thread));
    if (live.timer !== undefined) timers.clearTimeout(live.timer);
    live.timer = undefined;
    return true;
  };

  const turn = async (live: Live, batch: RelayedMessage[]): Promise<void> => {
    const { record } = live;
    const thread = record.thread;
    const context = deps.contextFor(thread.channel);
    if (context === undefined) {
      await post(thread, 'Session turn failed: no project for this channel');
      return;
    }
    const run = await createSessionRunDir(home, thread);
    const ctx: RunContext = { factory: deps.factory, project: context.project, channel: deps.channel, thread, tasks: context.tasks, agents: context.agents, run, rewinds: 0, requestType: 'session' };
    for (const m of batch) if (m.name === m.user) m.name = await nameOf(m.user);
    const last = batch[batch.length - 1]!;
    const keys = (await context.tasks.list()).filter((t) => t.project === context.project.name).map((t) => t.id);
    const session: ControllerSession = { keys, requestedBy: last.user, request: last.text, updates: [], resumes: new Map(), stops: new Map(), files: [] };
    const called = await callAgent(ctx, {
      step: 'session',
      access: 'write',
      cwd: deps.cwd,
      readRoots: [home],
      model: record.model,
      session: { id: record.sdkSessionId, resume: record.turns > 0 },
      tools: createSessionTools(ctx, session, last.ts, {
        sessions: manager,
        cwd: deps.cwd,
        ...(deps.shutdown !== undefined ? { shutdown: deps.shutdown } : {}),
        ...(deps.pullRequestStatus !== undefined ? { pullRequestStatus: deps.pullRequestStatus } : {}),
        ...(deps.importIssue !== undefined ? { importIssue: deps.importIssue } : {}),
        ...(deps.requestUpdate !== undefined ? { requestUpdate: deps.requestUpdate } : {}),
      }),
      schema: sessionSchema,
      vars: {
        ...projectVars(context.project),
        messages: dataBlock('messages', JSON.stringify(batch.map((m) => ({ name: m.name, user: m.user, ts: m.ts, text: m.text })), null, 2)),
      },
    });
    if (!called.ok) {
      const r = called.result;
      await post(thread, `Session turn failed: ${oneLine(r.kind === 'abort' ? r.reason : 'the agent did not finish', 300)}`);
      return;
    }
    record.turns += 1;
    const filed = await applyFile(ctx, session.files, last.user, last.ts);
    const checked = await checkAttachments(called.output.attachments ?? [], { cwd: deps.cwd, roots: [deps.cwd, home] });
    const lines = [called.output.reply.trim(),...session.updates.map((u) => `- Changed ${u}`)];
    for (const f of filed) lines.push(`- Filed ${f.taskId}: ${f.title}`);
    for (const stop of session.stops.values()) lines.push(`- Stopping ${stop.taskId}`);
    for (const resume of session.resumes.values()) lines.push(`- Resuming ${resume.taskId} from ${resume.requested}`);
    for (const s of checked.skipped) lines.push(`- Not attached ${s.path}: ${s.reason}`);
    await postWithFiles(thread, lines.join('\n'), checked.files);
    await unthink(live, batch.map((m) => m.ts));
    for (const stop of session.stops.values()) await applyStop(ctx, stop);
    for (const resume of session.resumes.values()) {
      await applyResume(ctx, resume);
      if (deps.dispatch === undefined) {
        await post(thread, `${resume.taskId} was not started: this factory has no dispatcher`);
        continue;
      }
      const started = await startTask(
        { dispatch: deps.dispatch, ...(deps.dispatchState !== undefined ? { dispatchState: deps.dispatchState } : {}), tasks: context.tasks, channel: deps.channel },
        { taskId: resume.taskId, thread: resume.thread, options: { startAt: resume.startAt, keepResults: resume.keepResults } },
      );
      for (const e of started.errors) log(`session ${keyOf(thread)}: ${e}`);
    }
    for (const f of filed) {
      if (deps.dispatch === undefined) {
        await post(thread, `${f.taskId} was not started: this factory has no dispatcher`);
        continue;
      }
      const started = await startTask(
        { dispatch: deps.dispatch, ...(deps.dispatchState !== undefined ? { dispatchState: deps.dispatchState } : {}), tasks: context.tasks, channel: deps.channel },
        { taskId: f.taskId, thread },
      );
      for (const e of started.errors) log(`session ${keyOf(thread)}: ${e}`);
    }
    if (called.output.close && markClosed(live)) await finalize(live, 'asked', last.name);
  };

  const loop = async (live: Live): Promise<void> => {
    const thread = live.record.thread;
    while (!live.closed && !live.suspending && live.record.pending.length > 0) {
      // A pending "are you sure" is answered by plain code first, as in the thread pipeline (FAC-29).
      let batch: RelayedMessage[] = [];
      try {
        const pending = await readShutdown(home, thread);
        if (pending !== undefined) {
          await clearShutdown(home, thread);
          const first = live.record.pending[0]!;
          if (confirmsShutdown(pending, first, deps.shutdown !== undefined)) {
            live.record.pending = live.record.pending.slice(1);
            await post(thread, SHUTDOWN_MESSAGE);
            await unthink(live, [first.ts]);
            await deps.shutdown?.();
            continue;
          }
          await post(thread, SHUTDOWN_CANCELLED_MESSAGE);
        }
        batch = live.record.pending.splice(0);
        live.record.lastActivityAt = stamp();
        await save(live);
        try {
          await turn(live, batch);
        } finally {
          await unthink(live, batch.map((m) => m.ts));
        }
      } catch (err) {
        log(`session ${keyOf(thread)}: turn failed — ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
        await post(thread, `Session turn failed: ${oneLine(err instanceof Error ? err.message : String(err), 300)}`);
      }
      if (!live.closed) {
        live.record.lastActivityAt = stamp();
        await save(live);
      }
    }
  };

  const kick = (live: Live): void => {
    if (live.running !== undefined || live.closed || live.suspending) return;
    live.running = loop(live).finally(() => {
      live.running = undefined;
    });
  };

  const open = (record: SessionRecord): Live => {
    const live: Live = { record, seen: new Set(), timer: undefined, running: undefined, closed: false, suspending: false, thinking: new Map() };
    for (const m of record.pending) live.seen.add(m.ts);
    lives.set(keyOf(record.thread), live);
    return live;
  };

  const manager: SessionManager = {
    owns: (thread) => lives.has(keyOf(thread)),

    async launch(input) {
      if (lives.has(keyOf(input.thread))) return false;
      const now = stamp();
      const live = open({
        thread: { channel: input.thread.channel, threadTs: input.thread.threadTs },
        project: deps.contextFor(input.thread.channel)?.project.name ?? '',
        model: input.model,
        sdkSessionId: randomUUID(),
        startedBy: input.requestedBy,
        startedAt: now,
        lastActivityAt: now,
        turns: 0,
        pending: [],
      });
      await save(live);
      armTimer(live, SESSION_IDLE_MS);
      await showStatus(input.thread, 'conversing');
      await post(input.thread, launchMessage(input.model));
      manager.relay({ thread: input.thread, ...input.firstMessage });
      return true;
    },

    relay(message) {
      try {
        const live = lives.get(keyOf(message.thread));
        if (live === undefined || live.closed) return;
        if (live.seen.has(message.ts)) return;
        live.seen.add(message.ts);
        live.record.pending.push({ ts: message.ts, user: message.user, name: names.get(message.user) ?? message.user, text: message.text });
        think(live, message.ts);
        armTimer(live, SESSION_IDLE_MS);
        kick(live);
      } catch (err) {
        log(`session: relay failed — ${err instanceof Error ? err.message : String(err)}`);
      }
    },

    reaction(event) {
      if (!STOP_REACTIONS.includes(event.reaction)) return;
      for (const live of lives.values()) {
        if (live.record.thread.channel === event.channel && live.record.thread.threadTs === event.itemTs) {
          void nameOf(event.user).then((name) => manager.close(live.record.thread, 'stop-sign', name));
        }
      }
    },

    async close(thread, reason, by) {
      const live = lives.get(keyOf(thread));
      if (live === undefined) return;
      markClosed(live);
      await live.running;
      await finalize(live, reason, by);
    },

    list() {
      return [...lives.values()]
        .filter((l) => !l.closed)
        .map((l) => ({
          thread: { channel: l.record.thread.channel, threadTs: l.record.thread.threadTs },
          project: l.record.project,
          model: l.record.model,
          startedBy: l.record.startedBy,
          startedAt: l.record.startedAt,
          lastActivityAt: l.record.lastActivityAt,
          turns: l.record.turns,
          pending: l.record.pending.length,
          busy: l.running !== undefined,
        }))
        .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
    },

    async terminate(thread, by) {
      const live = lives.get(keyOf(thread));
      if (live === undefined || live.closed) return false;
      markClosed(live);
      const finish = async (): Promise<void> => {
        await live.running;
        await finalize(live, 'terminated', by);
      };
      if (live.running === undefined) {
        await finish();
      } else {
        finish().catch((err) => log(`session ${keyOf(thread)}: terminate failed — ${err instanceof Error ? err.message : String(err)}`));
      }
      return true;
    },

    async restore() {
      for (const record of await readSessionRecords(home)) {
        if (lives.has(keyOf(record.thread))) continue;
        const live = open(record);
        const quiet = timers.now() - Date.parse(record.lastActivityAt);
        if (!(quiet < SESSION_IDLE_MS)) {
          markClosed(live);
          await finalize(live, 'idle');
          continue;
        }
        armTimer(live, SESSION_IDLE_MS - Math.max(0, quiet));
        await showStatus(record.thread, 'conversing');
        await post(record.thread, RESUMED_MESSAGE);
        for (const m of record.pending) think(live, m.ts);
        kick(live);
      }
    },

    async suspend() {
      for (const live of [...lives.values()]) {
        live.suspending = true;
        if (live.timer !== undefined) timers.clearTimeout(live.timer);
        live.timer = undefined;
      }
      for (const live of [...lives.values()]) {
        await live.running;
        await unthink(live, [...live.thinking.keys()]);
        await save(live);
      }
      lives.clear();
    },

    async idle() {
      for (;;) {
        const running = [...lives.values()].map((l) => l.running).filter((r) => r !== undefined);
        if (running.length === 0) return;
        await Promise.all(running);
      }
    },
  };
  return manager;
}
