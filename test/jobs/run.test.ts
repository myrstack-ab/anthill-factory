import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseJobFile } from '../../src/jobs/job.js';
import type { JobDefinition } from '../../src/jobs/job.js';
import { jobReport, resumeJobRun, startJobRun } from '../../src/jobs/run.js';
import type { JobRunDeps } from '../../src/jobs/run.js';
import { readRunState, takeResumeOrders, writeResumeOrder } from '../../src/jobs/state.js';
import { checkOutcomes, jobBranchAllowed } from '../../src/jobs/tools.js';
import { factoryConfig, fakeProject, gitOut, makeFixture, okResult, originHead, scriptedAgents } from '../fixture.js';
import type { AnyAgentRequest, AnyAgentResult, Fixture } from '../fixture.js';
import type { ThreadRef } from '../../src/channel/channel.js';

const fixtures: Fixture[] = [];
after(async () => {
  for (const fx of fixtures) await fx.cleanup();
});

const jobFile = (outcomes: string, tools = '[read, edit]'): string =>
  `---\nschedule: daily\ntools: ${tools}\noutcomes:\n${outcomes}token-budget: 1000\n---\nCheck the greeting.\n`;

function jobOf(project: string, outcomes = '  open_pr: optional\n  file_task: optional\n  report: mandatory\n'): JobDefinition {
  return parseJobFile(jobFile(outcomes), `/f/projects/${project}/jobs/check.md`, project);
}

async function rig(label: string, project = 'fake') {
  const fx = await makeFixture(label);
  fixtures.push(fx);
  const agents = scriptedAgents();
  const opened: string[] = [];
  const channel = Object.assign(fx.channel, {
    async open(_channel: string, text: string): Promise<ThreadRef> {
      opened.push(text);
      return { channel: 'C1', threadTs: '1.0' };
    },
  });
  const deps: JobRunDeps = {
    factory: factoryConfig(fx),
    project: fakeProject({ name: project }),
    channel,
    slackChannel: 'C1',
    runner: agents,
    tasks: fx.tasks,
    remote: fx.origin,
  };
  return { fx, agents, deps, opened };
}

type Tool = { name: string; handler: (args: unknown, extra: unknown) => Promise<{ content: { text: string }[]; isError?: boolean }> };
const toolOf = (req: AnyAgentRequest, name: string): Tool => {
  const found = (req.tools ?? []).find((t) => t.name === name);
  assert.ok(found, `tool ${name}`);
  return found as unknown as Tool;
};
const ok = (): AnyAgentResult => okResult({ summary: 'done' }, 0);

describe('jobBranchAllowed and checkOutcomes (FAC-71)', () => {
  it('refuses the base, main, master and branches without the job prefix', () => {
    assert.equal(jobBranchAllowed('factory/job-bench-20260101T0000', 'main'), true);
    for (const branch of ['main', 'master', 'develop', 'factory/FAC-1-x', 'factory/job-', 'release']) {
      assert.equal(jobBranchAllowed(branch, branch === 'release' ? 'release' : 'main'), branch === 'factory/job-', branch);
    }
    assert.equal(jobBranchAllowed('factory/job-x', 'factory/job-x'), false);
  });

  it('lists the mandatory outcomes that were not called', () => {
    const outcomes = { open_pr: 'mandatory', file_task: 'optional', report: 'mandatory' } as const;
    assert.deepEqual(checkOutcomes(outcomes, new Set(['report'])), ['open_pr']);
    assert.deepEqual(checkOutcomes(outcomes, new Set(['report', 'open_pr'])), []);
  });
});

for (const project of ['fake', 'anthill-factory']) {
  describe(`job run — ${project} (FAC-71, spec §17)`, () => {
    it('gives the agent the outcome tools in its own worktree, never the base branch, and reports PRs, tasks and its report', async () => {
      const { fx, agents, deps, opened } = await rig(`job-run-${project}`, project);
      const before = originHead(fx);
      let seen: AnyAgentRequest | undefined;
      agents.queue('job', async (req) => {
        seen = req;
        await writeFile(join(req.cwd!, 'NOTES.md'), 'findings\n');
        const pr = await toolOf(req, 'open_pr').handler({ title: 'Add notes', body: 'Body' }, {});
        assert.equal(pr.isError, undefined, pr.content[0]!.text);
        const task = await toolOf(req, 'file_task').handler({ title: 'Follow up', type: 'tweak', description: 'Do it' }, {});
        assert.match(task.content[0]!.text, /FAC-1/);
        await toolOf(req, 'report').handler({ text: 'All good.' }, {});
        return ok();
      });
      const state = await startJobRun(deps, jobOf(project), new Date('2026-01-01T00:00:00Z'));
      assert.equal(state.status, 'done', state.failure);
      assert.equal(state.runId, `${project}.check.20260101T0000`);
      assert.match(opened[0]!, /Scheduled job .*\/check started/);

      assert.equal(seen!.step, 'job');
      assert.equal(seen!.access, 'files');
      assert.equal(seen!.cwd, join(fx.home, 'worktrees', state.runId));
      assert.equal(seen!.readRoots, undefined);
      assert.equal(seen!.writeRoots, undefined);
      assert.equal(seen!.gitReadOnly, true);
      assert.equal(seen!.tokenBudget, 1000);
      assert.deepEqual(seen!.session && { resume: seen!.session.resume }, { resume: false });
      assert.deepEqual((seen!.tools ?? []).map((t) => t.name).sort(), ['file_task', 'open_pr', 'report']);
      assert.match(seen!.prompt, /Check the greeting\./);

      // The change went to a job branch, never to the base branch.
      assert.equal(originHead(fx), before);
      assert.match(state.branch, /^factory\/job-check-/);
      const repo = join(fx.home, 'repos', project);
      assert.match(gitOut(repo, ['log', '-1', '--format=%s', state.branch]), /Add notes/);
      assert.equal(existsSync(state.worktree), false);

      const text = fx.channel.posts.map((p) => p.text).join('\n---\n');
      const last = fx.channel.posts.at(-1)!.text;
      assert.match(last, /PRs opened: .*not pushed, dry run/);
      assert.match(last, /Tasks filed: FAC-1/);
      assert.ok(last.indexOf('Tasks filed') < last.indexOf('All good.'), text);
      assert.equal((await fx.tasks.read('FAC-1')).source, `job:${state.runId}`);
    });
  });
}

describe('job run outcomes (FAC-71)', () => {
  it('fails the run when a mandatory outcome was not called, and names it', async () => {
    const { fx, agents, deps } = await rig('job-mandatory');
    agents.queue('job', ok());
    const state = await startJobRun(deps, jobOf('fake'), new Date('2026-01-01T00:00:00Z'));
    assert.equal(state.status, 'failed');
    assert.equal(state.failure, 'mandatory outcome(s) not done: report');
    const last = fx.channel.posts.at(-1)!.text;
    assert.match(last, /failed/);
    assert.match(last, /mandatory outcome\(s\) not done: report/);
    assert.equal((await readRunState(fx.home, state.runId))?.status, 'failed');
  });

  it('skipping only optional outcomes is fine; the report has no agent section without a report', async () => {
    const { fx, agents, deps } = await rig('job-optional');
    agents.queue('job', ok());
    const state = await startJobRun(deps, jobOf('fake', '  open_pr: optional\n  report: optional\n'), new Date('2026-01-01T00:00:00Z'));
    assert.equal(state.status, 'done');
    const last = fx.channel.posts.at(-1)!.text;
    assert.equal(last, jobReport(state));
    assert.match(last, /PRs opened: none/);
    assert.match(last, /Tasks filed: none/);
    assert.doesNotMatch(last, /---/);
  });

  it('only the listed outcomes get a tool', async () => {
    const { agents, deps } = await rig('job-tools');
    agents.queue('job', ok());
    await startJobRun(deps, jobOf('fake', '  report: optional\n'), new Date('2026-01-01T00:00:00Z'));
    assert.deepEqual((agents.calls[0]!.tools ?? []).map((t) => t.name), ['report']);
  });

  it('open_pr refuses a protected path and an empty change', async () => {
    const { fx, agents, deps } = await rig('job-protected');
    const before = originHead(fx);
    agents.queue('job', async (req) => {
      const empty = await toolOf(req, 'open_pr').handler({ title: 'Nothing', body: 'b' }, {});
      assert.equal(empty.isError, true);
      await writeFile(join(req.cwd!, 'package-lock.json'), '{}\n');
      const refused = await toolOf(req, 'open_pr').handler({ title: 'Lock', body: 'b' }, {});
      assert.equal(refused.isError, true);
      assert.match(refused.content[0]!.text, /protected/);
      return ok();
    });
    const state = await startJobRun(deps, jobOf('fake'), new Date('2026-01-01T00:00:00Z'));
    assert.deepEqual(state.prs, []);
    assert.equal(originHead(fx), before);
  });

  it('a runner error fails the run and posts the failure', async () => {
    const { fx, agents, deps } = await rig('job-error');
    agents.queue('job', { kind: 'error', message: 'agent run failed: boom' });
    const state = await startJobRun(deps, jobOf('fake'), new Date('2026-01-01T00:00:00Z'));
    assert.equal(state.status, 'failed');
    assert.match(fx.channel.posts.at(-1)!.text, /agent run failed: boom/);
  });
});

describe('job run budget and resume (FAC-71)', () => {
  it('halts a run over its budget, keeps the worktree, and a resume order continues it with a new budget', async () => {
    const { fx, agents, deps } = await rig('job-budget');
    agents.queue(
      'job',
      async (req) => {
        await toolOf(req, 'file_task').handler({ title: 'Early', type: 'bug', description: 'Found early' }, {});
        return { kind: 'error', message: 'token budget of 1000 exceeded (1500 used)', budget: { used: 1500, limit: 1000, sessionId: 'sdk-session' } };
      },
      async (req) => {
        await toolOf(req, 'report').handler({ text: 'Finished after resume.' }, {});
        return ok();
      },
    );
    const job = jobOf('fake', '  file_task: optional\n  report: mandatory\n');
    const halted = await startJobRun(deps, job, new Date('2026-01-01T00:00:00Z'));
    assert.equal(halted.status, 'halted');
    assert.equal(existsSync(halted.worktree), true);
    assert.equal(halted.sessionId, 'sdk-session');
    const post = fx.channel.posts.at(-1)!.text;
    assert.match(post, /halted: token budget of 1000 exceeded \(1500 used\)/);
    assert.match(post, /Tasks filed: FAC-1/);
    assert.match(post, /resume it with a new budget/);

    await writeResumeOrder(fx.home, halted.runId, { tokenBudget: 5000, requestedBy: 'U1', at: '2026-01-01T01:00:00Z' });
    const taken = await takeResumeOrders(fx.home);
    assert.equal(taken.length, 1);
    assert.equal(taken[0]!.order.tokenBudget, 5000);
    assert.deepEqual(await takeResumeOrders(fx.home), [], 'the order is removed');

    const done = await resumeJobRun(deps, job, taken[0]!.state, 5000);
    assert.equal(done.status, 'done', done.failure);
    const second = agents.calls[1]!;
    assert.equal(second.session?.resume, true);
    assert.equal(second.session?.id, 'sdk-session');
    assert.equal(second.tokenBudget, 5000);
    assert.match(second.prompt, /new token budget of 5000/);
    const last = fx.channel.posts.at(-1)!.text;
    assert.match(last, /Tasks filed: FAC-1/);
    assert.match(last, /Finished after resume\./);
    assert.equal(existsSync(done.worktree), false);
  });

  it('takeResumeOrders ignores an order for a run that is not halted', async () => {
    const { fx, agents, deps } = await rig('job-order');
    agents.queue('job', ok());
    const state = await startJobRun(deps, jobOf('fake', '  report: optional\n'), new Date('2026-01-01T00:00:00Z'));
    await writeResumeOrder(fx.home, state.runId, { tokenBudget: 10, requestedBy: 'U1', at: 'now' });
    assert.deepEqual(await takeResumeOrders(fx.home), []);
  });
});
