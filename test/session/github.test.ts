import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  createSessionGitHubTools,
  deniedSessionBranch,
  deniedSessionPullRequest,
  deniedSessionPush,
} from '../../src/session/github.js';
import { createSessionTools } from '../../src/session/tools.js';
import type { ControllerSession } from '../../src/steps/controller.js';
import { makeFixture, newRun } from '../fixture.js';
import type { Fixture } from '../fixture.js';

const fixtures: Fixture[] = [];
after(async () => {
  for (const fx of fixtures) await fx.cleanup();
});

async function rig(label: string) {
  const fx = await makeFixture(label);
  fixtures.push(fx);
  const ctx = await newRun(fx);
  const session: ControllerSession = { keys: [], requestedBy: 'U1', request: 'r', updates: [], resumes: new Map(), stops: new Map(), files: [] };
  return { ctx, session };
}

type Handler = (args: Record<string, unknown>, extra: unknown) => Promise<{ content: { text: string }[]; isError?: boolean }>;

describe('session GitHub guard (FAC-62)', () => {
  it('allows session branches for push and pull request', () => {
    assert.equal(deniedSessionPush({ branch: 'session/feature-docs' }, 'main'), undefined);
    assert.equal(deniedSessionPullRequest({ head: 'session/feature-docs', title: 't', body: 'b' }, 'main'), undefined);
  });

  it('refuses the base, other branches and tricky names', () => {
    for (const branch of ['main', 'master', 'develop', 'factory/fac-1', '+session/x', 'session/x:main', 'session/../main', 'session/x.lock', 'session/x/', 'session//x', 'session/-x']) {
      assert.notEqual(deniedSessionBranch(branch, 'develop'), undefined, branch);
    }
    assert.notEqual(deniedSessionPullRequest({ head: 'session/x', title: '', body: 'b' }, 'main'), undefined);
    assert.notEqual(deniedSessionPullRequest({ head: 'session/x', title: 't', body: ' ' }, 'main'), undefined);
  });

  it('push_branch pushes to the explicit project URL as the app owner', async () => {
    const { ctx, session } = await rig('sess-push');
    const calls: { command: string; owner?: string }[] = [];
    const run = async (command: string, _o: unknown, owner?: string) => {
      calls.push({ command, ...(owner !== undefined ? { owner } : {}) });
      return { exitCode: 0, output: command.startsWith('git remote') ? 'git@github.com:owner/fake.git\n' : 'ok', timedOut: false };
    };
    const [push] = createSessionGitHubTools(ctx, session, '/tmp/x', { run });
    const result = await (push!.handler as Handler)({ branch: 'session/x' }, {});
    assert.equal(result.isError, undefined);
    const last = calls[calls.length - 1]!;
    assert.match(last.command, /^git push \S*github\.com\/owner\/fake\.git\S* \S*refs\/heads\/session\/x\S*:\S*refs\/heads\/session\/x\S*$/);
    assert.ok(!/--force|\+refs/.test(last.command));
    assert.equal(last.owner, 'owner');
    assert.deepEqual(session.updates, ['branch session/x: pushed to owner/fake']);
  });

  it('push_branch refuses another repository, a missing checkout and a bad branch', async () => {
    const { ctx, session } = await rig('sess-push-refuse');
    const other = async () => ({ exitCode: 0, output: 'https://github.com/someone/else.git\n', timedOut: false });
    const [push] = createSessionGitHubTools(ctx, session, '/tmp/x', { run: other });
    const handler = push!.handler as Handler;
    const r1 = await handler({ branch: 'session/x' }, {});
    assert.equal(r1.isError, true);
    assert.match(r1.content[0]!.text, /this checkout is not owner\/fake/);
    assert.equal((await handler({ branch: 'main' }, {})).isError, true);
    const [noCwd] = createSessionGitHubTools(ctx, session, undefined, { run: other });
    assert.equal((await (noCwd!.handler as Handler)({ branch: 'session/x' }, {})).isError, true);
    assert.deepEqual(session.updates, []);
  });

  it('open_pull_request uses the project base and a body file', async () => {
    const { ctx, session } = await rig('sess-pr');
    let seen: { base: string; repo: string; head: string; body: string } | undefined;
    const open = async (o: { base: string; repo: string; head: string; bodyFile: string }) => {
      seen = { base: o.base, repo: o.repo, head: o.head, body: await readFile(o.bodyFile, 'utf8') };
      return { exitCode: 0, output: '', url: 'https://github.com/owner/fake/pull/5' };
    };
    const tools = createSessionGitHubTools(ctx, session, '/tmp/x', { open });
    const pr = tools.find((t) => t.name === 'open_pull_request')!;
    const result = await (pr.handler as Handler)({ head: 'session/x', title: 'T', body: 'Body `x` | y' }, {});
    assert.equal(result.isError, undefined);
    assert.deepEqual(seen, { base: ctx.project.base, repo: 'owner/fake', head: 'session/x', body: 'Body `x` | y' });
    assert.deepEqual(session.updates, ['pull request https://github.com/owner/fake/pull/5: opened']);
  });

  it('the tools take no merge, base or auto-merge input, and the session has no github or review tool', async () => {
    const { ctx, session } = await rig('sess-schema');
    const tools = createSessionGitHubTools(ctx, session, undefined);
    const keys = (name: string) => Object.keys(tools.find((t) => t.name === name)!.inputSchema as Record<string, unknown>).sort();
    assert.deepEqual(keys('push_branch'), ['branch']);
    assert.deepEqual(keys('open_pull_request'), ['body', 'head', 'title']);
    const names = createSessionTools(ctx, session, '1.1').map((t) => t.name);
    assert.ok(names.includes('file_task'));
    assert.ok(!names.includes('github'));
    assert.ok(!names.includes('review_pull_request'));
  });
});
