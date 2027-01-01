import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { closedMessage, createSessionManager, launchMessage, RESUMED_MESSAGE, SESSION_IDLE_MS } from '../../src/session/manager.js';
import type { SessionManager } from '../../src/session/manager.js';
import { readSessionRecords, writeSessionRecord } from '../../src/session/store.js';
import { clearShutdown, readShutdown, writeShutdown } from '../../src/work/order.js';
import { SHUTDOWN_CANCELLED_MESSAGE, SHUTDOWN_MESSAGE } from '../../src/pipeline/shutdown.js';
import { STATUS_REACTIONS } from '../../src/channel/status.js';
import type { Channel } from '../../src/channel/channel.js';
import { dataBlocks, factoryConfig, fakeProject, makeFixture, okResult, postTexts, scriptedAgents, THREAD, TS2, TS3 } from '../fixture.js';
import type { AnyAgentRequest, Fixture, ScriptedAgents } from '../fixture.js';
import { FakeTimers, deferred } from '../watch/fakes.js';

const fixtures: Fixture[] = [];
after(async () => {
  for (const fx of fixtures) await fx.cleanup();
});

interface Rig {
  fx: Fixture;
  agents: ScriptedAgents;
  timers: FakeTimers;
  manager: SessionManager;
  shutdowns: number;
  reactions: { op: 'add' | 'remove'; ts: string; name: string }[];
  failReactions: { on: boolean };
  statuses: string[];
}

async function rig(label: string, logs: string[] = []): Promise<Rig> {
  const fx = await makeFixture(label);
  fixtures.push(fx);
  const agents = scriptedAgents();
  const timers = new FakeTimers();
  const reactions: Rig['reactions'] = [];
  const failReactions = { on: false };
  const statuses: string[] = [];
  const channel: Channel = {
    addReaction: async (_t, ts, name) => {
      if (failReactions.on) throw new Error('boom add');
      reactions.push({ op: 'add', ts, name });
    },
    removeReaction: async (_t, ts, name) => {
      if (failReactions.on) throw new Error('boom remove');
      reactions.push({ op: 'remove', ts, name });
    },
    readThread: (t) => fx.channel.readThread(t),
    post: (t, text, o) => fx.channel.post(t, text, o),
    postFiles: (t, text, files, o) => fx.channel.postFiles(t, text, files, o),
    setStatus: async (t, s) => {
      statuses.push(s);
    },
    userName: async (id) => ({ U1: 'Ann', U2: 'Bob' })[id] ?? id,
  };
  const state = { shutdowns: 0 };
  const manager = createSessionManager({
    factory: factoryConfig(fx),
    channel,
    contextFor: () => ({ project: fakeProject(), agents, tasks: fx.tasks }),
    timers,
    cwd: fx.root,
    shutdown: async () => {
      state.shutdowns += 1;
    },
    log: (line) => logs.push(line),
  });
  return {
    fx,
    reactions,
    failReactions,
    agents,
    timers,
    manager,
    statuses,
    get shutdowns() {
      return state.shutdowns;
    },
  };
}

async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
}

const answer = (reply: string, close = false) => okResult({ reply, close });
const launchInput = (text = 'start an interactive session') => ({ thread: THREAD, model: 'sonnet', requestedBy: 'U1', firstMessage: { ts: THREAD.threadTs, user: 'U1', text } });

describe('interactive sessions — launch (FAC-3)', () => {
  it('a turn whose agent calls file_task files the task and lists it in the reply (FAC-62)', async () => {
    const r = await rig('session-file-task');
    r.agents.queue('session', async (req) => {
      const tool = (req as AnyAgentRequest).tools?.find((t) => t.name === 'file_task');
      assert.ok(tool);
      await tool.handler({ title: 'Docs fix', type: 'feature', description: 'Fix the docs' }, {});
      return answer('Filed it.');
    });
    await r.manager.launch(launchInput());
    await r.manager.idle();
    const tasks = await r.fx.tasks.list();
    assert.equal(tasks.length, 1);
    assert.match(postTexts(r.fx).join('\n'), new RegExp(`- Filed ${tasks[0]!.id}: Docs fix`));
  });

  it('posts a first message with the three ways to close it, saves the record, refuses a second launch', async () => {
    const r = await rig('session-launch');
    r.agents.queue('session', answer('Ready.'));
    assert.equal(await r.manager.launch(launchInput()), true);
    await r.manager.idle();
    const first = postTexts(r.fx)[0]!;
    assert.equal(first, launchMessage('sonnet'));
    assert.match(first, /asks to shut it down|asks? to shut it down/);
    assert.match(first, /30 minutes/);
    assert.match(first, /:octagonal_sign:/);
    assert.deepEqual(postTexts(r.fx).slice(1), ['Ready.']);
    assert.equal((await readSessionRecords(r.fx.home)).length, 1);
    assert.equal(r.manager.owns(THREAD), true);
    assert.equal(await r.manager.launch(launchInput()), false);
  });

  it('runs the agent with the requested model, write access, resume only after the first turn, and the factory tools', async () => {
    const r = await rig('session-model');
    r.agents.queue('session', answer('one'), answer('two'));
    await r.manager.launch({ ...launchInput(), model: 'opus' });
    await r.manager.idle();
    r.manager.relay({ thread: THREAD, ts: TS2, user: 'U2', text: 'more' });
    await r.manager.idle();
    const [first, second] = r.agents.callsTo('session') as [AnyAgentRequest, AnyAgentRequest];
    assert.equal(first.model, 'opus');
    assert.equal(first.access, 'write');
    assert.equal(first.session?.resume, false);
    assert.equal(second.session?.resume, true);
    assert.equal(second.session?.id, first.session?.id);
    const names = (first.tools ?? []).map((t) => t.name);
    for (const n of ['get_task', 'list_tasks', 'update_task', 'resume_task', 'stop_task', 'close_task', 'reopen_task', 'import_github_issue', 'shutdown_factory', 'list_sessions', 'terminate_session', 'request_update', 'file_task', 'push_branch', 'open_pull_request']) {
      assert.ok(names.includes(n), n);
    }
    assert.doesNotMatch(first.system, /slash command(?!s)/i.source === '' ? /x^/ : /\/[a-z]+ command/);
  });
});

describe('interactive sessions — relay (FAC-3)', () => {
  it('sends messages of any user with their names and posts the reply in the thread; a duplicate ts runs once', async () => {
    const r = await rig('session-relay');
    r.agents.queue('session', answer('hello'), answer('both seen'));
    await r.manager.launch(launchInput());
    await r.manager.idle();
    r.manager.relay({ thread: THREAD, ts: TS2, user: 'U2', text: 'check the disk' });
    r.manager.relay({ thread: THREAD, ts: TS2, user: 'U2', text: 'check the disk' });
    await r.manager.idle();
    assert.equal(r.agents.callsTo('session').length, 2);
    const block = JSON.parse(dataBlocks(r.agents.callsTo('session')[1]!.prompt, 'messages')[0]!) as { name: string; text: string }[];
    assert.deepEqual(block.map((m) => [m.name, m.text]), [['Bob', 'check the disk']]);
    assert.equal(postTexts(r.fx).at(-1), 'both seen');
    const firstBlock = JSON.parse(dataBlocks(r.agents.callsTo('session')[0]!.prompt, 'messages')[0]!) as { name: string }[];
    assert.equal(firstBlock[0]!.name, 'Ann');
  });

  it('batches the messages that arrive during a turn into the next one', async () => {
    const r = await rig('session-batch');
    const gate = deferred<void>();
    const started = deferred<void>();
    r.agents.queue(
      'session',
      async () => {
        started.resolve();
        await gate.promise;
        return answer('first');
      },
      answer('second'),
    );
    await r.manager.launch(launchInput());
    await started.promise;
    r.manager.relay({ thread: THREAD, ts: TS2, user: 'U1', text: 'a' });
    r.manager.relay({ thread: THREAD, ts: TS3, user: 'U2', text: 'b' });
    gate.resolve();
    await r.manager.idle();
    const calls = r.agents.callsTo('session');
    assert.equal(calls.length, 2);
    const batch = JSON.parse(dataBlocks(calls[1]!.prompt, 'messages')[0]!) as { text: string }[];
    assert.deepEqual(batch.map((m) => m.text), ['a', 'b']);
  });

  it('posts the failure and stays open when a turn fails', async () => {
    const r = await rig('session-fail');
    r.agents.queue('session', { kind: 'error', message: 'boom' } as never);
    await r.manager.launch(launchInput());
    await r.manager.idle();
    assert.ok(postTexts(r.fx).some((t) => t.startsWith('Session turn failed:')));
    assert.equal(r.manager.owns(THREAD), true);
  });

  it('answers a pending shutdown question first: a yes from the asker shuts down, anything else cancels', async () => {
    const r = await rig('session-shutdown');
    r.agents.queue('session', answer('hi'), answer('ok'));
    await r.manager.launch(launchInput());
    await r.manager.idle();
    await writeShutdown(r.fx.home, THREAD, { requestedBy: 'U1', askedAt: 'now' });
    r.manager.relay({ thread: THREAD, ts: TS2, user: 'U1', text: '<@UBOT> yes' });
    await r.manager.idle();
    assert.equal(r.shutdowns, 1);
    assert.ok(postTexts(r.fx).includes(SHUTDOWN_MESSAGE));
    assert.equal(r.agents.callsTo('session').length, 1);
    await writeShutdown(r.fx.home, THREAD, { requestedBy: 'U1', askedAt: 'now' });
    r.manager.relay({ thread: THREAD, ts: TS3, user: 'U2', text: 'no thanks' });
    await r.manager.idle();
    assert.ok(postTexts(r.fx).includes(SHUTDOWN_CANCELLED_MESSAGE));
    assert.equal(await readShutdown(r.fx.home, THREAD), undefined);
    assert.equal(r.agents.callsTo('session').length, 2);
    await clearShutdown(r.fx.home, THREAD);
  });
});

describe('interactive sessions — closing (FAC-3)', () => {
  async function assertClosed(r: Rig, text: string): Promise<void> {
    assert.ok(postTexts(r.fx).includes(text), `posted ${text}`);
    assert.equal(r.manager.owns(THREAD), false);
    const before = postTexts(r.fx).length;
    const calls = r.agents.callsTo('session').length;
    r.manager.relay({ thread: THREAD, ts: '1734251999.000001', user: 'U1', text: 'anyone?' });
    await r.manager.idle();
    assert.equal(postTexts(r.fx).length, before);
    assert.equal(r.agents.callsTo('session').length, calls);
    assert.deepEqual(await readdir(join(r.fx.home, 'sessions')), []);
  }

  it('closes when the agent says someone asked for it', async () => {
    const r = await rig('session-close-asked');
    r.agents.queue('session', answer('Bye.', true));
    await r.manager.launch(launchInput('please shut the session down'));
    await r.manager.idle();
    await assertClosed(r, closedMessage('asked', 'Ann'));
  });

  it('closes after 30 minutes without messages; a message at 29 minutes starts the time again', async () => {
    const r = await rig('session-close-idle');
    r.agents.queue('session', answer('a'), answer('b'));
    await r.manager.launch(launchInput());
    await r.manager.idle();
    r.timers.advance(SESSION_IDLE_MS - 60_000);
    r.manager.relay({ thread: THREAD, ts: TS2, user: 'U1', text: 'still here' });
    await r.manager.idle();
    r.timers.advance(SESSION_IDLE_MS - 60_000);
    await r.manager.idle();
    assert.equal(r.manager.owns(THREAD), true);
    r.timers.advance(60_000);
    await r.manager.idle();
    await until(() => !r.manager.owns(THREAD) && postTexts(r.fx).includes(closedMessage('idle')));
    await assertClosed(r, closedMessage('idle'));
  });

  it('closes on a stop-sign reaction on the top-level message only', async () => {
    const r = await rig('session-close-stop');
    r.agents.queue('session', answer('a'));
    await r.manager.launch(launchInput());
    await r.manager.idle();
    r.manager.reaction({ channel: THREAD.channel, itemTs: THREAD.threadTs, user: 'U2', reaction: 'thumbsup' });
    r.manager.reaction({ channel: THREAD.channel, itemTs: TS2, user: 'U2', reaction: 'octagonal_sign' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(r.manager.owns(THREAD), true);
    r.manager.reaction({ channel: THREAD.channel, itemTs: THREAD.threadTs, user: 'U2', reaction: 'octagonal_sign' });
    await until(() => postTexts(r.fx).includes(closedMessage('stop-sign', 'Bob')));
    await assertClosed(r, closedMessage('stop-sign', 'Bob'));
    assert.deepEqual(r.statuses, ['conversing', 'done']);
  });

  it('shows the speech bubble while open and the checkmark once closed (FAC-6)', async () => {
    const r = await rig('session-status');
    r.agents.queue('session', answer('a'));
    await r.manager.launch(launchInput());
    await r.manager.idle();
    assert.deepEqual(r.statuses, ['conversing']);
    await r.manager.close(THREAD, 'idle');
    assert.deepEqual(r.statuses, ['conversing', 'done']);
    assert.equal(STATUS_REACTIONS.conversing, 'speech_balloon');
    assert.equal(STATUS_REACTIONS.done, 'white_check_mark');
  });
});

describe('interactive sessions — restart (FAC-3)', () => {
  const record = (lastActivityAt: string, pending: { ts: string; user: string; name: string; text: string }[] = []) => ({
    thread: THREAD,
    project: 'fake',
    model: 'sonnet',
    sdkSessionId: 'sdk-1',
    startedBy: 'U1',
    startedAt: new Date(0).toISOString(),
    lastActivityAt,
    turns: 2,
    pending,
  });

  it('closes a saved session that was quiet for more than 30 minutes', async () => {
    const r = await rig('session-restore-stale');
    await writeSessionRecord(r.fx.home, record(new Date(0).toISOString()));
    r.timers.time = SESSION_IDLE_MS + 1;
    await r.manager.restore();
    assert.ok(postTexts(r.fx).includes(closedMessage('idle')));
    assert.equal(r.manager.owns(THREAD), false);
  });

  it('resumes a fresh saved session and runs its pending messages in the same SDK session', async () => {
    const r = await rig('session-restore-fresh');
    await writeSessionRecord(r.fx.home, record(new Date(0).toISOString(), [{ ts: TS2, user: 'U2', name: 'U2', text: 'left over' }]));
    r.timers.time = 10 * 60_000;
    r.agents.queue('session', answer('back'));
    await r.manager.restore();
    await r.manager.idle();
    assert.ok(postTexts(r.fx).includes(RESUMED_MESSAGE));
    const call = r.agents.callsTo('session')[0]!;
    assert.deepEqual(call.session, { id: 'sdk-1', resume: true });
    assert.equal(r.manager.owns(THREAD), true);
  });

  it('suspend keeps the record on disk and stops owning the thread', async () => {
    const r = await rig('session-suspend');
    r.agents.queue('session', answer('a'));
    await r.manager.launch(launchInput());
    await r.manager.suspend();
    assert.equal(r.manager.owns(THREAD), false);
    assert.equal((await readSessionRecords(r.fx.home)).length, 1);
    assert.equal(r.timers.pending, 0);
  });
});

describe('interactive sessions — list and terminate (FAC-5)', () => {
  it('lists the open session with thread, model, last activity, turns and pending', async () => {
    const r = await rig('session-list');
    assert.deepEqual(r.manager.list(), []);
    r.agents.queue('session', answer('hello'));
    await r.manager.launch(launchInput());
    await r.manager.idle();
    r.timers.time = 5 * 60_000;
    const gate = deferred<void>();
    r.agents.queue('session', async () => {
      await gate.promise;
      return answer('later');
    });
    r.manager.relay({ thread: THREAD, ts: TS2, user: 'U2', text: 'more' });
    r.manager.relay({ thread: THREAD, ts: TS3, user: 'U2', text: 'and more' });
    const [s] = r.manager.list();
    assert.deepEqual(s!.thread, THREAD);
    assert.equal(s!.model, 'sonnet');
    assert.equal(s!.startedBy, 'U1');
    assert.equal(s!.turns, 1);
    assert.equal(s!.busy, true);
    assert.equal(r.manager.list().length, 1);
    gate.resolve();
    await r.manager.idle();
    const [after] = r.manager.list();
    assert.equal(after!.lastActivityAt, new Date(5 * 60_000).toISOString());
    assert.equal(after!.busy, false);
    assert.equal(after!.pending, 0);
  });

  it('terminate closes the session, posts the ended message and stops relaying', async () => {
    const r = await rig('session-terminate');
    r.agents.queue('session', answer('hello'));
    await r.manager.launch(launchInput());
    await r.manager.idle();
    assert.equal(await r.manager.terminate(THREAD, 'Ann'), true);
    assert.deepEqual(r.manager.list(), []);
    assert.equal(postTexts(r.fx).at(-1), closedMessage('terminated', 'Ann'));
    assert.equal(postTexts(r.fx).at(-1), 'Interactive session ended: terminated by Ann');
    assert.equal(r.manager.owns(THREAD), false);
    const calls = r.agents.callsTo('session').length;
    r.manager.relay({ thread: THREAD, ts: '1734251999.000001', user: 'U1', text: 'anyone?' });
    await r.manager.idle();
    assert.equal(r.agents.callsTo('session').length, calls);
    assert.deepEqual(await readdir(join(r.fx.home, 'sessions')), []);
  });

  it('terminate with a turn in flight returns at once; the ended post follows the turn reply', async () => {
    const r = await rig('session-terminate-busy');
    const gate = deferred<void>();
    const started = deferred<void>();
    r.agents.queue('session', async () => {
      started.resolve();
      await gate.promise;
      return answer('the reply');
    });
    await r.manager.launch(launchInput());
    await started.promise;
    assert.equal(await r.manager.terminate(THREAD, 'Ann'), true);
    assert.equal(r.manager.owns(THREAD), false);
    assert.ok(!postTexts(r.fx).includes(closedMessage('terminated', 'Ann')));
    gate.resolve();
    await r.manager.idle();
    await until(() => postTexts(r.fx).includes(closedMessage('terminated', 'Ann')));
    const texts = postTexts(r.fx);
    assert.ok(texts.indexOf('the reply') >= 0 && texts.indexOf('the reply') < texts.indexOf(closedMessage('terminated', 'Ann')));
  });

  it('terminate on a thread with no open session returns false and posts nothing', async () => {
    const r = await rig('session-terminate-none');
    assert.equal(await r.manager.terminate(THREAD, 'Ann'), false);
    assert.deepEqual(postTexts(r.fx), []);
  });
});

describe('interactive sessions — thinking reaction (FAC-7)', () => {
  const brain = (r: Rig) => r.reactions.map((x) => `${x.op} ${x.name} ${x.ts}`);

  it('adds :brain: to the relayed message, not the top-level one, and removes it after the reply', async () => {
    const r = await rig('think-basic');
    const gate = deferred<void>();
    const started = deferred<void>();
    r.agents.queue('session', answer('hello'), async () => {
      started.resolve();
      await gate.promise;
      return answer('second');
    });
    await r.manager.launch(launchInput());
    await r.manager.idle();
    assert.deepEqual(brain(r), [`add brain ${THREAD.threadTs}`, `remove brain ${THREAD.threadTs}`]);
    r.reactions.length = 0;
    r.manager.relay({ thread: THREAD, ts: TS2, user: 'U2', text: 'more' });
    r.manager.relay({ thread: THREAD, ts: TS2, user: 'U2', text: 'more' });
    await started.promise;
    assert.deepEqual(brain(r), [`add brain ${TS2}`]);
    gate.resolve();
    await r.manager.idle();
    assert.deepEqual(brain(r), [`add brain ${TS2}`, `remove brain ${TS2}`]);
    assert.equal(postTexts(r.fx).at(-1), 'second');
  });

  it('removes the reaction of every batched message after the single reply', async () => {
    const r = await rig('think-batch');
    const gate = deferred<void>();
    const started = deferred<void>();
    r.agents.queue('session', async () => {
      started.resolve();
      await gate.promise;
      return answer('first');
    }, answer('both'));
    await r.manager.launch(launchInput());
    await started.promise;
    r.manager.relay({ thread: THREAD, ts: TS2, user: 'U1', text: 'a' });
    r.manager.relay({ thread: THREAD, ts: TS3, user: 'U2', text: 'b' });
    gate.resolve();
    await r.manager.idle();
    const ops = brain(r);
    assert.deepEqual(ops.slice(-2).sort(), [`remove brain ${TS2}`, `remove brain ${TS3}`]);
    assert.equal(ops.filter((o) => o.startsWith('add')).length, 3);
    assert.equal(ops.filter((o) => o.startsWith('remove')).length, 3);
  });

  it('removes it when the turn fails', async () => {
    const r = await rig('think-fail');
    r.agents.queue('session', { kind: 'abort', reason: 'nope' } as never);
    await r.manager.launch(launchInput());
    await r.manager.idle();
    assert.deepEqual(brain(r), [`add brain ${THREAD.threadTs}`, `remove brain ${THREAD.threadTs}`]);
  });

  it('removes it on close: true', async () => {
    const r = await rig('think-close');
    r.agents.queue('session', answer('bye', true));
    await r.manager.launch(launchInput());
    await r.manager.idle();
    await until(() => r.reactions.length >= 2);
    assert.deepEqual(brain(r), [`add brain ${THREAD.threadTs}`, `remove brain ${THREAD.threadTs}`]);
  });

  it('removes it for a pending message when the session closes', async () => {
    const r = await rig('think-stop');
    const gate = deferred<void>();
    const started = deferred<void>();
    r.agents.queue('session', async () => {
      started.resolve();
      await gate.promise;
      return answer('x');
    });
    await r.manager.launch(launchInput());
    await started.promise;
    r.manager.relay({ thread: THREAD, ts: TS2, user: 'U1', text: 'later' });
    const closing = r.manager.close(THREAD, 'stop-sign', 'Bob');
    gate.resolve();
    await closing;
    assert.ok(brain(r).includes(`remove brain ${TS2}`));
  });

  it('removes it on suspend', async () => {
    const r = await rig('think-suspend');
    const gate = deferred<void>();
    const started = deferred<void>();
    r.agents.queue('session', async () => {
      started.resolve();
      await gate.promise;
      return answer('x');
    });
    await r.manager.launch(launchInput());
    await started.promise;
    const suspended = r.manager.suspend();
    gate.resolve();
    await suspended;
    assert.deepEqual(brain(r), [`add brain ${THREAD.threadTs}`, `remove brain ${THREAD.threadTs}`]);
  });

  it('logs and carries on when adding or removing fails', async () => {
    const logs: string[] = [];
    const r = await rig('think-errors', logs);
    r.failReactions.on = true;
    r.agents.queue('session', answer('still works'));
    await r.manager.launch(launchInput());
    await r.manager.idle();
    assert.equal(postTexts(r.fx).at(-1), 'still works');
    assert.ok(logs.some((l) => l.includes('could not add :brain:')));
    assert.ok(logs.some((l) => l.includes('could not remove :brain:')));
  });
});

describe('interactive sessions — attachments (FAC-79)', () => {
  const attach = (reply: string, attachments: { path: string; title?: string }[]) => okResult({ reply, close: false, attachments });

  it('uploads the named files with the reply through postFiles', async () => {
    const r = await rig('session-attach');
    const dir = join(r.fx.home, 'work', 'FAC-72', 'sketches', 'round-1');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, '1.png'), 'png');
    await writeFile(join(r.fx.root, 'shot.png'), 'png');
    r.agents.queue('session', attach('here', [{ path: join(dir, '1.png'), title: 'One' }, { path: 'shot.png' }]));
    await r.manager.launch(launchInput());
    await r.manager.idle();
    assert.equal(r.fx.channel.filePosts.length, 1);
    const call = r.fx.channel.filePosts[0]!;
    assert.deepEqual(call.thread, THREAD);
    assert.equal(call.text, 'here');
    assert.deepEqual(call.files.map((f) => f.title), ['One', 'shot.png']);
    assert.match(call.files[0]!.path, /1\.png$/);
    assert.match(call.files[1]!.path, /shot\.png$/);
  });

  it('posts a reply without attachments as plain text, without postFiles', async () => {
    const r = await rig('session-noattach');
    r.agents.queue('session', answer('plain'), attach('empty', []));
    await r.manager.launch(launchInput());
    await r.manager.idle();
    r.manager.relay({ thread: THREAD, ts: TS2, user: 'U1', text: 'again' });
    await r.manager.idle();
    assert.deepEqual(postTexts(r.fx).slice(-2), ['plain', 'empty']);
    assert.equal(r.fx.channel.filePosts.length, 0);
  });

  it('leaves out files that cannot be attached and notes them', async () => {
    const r = await rig('session-skip');
    const out = await mkdtemp(join(tmpdir(), 'fac79-out-'));
    try {
      await writeFile(join(out, 'x.png'), 'x');
      await mkdir(join(r.fx.root, 'adir'), { recursive: true });
      await writeFile(join(r.fx.root, 'ok.png'), 'ok');
      r.agents.queue('session', attach('mixed', [{ path: 'missing.png' }, { path: 'adir' }, { path: join(out, 'x.png') }, { path: 'ok.png' }]), attach('none', [{ path: 'missing.png' }]));
      await r.manager.launch(launchInput());
      await r.manager.idle();
      assert.equal(r.fx.channel.filePosts.length, 1);
      const call = r.fx.channel.filePosts[0]!;
      assert.equal(call.files.length, 1);
      assert.match(call.text, /- Not attached missing\.png: not found/);
      assert.match(call.text, /- Not attached adir: not a file/);
      assert.match(call.text, /x\.png: outside/);
      r.manager.relay({ thread: THREAD, ts: TS2, user: 'U1', text: 'again' });
      await r.manager.idle();
      assert.equal(r.fx.channel.filePosts.length, 1);
      assert.equal(postTexts(r.fx).at(-1), 'none\n- Not attached missing.png: not found');
    } finally {
      await rm(out, { recursive: true, force: true });
    }
  });

  it('falls back to a text post and logs when the upload fails', async () => {
    const logs: string[] = [];
    const r = await rig('session-upfail', logs);
    await writeFile(join(r.fx.root, 'ok.png'), 'ok');
    r.fx.channel.postFiles = async () => {
      throw new Error('upload boom');
    };
    r.agents.queue('session', attach('reply', [{ path: 'ok.png' }]));
    await r.manager.launch(launchInput());
    await r.manager.idle();
    assert.equal(postTexts(r.fx).at(-1), 'reply\n- Files not attached: upload boom');
    assert.ok(logs.some((l) => /upload failed/.test(l)));
  });
});
