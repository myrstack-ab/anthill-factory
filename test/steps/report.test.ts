import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { runPipeline } from '../../src/pipeline/runner.js';
import { openPrStep } from '../../src/steps/open-pr.js';
import { reportMessage, reportStep } from '../../src/steps/report.js';
import type { RunContext } from '../../src/types.js';
import { addWorkspace, makeFixture, newRun } from '../fixture.js';
import type { Fixture } from '../fixture.js';

const PR_URL = 'https://github.com/owner/fake/pull/34';

let fx: Fixture;

before(async () => {
  fx = await makeFixture('report-step');
});

after(async () => {
  await fx.cleanup();
});

describe('report step — posts to the thread (spec §4.2, §4.3)', () => {
  it('posts one message with the task id and the pull request link to the run thread, and continues', async () => {
    const ctx = await newRun(fx);
    await ctx.run.write('pr', { url: PR_URL });
    const postsBefore = fx.channel.posts.length;

    const result = await reportStep.run(ctx);

    assert.deepEqual(result, { kind: 'continue' });
    const posts = fx.channel.posts.slice(postsBefore);
    assert.equal(posts.length, 1);
    assert.deepEqual(posts[0]?.thread, { channel: 'C0123ABCD', threadTs: '1734251000.001200' });
    assert.ok(posts[0]?.text.includes(ctx.task.id));
    assert.ok(posts[0]?.text.includes(PR_URL));
  });

  it('the console channel prints the post', async () => {
    const ctx = await newRun(fx);
    await ctx.run.write('pr', { url: PR_URL });
    const linesBefore = fx.out.length;
    await reportStep.run(ctx);
    const printed = fx.out.slice(linesBefore);
    assert.equal(printed.length, 1);
    assert.ok(printed[0]?.includes(PR_URL));
    assert.ok(printed[0]?.includes(ctx.task.id));
  });

  it('after a dry run it posts the task id and where the report is, with no pull request link', async () => {
    const ctx = await newRun(fx);
    await ctx.run.write('pr', { url: null, dryRun: true });
    const postsBefore = fx.channel.posts.length;

    assert.deepEqual(await reportStep.run(ctx), { kind: 'continue' });

    const posts = fx.channel.posts.slice(postsBefore);
    assert.equal(posts.length, 1);
    const text = posts[0]?.text ?? '';
    assert.ok(text.includes(ctx.task.id));
    assert.ok(text.includes(ctx.run.reportPath));
    assert.match(text, /dry run/i);
    assert.doesNotMatch(text, /\/pull\//);
  });

  it('acknowledges nothing and reads no thread', async () => {
    const ctx = await newRun(fx);
    await ctx.run.write('pr', { url: PR_URL });
    const statusesBefore = fx.channel.statuses.length;
    await reportStep.run(ctx);
    assert.equal(fx.channel.statuses.length, statusesBefore);
  });

  it('leaves the task status to the exit routine', async () => {
    const ctx = await newRun(fx);
    await fx.tasks.update(ctx.task.id, { status: 'in-progress' });
    await ctx.run.write('pr', { url: PR_URL });
    await reportStep.run(ctx);
    assert.equal((await fx.tasks.read(ctx.task.id)).status, 'in-progress');
  });

  it('throws without the pr artifact and posts nothing', async () => {
    const ctx = await newRun(fx);
    const postsBefore = fx.channel.posts.length;
    await assert.rejects(reportStep.run(ctx));
    assert.equal(fx.channel.posts.length, postsBefore);
  });

  it('throws without a task in the context', async () => {
    const ctx: RunContext = await newRun(fx);
    await ctx.run.write('pr', { url: PR_URL });
    delete ctx.task;
    await assert.rejects(reportStep.run(ctx));
  });
});

describe('open-pr (dry run) then report through the runner (spec §4.2, §4.3)', () => {
  it('completes at report with one post naming the task and the written report', async () => {
    const ctx = await newRun(fx);
    assert.equal(ctx.factory.dryRun, true);
    await addWorkspace(fx, ctx);
    await ctx.run.write('gates', [{ name: 'change-exists', passed: true }]);
    await ctx.run.write('prove', { ran: false, redExitCode: null, tail: 'not run: the project has no test command' });
    await ctx.run.write('review', { criteria: [], scopeFindings: [], summary: 'Fine.' });
    const postsBefore = fx.channel.posts.length;

    const ending = await runPipeline([openPrStep, reportStep], ctx);

    assert.equal(ending.kind, 'completed');
    assert.equal(ending.step, 'report');
    const posts = fx.channel.posts.slice(postsBefore);
    assert.equal(posts.length, 1);
    assert.ok(posts[0]?.text.includes(ctx.task.id));
    assert.ok(posts[0]?.text.includes(ctx.run.reportPath));
  });
});

describe('reportMessage (spec §4.3: task id, PR link)', () => {
  it('names the task and the pull request URL', () => {
    const text = reportMessage('FAC-12', { url: PR_URL }, '/home/runs/FAC-12/1/report.md');
    assert.ok(text.includes('FAC-12'));
    assert.ok(text.includes(PR_URL));
  });

  it('for a dry run names the task and the report path instead of a URL', () => {
    const text = reportMessage('FAC-12', { url: null, dryRun: true }, '/home/runs/FAC-12/1/report.md');
    assert.ok(text.includes('FAC-12'));
    assert.ok(text.includes('/home/runs/FAC-12/1/report.md'));
    assert.doesNotMatch(text, /https?:\/\//);
  });

  it('is one line', () => {
    assert.doesNotMatch(reportMessage('FAC-12', { url: PR_URL }, '/r/report.md'), /\n/);
  });
});
