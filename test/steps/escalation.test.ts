import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ESCALATION_LIMIT, blockerNotStartedMessage, escalate, readEscalation } from '../../src/steps/escalation.js';
import { readOrder, readQuestion } from '../../src/work/order.js';
import { createWorkDir } from '../../src/work/workdir.js';
import type { AnyAgentRequest, AgentScript, Fixture } from '../fixture.js';
import { makeFixture, newRun, okResult, scriptedAgents, writeThread } from '../fixture.js';
import type { EscalationAnswer, RunContext } from '../../src/types.js';

const fixtures: Fixture[] = [];
afterEach(async () => {
  for (const fx of fixtures.splice(0)) await fx.cleanup();
});

async function rig(label: string) {
  const fx = await makeFixture(label);
  fixtures.push(fx);
  await writeThread(fx, [{ ts: '1734251000.001200', user: 'U1', text: 'THREAD-MARKER please greet the world' }]);
  const agents = scriptedAgents();
  const ctx: RunContext = { ...(await newRun(fx)), agents };
  return { fx, agents, ctx };
}

/** A controller answer that first calls the named tools, then finishes. */
function answering(outcome: string, reply: string, calls: { tool: string; args: Record<string, unknown> }[] = []): AgentScript {
  return async (req: AnyAgentRequest) => {
    for (const call of calls) {
      const found = req.tools!.find((t) => t.name === call.tool);
      assert.ok(found, `tool ${call.tool}`);
      const result = (await found.handler(call.args, {})) as { isError?: boolean; content: { text: string }[] };
      assert.notEqual(result.isError, true, result.content[0]?.text);
    }
    return okResult({ outcome, reply });
  };
}

const end = (answer: EscalationAnswer) => {
  assert.equal(answer.kind, 'end');
  return (answer as Extract<EscalationAnswer, { kind: 'end' }>).result;
};

describe('escalation — the controller session (FAC-57)', () => {
  it('the first escalation starts a session with the thread, the log and the run; a later one continues it', async () => {
    const { fx, agents, ctx } = await rig('esc-session');
    agents.queue('escalation', answering('continue', 'Use the other file.'), answering('continue', 'Try again.'));
    const first = await escalate(ctx, 'implement', 'the criteria contradict');
    assert.deepEqual(first, { kind: 'reply', text: 'Use the other file.' });
    const [call] = agents.callsTo('escalation');
    assert.equal(call!.session?.resume, false);
    assert.equal(call!.access, 'read');
    assert.ok(call!.tools!.some((t) => t.name === 'file_blocker'));
    assert.ok(call!.tools!.some((t) => t.name === 'github'));
    assert.match(call!.prompt, /the criteria contradict/);
    assert.match(call!.prompt, /Greet the whole world/);
    assert.match(call!.prompt, /THREAD-MARKER/);
    assert.match(call!.prompt, /Run directory:/);
    assert.match(call!.prompt, /escalation 1 at implement/);
    const record = await readEscalation(fx.home, ctx.task!.id);
    assert.equal(record?.sdkSessionId, call!.session?.id);
    assert.equal(record?.turns, 1);

    await escalate(ctx, 'implement', 'still stuck');
    const second = agents.callsTo('escalation')[1]!;
    assert.equal(second.session?.id, call!.session?.id);
    assert.equal(second.session?.resume, true);
    assert.match(second.prompt, /escalated again/);
    assert.match(second.prompt, /still stuck/);
    assert.equal((await readEscalation(fx.home, ctx.task!.id))?.turns, 2);
  });

  it('abort ends the step with an abort result naming the controller', async () => {
    const { agents, ctx } = await rig('esc-abort');
    agents.queue('escalation', answering('abort', 'The person dropped it.'));
    const result = end(await escalate(ctx, 'plan', 'cannot design'));
    assert.equal(result.kind, 'abort');
    assert.match((result as { reason: string }).reason, /^controller aborted plan: The person dropped it\./);
  });

  it('a controller that fails ends the step with an abort', async () => {
    const { agents, ctx } = await rig('esc-fail');
    agents.queue('escalation', { kind: 'error', message: 'boom' });
    const result = end(await escalate(ctx, 'plan', 'stuck'));
    assert.equal(result.kind, 'abort');
    assert.match((result as { reason: string }).reason, /escalation failed at plan/);
  });

  it('relaunch halts the task with the recorded order; without a recorded run it aborts', async () => {
    const { fx, agents, ctx } = await rig('esc-relaunch');
    agents.queue(
      'escalation',
      answering('relaunch', 'Try a bigger model.', [{ tool: 'resume_task', args: { key: 'FAC-1', step: 'judge', guidance: 'Use opus.' } }]),
      answering('relaunch', 'No run recorded.'),
    );
    const result = end(await escalate(ctx, 'implement', 'too hard'));
    assert.deepEqual(result, { kind: 'stop', status: 'blocked', reason: 'halted by the controller to relaunch from judge' });
    assert.equal((await readOrder(createWorkDir(fx.home, 'FAC-1')))?.guidance, 'Use opus.');
    assert.deepEqual((await readEscalation(fx.home, 'FAC-1'))?.relaunch, { startAt: 'judge', keepResults: true });
    const none = end(await escalate(ctx, 'plan', 'again'));
    assert.equal(none.kind, 'abort');
  });

  it('blocked files the blocker, holds the task behind it and reports in Slack', async () => {
    const { fx, agents, ctx } = await rig('esc-blocked');
    agents.queue(
      'escalation',
      answering('blocked', 'Needs the auth work first.', [{ tool: 'file_blocker', args: { title: 'Add auth', type: 'feature', description: 'Auth is needed.', start: false, reason: 'needs a design call' } }]),
      answering('blocked', 'Nothing filed.'),
    );
    const result = end(await escalate(ctx, 'implement', 'needs auth'));
    assert.deepEqual(result, { kind: 'stop', status: 'blocked', reason: 'waits for FAC-2' });
    const blocker = await fx.tasks.read('FAC-2');
    assert.equal(blocker.status, 'new');
    assert.equal(blocker.auto, undefined);
    assert.equal(blocker.title, 'Add auth');
    assert.deepEqual((await fx.tasks.read('FAC-1')).after, ['FAC-2']);
    const out = fx.out.join('\n');
    assert.match(out, /FAC-1 is blocked at implement: Needs the auth work first\./);
    assert.match(out, /Filed FAC-2 \(feature\): Add auth/);
    assert.equal(end(await escalate(ctx, 'review', 'again')).kind, 'abort');
  });

  const blockerCall = (start: boolean) => [{ tool: 'file_blocker', args: { title: 'Add auth', type: 'feature', description: 'Auth is needed.', start, reason: 'routine, clear scope' } }];

  it('blocked with start: true marks the blocker auto and dispatches it', async () => {
    const { fx, agents, ctx } = await rig('esc-blocked-start');
    agents.queue('escalation', answering('blocked', 'Needs auth.', blockerCall(true)));
    const jobs: unknown[] = [];
    end(await escalate(ctx, 'implement', 'needs auth', { dispatch: (job) => (jobs.push(job), 'queued') }));
    assert.deepEqual(jobs, [{ taskId: 'FAC-2', thread: ctx.thread }]);
    const blocker = await fx.tasks.read('FAC-2');
    assert.equal(blocker.auto, true);
    assert.ok(blocker.log.some((l) => l.includes('auto: started by the controller')));
    assert.match(fx.out.join('\n'), /FAC-2 started automatically; FAC-1 waits for it/);
    assert.deepEqual((await fx.tasks.read('FAC-1')).after, ['FAC-2']);
  });

  it('blocked with start: false pings the thread naming the blocker and the blocked task', async () => {
    const { fx, agents, ctx } = await rig('esc-blocked-ping');
    agents.queue('escalation', answering('blocked', 'Needs auth.', blockerCall(false)));
    let called = 0;
    end(await escalate(ctx, 'implement', 'needs auth', { dispatch: () => (called++, 'queued') }));
    assert.equal(called, 0);
    const blocker = await fx.tasks.read('FAC-2');
    assert.equal(blocker.status, 'new');
    assert.equal(blocker.auto, undefined);
    assert.match(fx.out.join('\n'), /FAC-2 was not started automatically: routine, clear scope\. FAC-1 waits for it/);
  });

  it('blocked with a full dispatcher blocks the blocker and pings', async () => {
    const { fx, agents, ctx } = await rig('esc-blocked-full');
    agents.queue('escalation', answering('blocked', 'Needs auth.', blockerCall(true)));
    end(await escalate(ctx, 'implement', 'needs auth', { dispatch: () => 'full' }));
    assert.equal((await fx.tasks.read('FAC-2')).status, 'blocked');
    const out = fx.out.join('\n');
    assert.match(out, /FAC-2 was not started automatically: the factory is full\. FAC-1 waits for it/);
    assert.doesNotMatch(out, /started automatically; /);
  });

  it('blocked with start: true and no dispatcher pings', async () => {
    const { fx, agents, ctx } = await rig('esc-blocked-nodispatch');
    agents.queue('escalation', answering('blocked', 'Needs auth.', blockerCall(true)));
    end(await escalate(ctx, 'implement', 'needs auth'));
    assert.equal((await fx.tasks.read('FAC-2')).auto, undefined);
    assert.match(fx.out.join('\n'), /FAC-2 was not started automatically: no dispatcher in this process/);
  });

  it('blockerNotStartedMessage names the blocker, the blocked task and the reason', () => {
    assert.equal(blockerNotStartedMessage('FAC-2', 'FAC-1', 'why'), '*FAC-2 was not started automatically: why. FAC-1 waits for it — ask me in this thread to start FAC-2.*');
  });

  it('ask posts the question, keeps it for the thread controller and suspends the task as waiting', async () => {
    const { fx, agents, ctx } = await rig('esc-ask');
    agents.queue('escalation', answering('ask', 'Shall we keep the old API?'));
    const result = end(await escalate(ctx, 'plan', 'two designs fit'));
    assert.equal(result.kind, 'stop');
    assert.equal((result as { status?: string }).status, 'waiting');
    assert.match((result as { reason: string }).reason, /^waiting for guidance: Shall we keep the old API\?/);
    assert.match(fx.out.join('\n'), /Shall we keep the old API\?/);
    assert.deepEqual(await readQuestion(fx.home, ctx.thread), { question: 'Shall we keep the old API?', keys: ['FAC-1'] });
  });

  it('the third escalation of a step in the same run aborts without a controller turn', async () => {
    const { agents, ctx } = await rig('esc-limit');
    agents.queue('escalation', answering('continue', 'one'), answering('continue', 'two'), answering('continue', 'other step'));
    assert.equal(ESCALATION_LIMIT, 3);
    assert.equal((await escalate(ctx, 'implement', 'a')).kind, 'reply');
    assert.equal((await escalate(ctx, 'implement', 'b')).kind, 'reply');
    const third = end(await escalate(ctx, 'implement', 'c'));
    assert.deepEqual(third, { kind: 'abort', reason: 'escalation limit reached (3) at implement', detail: 'c' });
    assert.equal(agents.callsTo('escalation').length, 2);
    // Another step counts separately.
    assert.equal((await escalate(ctx, 'review', 'd')).kind, 'reply');
    assert.equal(agents.callsTo('escalation').length, 3);
  });
});
