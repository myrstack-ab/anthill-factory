import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { commitAll } from '../../src/git/workspace.js';
import type { Workspace } from '../../src/git/workspace.js';
import { renderReport } from '../../src/report.js';
import type { ReviewArtifact } from '../../src/report.js';
import {
  ACCEPT_FAILED,
  ACCEPT_NOT_REPORTED,
  acceptBaseWorktreePath,
  acceptFindings,
  acceptStep,
  acceptVerdict,
  browserText,
  processesUnder,
  withPort,
} from '../../src/steps/accept.js';
import type { AcceptArtifact, AcceptPlanArtifact } from '../../src/steps/accept.js';
import { NO_ACCEPT_NOTE, reviewStep } from '../../src/steps/review.js';
import {
  ACCEPT_PLAN,
  acceptPlanned,
  accepted,
  addWorkspace,
  applyChange,
  dataBlocks,
  fakeProject,
  gitOut,
  GOOD_CHANGE,
  makeFixture,
  newRun,
  okResult,
  scriptedAgents,
} from '../fixture.js';
import type { AnyAgentRequest, Fixture, NewRunOptions, TaskRunContext } from '../fixture.js';

let fx: Fixture;

before(async () => {
  fx = await makeFixture('accept');
});

after(async () => {
  await fx.cleanup();
});

/** A run past `gates`: the worktree holds the committed change. */
async function changedRun(options: NewRunOptions = {}): Promise<{ ctx: TaskRunContext; workspace: Workspace }> {
  const ctx = await newRun(fx, { flow: 'one-shot', ...options });
  const workspace = await addWorkspace(fx, ctx);
  await applyChange(workspace.path, GOOD_CHANGE);
  await commitAll(workspace.path, 'the change');
  return { ctx, workspace };
}

const TWO = [
  { id: 'S1', title: 'Greet', criteria: [1], setup: '', steps: ['run greet'], expected: 'hello, world' },
  { id: 'S2', title: 'Greet twice', criteria: [], setup: '', steps: ['run greet twice'], expected: 'hello, world twice' },
];

describe('acceptVerdict — the overall verdict (FACTORY_SPEC §7.6)', () => {
  const result = (id: string, verdict: 'pass' | 'fail' | 'blocked') => ({ id, verdict, observed: `${id} observed`, evidence: [] });

  it('pass when every scenario passed', () => {
    assert.equal(acceptVerdict(TWO, [result('S1', 'pass'), result('S2', 'pass')]).verdict, 'pass');
  });

  it('fail when any scenario failed, even next to a blocked one', () => {
    assert.equal(acceptVerdict(TWO, [result('S1', 'blocked'), result('S2', 'fail')]).verdict, 'fail');
  });

  it('blocked when a scenario is blocked and none failed', () => {
    assert.equal(acceptVerdict(TWO, [result('S1', 'pass'), result('S2', 'blocked')]).verdict, 'blocked');
  });

  it('a planned scenario the tester did not report is blocked, not passed', () => {
    const { verdict, scenarios } = acceptVerdict(TWO, [result('S1', 'pass')]);
    assert.equal(verdict, 'blocked');
    assert.equal(scenarios[1]?.observed, ACCEPT_NOT_REPORTED);
  });

  it('an extra scenario the tester made up is ignored: the plan is the bar', () => {
    const { verdict, scenarios } = acceptVerdict(TWO.slice(0, 1), [result('S1', 'pass'), result('S9', 'fail')]);
    assert.equal(verdict, 'pass');
    assert.deepEqual(scenarios.map((s) => s.id), ['S1']);
  });

  it('no scenario is blocked', () => {
    assert.equal(acceptVerdict([], []).verdict, 'blocked');
  });

  it('findings name each failed scenario with its steps, expected and observed', () => {
    const { scenarios } = acceptVerdict(TWO, [result('S1', 'pass'), result('S2', 'fail')]);
    const text = acceptFindings({ verdict: 'fail', scenarios, summary: '', cleanup: [] });
    assert.ok(text.startsWith(ACCEPT_FAILED), text);
    assert.match(text, /S2 Greet twice/);
    assert.match(text, /run greet twice/);
    assert.match(text, /expected: hello, world twice/);
    assert.match(text, /observed: S2 observed/);
    assert.doesNotMatch(text, /S1 Greet:/);
  });
});

describe('accept step — pass, fail, blocked (FACTORY_SPEC §7.6)', () => {
  it('pass: writes the plan and the artifact and continues', async () => {
    const { ctx } = await changedRun();
    const agents = scriptedAgents().queue('accept-plan', acceptPlanned()).queue('accept', accepted('pass'));
    ctx.agents = agents;
    const result = await acceptStep.run(ctx);
    assert.deepEqual(result, { kind: 'continue' });
    const artifact = await ctx.run.read<AcceptArtifact>('accept');
    assert.equal(artifact.verdict, 'pass');
    assert.equal(artifact.scenarios[0]?.title, ACCEPT_PLAN.scenarios[0]?.title);
    assert.equal(artifact.evidenceDir, join(ctx.run.path, 'accept', '1'));
    assert.equal(JSON.parse(readFileSync(join(ctx.run.path, 'accept', '1', 'result.json'), 'utf8')).verdict, 'pass');
    const plan = readFileSync(join(ctx.run.path, 'acceptance-plan.md'), 'utf8');
    assert.match(plan, /## S1\. Run the greeting/);
    assert.match(plan, /Expected: It prints hello, world\./);
    assert.deepEqual(agents.order(), ['accept-plan', 'accept']);
  });

  it('fail: rewinds to implement with the failed scenarios as findings', async () => {
    const { ctx } = await changedRun();
    ctx.agents = scriptedAgents().queue('accept-plan', acceptPlanned()).queue('accept', accepted('fail', ['S1'], 'It printed hello.'));
    const result = await acceptStep.run(ctx);
    assert.equal(result.kind, 'rewind');
    if (result.kind !== 'rewind') return;
    assert.equal(result.to, 'implement');
    assert.ok(result.findings.startsWith(`${ACCEPT_FAILED}: S1`), result.findings);
    assert.match(result.findings, /observed: It printed hello\./);
    assert.equal((await ctx.run.read<AcceptArtifact>('accept')).verdict, 'fail');
  });

  it('blocked: continues and records the verdict', async () => {
    const { ctx } = await changedRun();
    ctx.agents = scriptedAgents().queue('accept-plan', acceptPlanned()).queue('accept', accepted('blocked', ['S1'], 'No browser here.'));
    assert.deepEqual(await acceptStep.run(ctx), { kind: 'continue' });
    const artifact = await ctx.run.read<AcceptArtifact>('accept');
    assert.equal(artifact.verdict, 'blocked');
    assert.equal(artifact.scenarios[0]?.observed, 'No browser here.');
  });

  it('a plan with no scenario is blocked without calling the tester', async () => {
    const { ctx } = await changedRun();
    const agents = scriptedAgents().queue('accept-plan', acceptPlanned([], 'A pure refactor.'));
    ctx.agents = agents;
    assert.deepEqual(await acceptStep.run(ctx), { kind: 'continue' });
    const artifact = await ctx.run.read<AcceptArtifact>('accept');
    assert.equal(artifact.verdict, 'blocked');
    assert.match(artifact.reason ?? '', /A pure refactor/);
    assert.deepEqual(agents.order(), ['accept-plan']);
  });

  it('accept.enabled false: skipped, no agent called', async () => {
    const { ctx } = await changedRun({ project: fakeProject({ accept: { enabled: false, kind: 'cli', readyTimeoutSeconds: 60, notes: '' } }) });
    const agents = scriptedAgents();
    ctx.agents = agents;
    assert.deepEqual(await acceptStep.run(ctx), { kind: 'continue' });
    assert.equal((await ctx.run.read<AcceptArtifact>('accept')).verdict, 'skipped');
    assert.deepEqual(agents.order(), []);
  });

  it('a rewind reuses the plan: the planner runs once, the tester twice', async () => {
    const { ctx } = await changedRun();
    const agents = scriptedAgents().queue('accept-plan', acceptPlanned()).queue('accept', accepted('fail'), accepted('pass'));
    ctx.agents = agents;
    assert.equal((await acceptStep.run(ctx)).kind, 'rewind');
    assert.deepEqual(await acceptStep.run(ctx), { kind: 'continue' });
    assert.deepEqual(agents.order(), ['accept-plan', 'accept', 'accept']);
    // Each round keeps its own evidence: the failed round's result stays beside the passing one.
    assert.equal(JSON.parse(readFileSync(join(ctx.run.path, 'accept', '1', 'result.json'), 'utf8')).verdict, 'fail');
    assert.equal((await ctx.run.read<AcceptArtifact>('accept')).evidenceDir, join(ctx.run.path, 'accept', '2'));
  });
});

describe('accept step — what each agent sees', () => {
  it('the planner reads the base commit, never the change, and its prompt has no diff', async () => {
    const { ctx, workspace } = await changedRun();
    let seen = '';
    const agents = scriptedAgents()
      .queue('accept-plan', (req: AnyAgentRequest) => {
        assert.equal(req.access, 'read');
        assert.equal(req.cwd, acceptBaseWorktreePath(workspace.path));
        seen = readFileSync(join(req.cwd ?? '', 'src/greet.js'), 'utf8');
        return acceptPlanned();
      })
      .queue('accept', accepted());
    ctx.agents = agents;
    await acceptStep.run(ctx);
    assert.match(seen, /'hello'/);
    assert.doesNotMatch(seen, /hello, world/);
    const prompt = agents.callsTo('accept-plan')[0]?.prompt ?? '';
    assert.doesNotMatch(prompt, /hello, world/);
    assert.equal(dataBlocks(prompt, 'diff').length, 0);
    assert.ok(prompt.includes('greet() returns the new greeting.'), prompt);
    assert.equal(existsSync(acceptBaseWorktreePath(workspace.path)), false, 'the base worktree is removed');
  });

  it('the tester gets the worktree, Bash, read-only git, the plan and the evidence and scratch directories', async () => {
    const { ctx, workspace } = await changedRun();
    const agents = scriptedAgents().queue('accept-plan', acceptPlanned()).queue('accept', accepted());
    ctx.agents = agents;
    await acceptStep.run(ctx);
    const req = agents.callsTo('accept')[0];
    assert.ok(req);
    assert.equal(req.access, 'write');
    assert.equal(req.cwd, workspace.path);
    assert.equal(req.gitReadOnly, true);
    assert.equal(req.writeRoots?.[0], join(ctx.run.path, 'accept', '1'));
    assert.ok(req.prompt.includes(join(ctx.run.path, 'accept', '1')));
    assert.ok(dataBlocks(req.prompt, 'acceptance-plan')[0]?.includes('Run the greeting'));
    assert.match(req.prompt, /- Browser: (Playwright|None: headless Chromium)/);
    assert.equal(existsSync(req.writeRoots?.[1] ?? ''), false, 'the scratch directory is removed');
  });
});

describe('accept step — the browser line', () => {
  it('names the Playwright package when Chromium launches, and says there is no browser otherwise', () => {
    const yes = browserText('/f/node_modules/playwright', true);
    assert.match(yes, /require\('\/f\/node_modules\/playwright'\)/);
    const no = browserText('/f/node_modules/playwright', false);
    assert.match(no, /^None: headless Chromium does not start/);
    assert.doesNotMatch(no, /require\(/);
  });
});

describe('accept step — it leaves nothing behind', () => {
  it('starts accept.start on a free port, the tester reaches it, the step stops it', async () => {
    const server = "node -e \"require('http').createServer((q, r) => r.end('up')).listen(Number(process.env.PORT), '127.0.0.1')\"";
    const project = fakeProject({ accept: { enabled: true, kind: 'service', start: server, url: 'http://127.0.0.1:{port}/', readyTimeoutSeconds: 20, notes: '' } });
    const { ctx } = await changedRun({ project });
    let body = '';
    let url = '';
    ctx.agents = scriptedAgents()
      .queue('accept-plan', acceptPlanned())
      .queue('accept', async (req: AnyAgentRequest) => {
        url = /answers at (http:\/\/\S+\/)/.exec(req.prompt)?.[1] ?? '';
        body = await (await fetch(url)).text();
        return accepted();
      });
    assert.deepEqual(await acceptStep.run(ctx), { kind: 'continue' });
    assert.equal(body, 'up');
    const artifact = await ctx.run.read<AcceptArtifact>('accept');
    assert.equal(artifact.server?.ready, true);
    assert.equal(artifact.server?.url, url);
    await assert.rejects(fetch(url, { signal: AbortSignal.timeout(2000) }), 'the server is stopped');
  });

  it('a start command that never answers is reported as not ready, and the tester is told', async () => {
    const project = fakeProject({ accept: { enabled: true, kind: 'service', start: 'node -e "process.exit(3)"', url: 'http://127.0.0.1:{port}/', readyTimeoutSeconds: 2, notes: '' } });
    const { ctx } = await changedRun({ project });
    const agents = scriptedAgents().queue('accept-plan', acceptPlanned()).queue('accept', accepted('fail', ['S1'], 'The server exits at once.'));
    ctx.agents = agents;
    assert.equal((await acceptStep.run(ctx)).kind, 'rewind');
    assert.match(agents.callsTo('accept')[0]?.prompt ?? '', /did not become ready/);
    assert.equal((await ctx.run.read<AcceptArtifact>('accept')).server?.ready, false);
  });

  it('kills a process the tester left running in the worktree', async () => {
    const { ctx, workspace } = await changedRun();
    let pid = 0;
    ctx.agents = scriptedAgents()
      .queue('accept-plan', acceptPlanned())
      .queue('accept', async () => {
        const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: workspace.path, detached: true, stdio: 'ignore' });
        child.unref();
        pid = child.pid ?? 0;
        await new Promise((r) => setTimeout(r, 300));
        assert.ok((await processesUnder([workspace.path])).includes(pid), 'the sweep finds it');
        return accepted();
      });
    await acceptStep.run(ctx);
    await new Promise((r) => setTimeout(r, 200));
    assert.throws(() => process.kill(pid, 0), 'the process is gone');
    const artifact = await ctx.run.read<AcceptArtifact>('accept');
    assert.ok(artifact.cleanup.some((note) => note.startsWith('killed 1 process')), JSON.stringify(artifact.cleanup));
  });

  it('drops edits, new files and commits the tester left in the worktree', async () => {
    const { ctx, workspace } = await changedRun();
    const head = gitOut(workspace.path, ['rev-parse', 'HEAD']).trim();
    ctx.agents = scriptedAgents()
      .queue('accept-plan', acceptPlanned())
      .queue('accept', async () => {
        await writeFile(join(workspace.path, 'src/greet.js'), 'broken', 'utf8');
        await writeFile(join(workspace.path, 'stray.txt'), 'x', 'utf8');
        return accepted();
      });
    await acceptStep.run(ctx);
    assert.equal(gitOut(workspace.path, ['status', '--porcelain']).trim(), '');
    assert.equal(gitOut(workspace.path, ['rev-parse', 'HEAD']).trim(), head);
    assert.match(readFileSync(join(workspace.path, 'src/greet.js'), 'utf8'), /hello, world/);
    const artifact = await ctx.run.read<AcceptArtifact>('accept');
    assert.ok(artifact.cleanup.some((note) => note.includes('stray.txt')), JSON.stringify(artifact.cleanup));
  });

  it('withPort replaces every {port}', () => {
    assert.equal(withPort('serve --port {port} --url http://x:{port}/', 4321), 'serve --port 4321 --url http://x:4321/');
  });
});

describe('the acceptance test feeds review and the report', () => {
  const ARTIFACT: AcceptArtifact = {
    verdict: 'blocked',
    kind: 'web',
    scenarios: [
      { id: 'S1', title: 'Open the page', criteria: [1], steps: ['open /'], expected: 'a greeting', verdict: 'pass', observed: 'PAGE-SHOWS-GREETING', evidence: ['S1.png'] },
      { id: 'S2', title: 'Log in', criteria: [], steps: ['log in'], expected: 'dashboard', verdict: 'blocked', observed: 'no credentials', evidence: [] },
    ],
    summary: 'ACCEPT-SUMMARY-MARKER',
    evidenceDir: '/home/runs/FAC-1/1/accept',
    cleanup: [],
  };

  it('review shows the accept artifact; without one it says there is none', async () => {
    for (const withAccept of [true, false]) {
      const { ctx } = await changedRun();
      await ctx.run.write('gates', [{ name: 'test', passed: true }]);
      await ctx.run.write('prove', { ran: true, redExitCode: 1, tail: '' });
      if (withAccept) await ctx.run.write('accept', ARTIFACT);
      const agents = scriptedAgents().queue('review', okResult({ criteria: ctx.task.acceptance.map((c) => ({ n: c.n, verdict: 'met', evidence: 'e' })), scopeFindings: [], summary: 's' }));
      ctx.agents = agents;
      await reviewStep.run(ctx);
      const prompt = agents.callsTo('review')[0]?.prompt ?? '';
      if (withAccept) assert.ok(dataBlocks(prompt, 'accept')[0]?.includes('PAGE-SHOWS-GREETING'), prompt);
      else assert.ok(prompt.includes(NO_ACCEPT_NOTE), prompt);
    }
  });

  const review: ReviewArtifact = { criteria: [], scopeFindings: [], summary: 'ok' };
  const base = async () => {
    const { ctx } = await changedRun();
    return { task: ctx.task, gates: [], review, rewinds: [], threadLink: 'https://slack' };
  };

  it('renderReport has an Acceptance test section: verdict, one row per scenario, the evidence path', async () => {
    const text = renderReport({ ...(await base()), accept: ARTIFACT, acceptEvidence: 'runs/FAC-1/1' });
    const section = text.slice(text.indexOf('## Acceptance test'), text.indexOf('## Review'));
    assert.match(section, /^Blocked:/m);
    assert.match(section, /ACCEPT-SUMMARY-MARKER/);
    assert.match(section, /\| S1\. Open the page \| 1 \| pass \| PAGE-SHOWS-GREETING \|/);
    assert.match(section, /\| S2\. Log in \| — \| blocked \| no credentials \|/);
    assert.match(section, /`runs\/FAC-1\/1`/);
  });

  it('renderReport says when the test passed, was skipped or did not exist', async () => {
    const input = await base();
    assert.match(renderReport({ ...input, accept: { ...ARTIFACT, verdict: 'pass' } }), /## Acceptance test\n\nVerdict: pass\n\nPassed:/);
    assert.match(renderReport({ ...input, accept: { ...ARTIFACT, verdict: 'skipped', reason: 'turned off', scenarios: [] } }), /## Acceptance test\n\nVerdict: skipped\n\nSkipped: turned off\./);
    assert.match(renderReport(input), /## Acceptance test\n\nVerdict: none\n\nNone: this flow has no accept step\./);
  });

  it('the plan artifact keeps the file path', async () => {
    const { ctx } = await changedRun();
    ctx.agents = scriptedAgents().queue('accept-plan', acceptPlanned()).queue('accept', accepted());
    await acceptStep.run(ctx);
    const plan = await ctx.run.read<AcceptPlanArtifact>('accept-plan');
    assert.equal(plan.file, join(ctx.run.path, 'acceptance-plan.md'));
  });
});
