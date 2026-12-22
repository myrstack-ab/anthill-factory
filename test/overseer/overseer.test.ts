import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type { JobFailedEvent } from '../../src/bus.js';
import { stepModel } from '../../src/config.js';
import type { FactoryConfig } from '../../src/config.js';
import { slackMessageLink } from '../../src/report.js';
import { logFilePath } from '../../src/log.js';
import { overseerJournalPath } from '../../src/overseer/journal.js';
import { COMPACT_AT, createOverseer, JOURNAL_SUMMARY_MODEL, taskReference } from '../../src/overseer/overseer.js';
import type { OverseerOutput } from '../../src/overseer/overseer.js';
import { OVERSEER_CONTROLLER_TOOLS } from '../../src/overseer/tools.js';
import type { AgentRequest, AgentResult, AgentRunner } from '../../src/types.js';
import { factoryConfig, fakeProject, makeFixture, okResult, postTexts, TS1 } from '../fixture.js';
import type { Fixture } from '../fixture.js';

const fixtures: Fixture[] = [];
afterEach(async () => {
  for (const fx of fixtures.splice(0)) await fx.cleanup();
});

const THREAD = { channel: 'C0123ABCD', threadTs: TS1 };

function event(overrides: Partial<JobFailedEvent> = {}): JobFailedEvent {
  return {
    taskId: 'FAC-1',
    project: 'fake',
    thread: THREAD,
    ending: { kind: 'aborted', step: 'gates', reason: 'tests failed' },
    status: 'blocked',
    runDir: '/home/runs/FAC-1/2',
    harnessError: false,
    exitErrors: [],
    cause: 'aborted',
    at: '2026-12-22T10:00:00.000Z',
    ...overrides,
  };
}

const output = (overrides: Partial<OverseerOutput> = {}): OverseerOutput => ({
  expected: false,
  explanation: 'The tests failed.',
  next: 'Nothing.',
  action: 'none',
  journal: 'tests failed once',
  ...overrides,
});

type Reply = (req: AgentRequest<unknown>) => AgentResult<unknown>;

interface Rig {
  fx: Fixture;
  calls: AgentRequest<unknown>[];
  runner: AgentRunner;
  compactCalls: number;
  overseer: ReturnType<typeof createOverseer>;
  notified: string[];
  logs: string[];
  config: FactoryConfig;
  make(newSessionId?: () => string): ReturnType<typeof createOverseer>;
}

interface RigOptions {
  replies: Reply[];
  compact?: 'ok' | 'unavailable' | 'none';
  tokens?: (call: number) => number;
  compactTokens?: number;
  journalChars?: number;
}

async function rig(label: string, options: RigOptions): Promise<Rig> {
  const fx = await makeFixture(label);
  fixtures.push(fx);
  const calls: AgentRequest<unknown>[] = [];
  const queue = [...options.replies];
  const state = { compactCalls: 0 };
  const runner: AgentRunner = {
    async run<T>(req: AgentRequest<T>): Promise<AgentResult<T>> {
      calls.push(req as AgentRequest<unknown>);
      if (options.tokens !== undefined) req.onAttempt?.({ endTokens: options.tokens(calls.length) } as never);
      const reply = queue.shift();
      if (reply === undefined) throw new Error(`no reply queued for call ${calls.length}`);
      return reply(req as AgentRequest<unknown>) as AgentResult<T>;
    },
    ...(options.compact === 'none' || options.compact === undefined
      ? {}
      : {
          async compact() {
            state.compactCalls += 1;
            return options.compact === 'ok' ? { kind: 'ok' as const } : { kind: 'unavailable' as const, message: 'no compaction' };
          },
        }),
  };
  const config: FactoryConfig = {
    ...factoryConfig(fx),
    slack: { channels: { C0123ABCD: 'fake' }, triggers: [] },
    overseer: { enabled: true, compactTokens: options.compactTokens ?? 200_000, journalChars: options.journalChars ?? 20_000 },
  };
  const notified: string[] = [];
  const logs: string[] = [];
  const make = (newSessionId?: () => string): ReturnType<typeof createOverseer> =>
    createOverseer({
      factory: config,
      channel: fx.channel,
      cwd: fx.root,
      contextFor: (name) => (name === 'fake' ? { project: fakeProject(), agents: runner, tasks: fx.tasks } : undefined),
      notify: async (text) => void notified.push(text),
      ...(newSessionId !== undefined ? { newSessionId } : {}),
      log: (l) => logs.push(l),
    });
  return {
    fx,
    calls,
    runner,
    get compactCalls() {
      return state.compactCalls;
    },
    overseer: make(),
    notified,
    logs,
    config,
    make,
  };
}

const answer =
  (out: OverseerOutput): Reply =>
  () =>
    okResult(out);
const wrapUp: Reply = () => okResult({ noted: 'journal updated' });
const names = (req: AgentRequest<unknown>): string[] => (req.tools ?? []).map((t) => t.name);
const overseerCalls = (r: Rig): AgentRequest<unknown>[] => r.calls.filter((c) => !c.prompt.includes('near its limit'));

describe('overseer — its session and tools (FAC-47)', () => {
  it('runs on the configured overseer model, resumes only after the first turn, and has read tools, the log, the journal and no way to stop the factory', async () => {
    const r = await rig('overseer-tools', { replies: [answer(output()), answer(output())] });
    r.overseer.handle(event());
    r.overseer.handle(event({ taskId: 'FAC-2' }));
    await r.overseer.idle();
    assert.equal(r.calls.length, 2);
    const [first, second] = r.calls;
    assert.equal(first!.model, stepModel(r.config, 'overseer'));
    assert.equal(first!.model, 'sonnet');
    assert.equal(first!.step, 'overseer');
    assert.equal(first!.session?.resume, false);
    assert.equal(second!.session?.resume, true);
    assert.equal(second!.session?.id, first!.session?.id);
    assert.deepEqual([...names(first!)].sort(), [...OVERSEER_CONTROLLER_TOOLS, 'read_factory_log', 'journal'].sort());
    for (const banned of ['shutdown_factory', 'update_task', 'resume_task', 'stop_task', 'close_task', 'reopen_task', 'import_github_issue', 'review_pull_request', 'archive_feedback', 'file_task', 'github']) {
      assert.ok(!names(first!).includes(banned), banned);
    }
    assert.equal(first!.access, 'read');
    assert.deepEqual(first!.readRoots, [r.config.home]);
  });

  it('read_factory_log with errors_only returns only the error lines; the journal tool reads and appends', async () => {
    let tools: AgentRequest<unknown>['tools'];
    const r = await rig('overseer-log', {
      replies: [
        (req) => {
          tools = req.tools;
          return okResult(output());
        },
      ],
    });
    await mkdir(dirname(logFilePath(r.config.home)), { recursive: true });
    await writeFile(logFilePath(r.config.home), '2026-12-22T10:00:00Z started\n2026-12-22T10:00:01Z ERROR task run failed: boom\n2026-12-22T10:00:02Z mention x\n');
    r.overseer.handle(event());
    await r.overseer.idle();
    const get = (name: string) => tools!.find((t) => t.name === name)!;
    const errors = await get('read_factory_log').handler({ errors_only: true }, {});
    assert.equal(errors.content[0]!.type === 'text' && errors.content[0]!.text, '2026-12-22T10:00:01Z ERROR task run failed: boom');
    const all = await get('read_factory_log').handler({}, {});
    assert.ok(all.content[0]!.type === 'text' && all.content[0]!.text.includes('started'));
    await get('journal').handler({ action: 'append', text: 'a theme' }, {});
    const read = await get('journal').handler({ action: 'read' }, {});
    assert.ok(read.content[0]!.type === 'text' && read.content[0]!.text.includes('a theme'));
  });
});

describe('overseer — what it does with a failure (FAC-47)', () => {
  it('none: posts the explanation and the next step in the thread, files nothing', async () => {
    const r = await rig('overseer-none', { replies: [answer(output({ expected: true, explanation: 'A task for another project.', next: 'Nothing to do.' }))] });
    r.overseer.handle(event());
    await r.overseer.idle();
    assert.deepEqual(postTexts(r.fx), ['Overseer — FAC-1 aborted at gates: A task for another project.\nNext: Nothing to do.']);
    assert.deepEqual(await r.fx.tasks.list(), []);
  });

  it('file: files a fix task once per failed run, names it in the post, never starts it', async () => {
    const fix = { title: 'Fix the flaky gate', type: 'bug' as const, description: 'Change gates.ts.', project: 'fake' };
    const r = await rig('overseer-file', { replies: [answer(output({ action: 'file', fix })), answer(output({ action: 'file', fix }))] });
    r.overseer.handle(event());
    await r.overseer.idle();
    const tasks = await r.fx.tasks.list();
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0]!.source, 'overseer:FAC-1/2');
    assert.equal(tasks[0]!.status, 'new');
    assert.equal(tasks[0]!.title, 'Fix the flaky gate');
    const posts = r.fx.channel.posts;
    assert.ok(posts[0]!.text.startsWith('Filed FAC-1 (bug): Fix the flaky gate') || posts[0]!.text.startsWith('Filed FAC-1 ('), posts[0]!.text);
    assert.deepEqual(posts[0]!.buttons?.map((b) => b.label), ['Suspend', 'Remove', 'OK']);
    assert.ok(posts[1]!.text.includes('Fix filed as FAC-1 (not started).'), posts[1]!.text);
    r.overseer.handle(event());
    await r.overseer.idle();
    assert.equal((await r.fx.tasks.list()).length, 1);
    assert.ok(postTexts(r.fx)[2]!.includes('already filed'));
  });

  it('ask: posts the question and the proposed fix, files nothing', async () => {
    const fix = { title: 'Change the retry', type: 'bug' as const, description: 'd', project: 'fake' };
    const r = await rig('overseer-ask', { replies: [answer(output({ action: 'ask', question: 'Should retries be raised?', fix }))] });
    r.overseer.handle(event());
    await r.overseer.idle();
    const text = postTexts(r.fx)[0]!;
    assert.ok(text.includes('Should retries be raised?'));
    assert.ok(text.includes('Proposed fix: Change the retry — reply mentioning me to have it filed'));
    assert.deepEqual(await r.fx.tasks.list(), []);
  });

  it('file with a project the factory does not have becomes a question', async () => {
    const fix = { title: 'Fix', type: 'bug' as const, description: 'd', project: 'nowhere' };
    const r = await rig('overseer-unknown-project', { replies: [answer(output({ action: 'file', fix }))] });
    r.overseer.handle(event());
    await r.overseer.idle();
    assert.deepEqual(await r.fx.tasks.list(), []);
    assert.ok(postTexts(r.fx)[0]!.includes('Proposed fix: Fix'));
  });

  it('a suggestion goes to the notify channel, else into the post', async () => {
    const r = await rig('overseer-suggestion', { replies: [answer(output({ suggestion: 'Retry flaky gates.' }))] });
    r.overseer.handle(event());
    await r.overseer.idle();
    assert.deepEqual(r.notified, [`Overseer suggestion — FAC-1 (aborted at gates, thread ${slackMessageLink(THREAD.channel, THREAD.threadTs)}): Retry flaky gates.`]);
    assert.ok(!postTexts(r.fx)[0]!.includes('Retry flaky gates.'));
    const r2 = await rig('overseer-suggestion-thread', { replies: [answer(output({ suggestion: 'Retry flaky gates.' }))] });
    const bare = createOverseer({ factory: r2.config, channel: r2.fx.channel, cwd: r2.fx.root, contextFor: () => ({ project: fakeProject(), agents: r2.runner, tasks: r2.fx.tasks }), log: () => {} });
    bare.handle(event());
    await bare.idle();
    assert.ok(postTexts(r2.fx)[0]!.includes('Suggestion: Retry flaky gates.'));
  });

  it('the suggestion is still posted without a broken link or without a task key (FAC-55)', async () => {
    const r = await rig('overseer-suggestion-nothread', { replies: [answer(output({ suggestion: 'Retry.' }))] });
    r.overseer.handle(event({ thread: { channel: 'C1', threadTs: '' } }));
    await r.overseer.idle();
    assert.deepEqual(r.notified, ['Overseer suggestion — FAC-1 (aborted at gates): Retry.']);
    const r2 = await rig('overseer-suggestion-nokey', { replies: [answer(output({ suggestion: 'Retry.' }))] });
    r2.overseer.handle(event({ taskId: '', thread: { channel: 'C1', threadTs: '' } }));
    await r2.overseer.idle();
    assert.equal(r2.notified.length, 1);
    assert.ok(!r2.notified[0]!.includes('slack.com') && !r2.notified[0]!.includes('FAC-1'), r2.notified[0]);
  });

  it('taskReference leaves out what is unknown (FAC-55)', () => {
    const e = event();
    assert.equal(taskReference(e), `FAC-1 (aborted at gates, thread ${slackMessageLink(THREAD.channel, THREAD.threadTs)})`);
    assert.equal(taskReference({ ...e, thread: { channel: '', threadTs: '' } }), 'FAC-1 (aborted at gates)');
    assert.equal(taskReference({ ...e, taskId: ' ', thread: { channel: 'C1', threadTs: 'x' }, ending: undefined as unknown as JobFailedEvent['ending'] }), '');
  });

  it('a failed call posts that it could not diagnose and keeps going; an unknown project is skipped', async () => {
    const r = await rig('overseer-fail', { replies: [() => ({ kind: 'abort', reason: 'no idea' }), answer(output())] });
    r.overseer.handle(event({ project: 'other' }));
    r.overseer.handle(event());
    r.overseer.handle(event({ taskId: 'FAC-2' }));
    await r.overseer.idle();
    const posts = postTexts(r.fx);
    assert.equal(posts.length, 2);
    assert.ok(posts[0]!.startsWith('Overseer could not diagnose FAC-1: '));
    assert.ok(posts[1]!.startsWith('Overseer — FAC-2'));
    assert.ok(r.logs.some((l) => l.includes('no project other')));
    // The first call never succeeded, so the retry starts a new session.
    assert.equal(r.calls[1]!.session?.resume, false);
  });
});

describe('overseer — the journal (FAC-47)', () => {
  it('appends a note after each incident; a restart starts a new session whose first prompt holds the saved journal', async () => {
    const r = await rig('overseer-journal', { replies: [answer(output({ journal: 'gates fail on slow CI' })), answer(output())] });
    r.overseer.handle(event());
    await r.overseer.idle();
    const saved = await readFile(overseerJournalPath(r.config.home), 'utf8');
    assert.match(saved, /FAC-1 aborted: gates fail on slow CI/);
    assert.ok(!r.calls[0]!.prompt.includes('gates fail on slow CI'));

    const restarted = r.make();
    restarted.handle(event({ taskId: 'FAC-2' }));
    await restarted.idle();
    const second = r.calls[1]!;
    assert.notEqual(second.session?.id, r.calls[0]!.session?.id);
    assert.equal(second.session?.resume, false);
    assert.ok(second.prompt.includes('gates fail on slow CI'));
  });

  it('a journal past its limit is summarized with haiku and stays under the limit', async () => {
    const summaries: AgentRequest<unknown>[] = [];
    const summarize: Reply = (req) => {
      summaries.push(req);
      return okResult({ summary: '- themes: slow CI' });
    };
    const r = await rig('overseer-journal-long', { journalChars: 2000, replies: [answer(output({ journal: 'x'.repeat(2500) })), summarize] });
    r.overseer.handle(event());
    await r.overseer.idle();
    assert.equal(summaries.length, 1);
    assert.equal(summaries[0]!.model, JOURNAL_SUMMARY_MODEL);
    assert.equal(summaries[0]!.model, 'haiku');
    assert.equal(summaries[0]!.access, 'none');
    assert.equal(summaries[0]!.session, undefined);
    const saved = await readFile(overseerJournalPath(r.config.home), 'utf8');
    assert.ok(saved.length <= 2000);
    assert.ok(saved.includes('themes: slow CI'));
  });
});

describe('overseer — compaction (FAC-47)', () => {
  const nearLimit = Math.ceil(COMPACT_AT * 20_000) + 1;

  it('near the threshold it is told to update its journal, the session compacts, and the next prompt carries the journal', async () => {
    const r = await rig('overseer-compact', {
      compact: 'ok',
      tokens: (n) => (n === 1 ? nearLimit : 1000),
      compactTokens: 20_000,
      replies: [answer(output({ journal: 'first note' })), wrapUp, answer(output())],
    });
    r.overseer.handle(event());
    r.overseer.handle(event({ taskId: 'FAC-2' }));
    await r.overseer.idle();
    assert.equal(r.calls.length, 3);
    assert.ok(r.calls[1]!.prompt.includes('journal'));
    assert.ok(r.calls[1]!.prompt.includes('near its limit'));
    assert.equal(r.calls[1]!.session?.resume, true);
    assert.equal(r.compactCalls, 1);
    const third = r.calls[2]!;
    assert.equal(third.session?.id, r.calls[0]!.session?.id);
    assert.equal(third.session?.resume, true);
    assert.ok(third.prompt.includes('first note'), 'the journal is read back after the compaction');
  });

  for (const compact of ['none', 'unavailable'] as const) {
    it(`when compaction is ${compact}, the session restarts and the journal goes into the first prompt`, async () => {
      const r = await rig(`overseer-restart-${compact}`, {
        compact,
        tokens: (n) => (n === 1 ? nearLimit : 1000),
        compactTokens: 20_000,
        replies: [answer(output({ journal: 'first note' })), wrapUp, answer(output())],
      });
      r.overseer.handle(event());
      r.overseer.handle(event({ taskId: 'FAC-2' }));
      await r.overseer.idle();
      assert.equal(r.compactCalls, compact === 'none' ? 0 : 1);
      const third = r.calls[2]!;
      assert.notEqual(third.session?.id, r.calls[0]!.session?.id);
      assert.equal(third.session?.resume, false);
      assert.ok(third.prompt.includes('first note'));
      assert.ok(r.logs.some((l) => l.includes('session restarted')));
    });
  }

  it('below the threshold nothing is compacted', async () => {
    const r = await rig('overseer-below', { compact: 'ok', tokens: () => 1000, compactTokens: 20_000, replies: [answer(output())] });
    r.overseer.handle(event());
    await r.overseer.idle();
    assert.equal(r.calls.length, 1);
    assert.equal(r.compactCalls, 0);
    assert.equal(overseerCalls(r).length, 1);
  });
});
