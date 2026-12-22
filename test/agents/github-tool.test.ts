import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { GH_ALLOWED, checkGhArgs, createGitHubTool, normalizeGhCommand, redactSecrets, type GitHubToolDeps } from '../../src/agents/github-tool.js';
import { setGitHubApp } from '../../src/git/github-app.js';

const REPO = 'owner/name';

interface Seen { argv: string[]; env: Record<string, string> }
type Reply = { content: { text: string }[]; isError?: boolean };

function rig(output = '{"ok":true}', exitCode = 0, env: Record<string, string> = { GH_TOKEN: 'tok-secret', GIT_CONFIG_COUNT: '0' }) {
  const seen: Seen[] = [];
  const updates: string[] = [];
  let envCalls = 0;
  const deps: GitHubToolDeps = {
    env: async () => { envCalls++; return env; },
    run: async (argv, o) => { seen.push({ argv, env: o.env }); return { exitCode, output, timedOut: false }; },
  };
  const t = createGitHubTool(REPO, (u) => updates.push(u), deps);
  return {
    seen, updates, envCalls: () => envCalls,
    async call(command: string) {
      const r = (await t.handler({ command }, {})) as Reply;
      return { text: r.content.map((c) => c.text).join('\n'), isError: r.isError === true };
    },
  };
}

afterEach(() => setGitHubApp(undefined));

describe('normalizeGhCommand (FAC-51)', () => {
  it('treats prefixed and bare commands alike', () => {
    const want = { args: ['pr', 'view', '12'] };
    assert.deepEqual(normalizeGhCommand('gh pr view 12'), want);
    assert.deepEqual(normalizeGhCommand('pr view 12'), want);
    assert.deepEqual(normalizeGhCommand('  GH pr view "12"'), want);
  });
  it('refuses odd input', () => {
    for (const bad of ['pr view "1', 'pr view 1; rm x', 'pr view 1 | cat', '', 'gh']) assert.ok('error' in normalizeGhCommand(bad), bad);
  });
});

describe('controller github tool (FAC-51)', () => {
  it('forwards reads with the token only in the env', async () => {
    const cases: [string, string[]][] = [
      ['pr view 12 --json state,mergeable,statusCheckRollup', ['pr', 'view', '12', '--json', 'state,mergeable,statusCheckRollup', '--repo', REPO]],
      ['pr checks 12', ['pr', 'checks', '12', '--repo', REPO]],
      ['pr list --state merged -L 5', ['pr', 'list', '--state', 'merged', '--limit', '5', '--repo', REPO]],
      ['issue list --label bug', ['issue', 'list', '--label', 'bug', '--repo', REPO]],
      ['issue view 3 --comments', ['issue', 'view', '3', '--comments', '--repo', REPO]],
      ['repo view --json defaultBranchRef', ['repo', 'view', REPO, '--json', 'defaultBranchRef']],
      ['run list -L 3', ['run', 'list', '--limit', '3', '--repo', REPO]],
      ['api repos/{owner}/{repo}/commits', ['api', 'repos/owner/name/commits']],
      ['pr diff 4 --name-only', ['pr', 'diff', '4', '--name-only', '--repo', REPO]],
      ['pr view https://github.com/owner/name/pull/9', ['pr', 'view', '9', '--repo', REPO]],
      ['pr view 3 --repo OWNER/name', ['pr', 'view', '3', '--repo', REPO]],
    ];
    for (const [command, argv] of cases) {
      const r = rig('canned');
      const out = await r.call(command);
      assert.equal(out.isError, false, command);
      assert.equal(out.text, 'canned');
      assert.deepEqual(r.seen[0]!.argv, argv, command);
      assert.equal(r.seen[0]!.env.GH_TOKEN, 'tok-secret');
      assert.equal(r.seen[0]!.env.GH_REPO, REPO);
      assert.ok(!r.seen[0]!.argv.join(' ').includes('tok-secret'));
    }
  });

  it('forwards an identical argv with or without the prefix', async () => {
    const a = rig();
    const b = rig();
    await a.call('gh pr view 12');
    await b.call('pr view 12');
    assert.deepEqual(a.seen[0]!.argv, b.seen[0]!.argv);
  });

  it('blocks everything else without calling env or run', async () => {
    const bad = [
      'auth token', 'pr close 3', 'pr create', 'repo delete', 'secret list', 'workflow run x', 'pr merge 3 --admin', 'pr merge 3 --auto',
      'pr merge 3 --delete-branch', 'pr view 3 --web', 'api -X POST repos/owner/name/issues', 'api repos/owner/name/issues -f title=x',
      'api repos/owner/name/issues --input x', 'api graphql', 'api repos/other/repo', 'api repos/owner/name/../../x', 'pr view 3 --repo other/repo',
      'pr view https://github.com/other/repo/pull/3', 'pr list -L 500', 'pr merge feature', 'pr merge 3 --squash --rebase', 'repo view other/repo',
    ];
    for (const command of bad) {
      const r = rig();
      const out = await r.call(command);
      assert.ok(out.isError, command);
      assert.equal(r.seen.length, 0, command);
      assert.equal(r.envCalls(), 0, command);
    }
    assert.match((checkGhArgs(['auth', 'token'], REPO) as { error: string }).error, /^gh auth token is not allowed; allowed: /);
    assert.equal((checkGhArgs(['pr', 'view', '3', '--repo', 'x/y'], REPO) as { error: string }).error, `only ${REPO} is allowed`);
    assert.ok(Object.keys(GH_ALLOWED).includes('pr merge'));
  });

  it('merges: squash by default, keeps options, records, and reports a refusal', async () => {
    const r = rig('merged ok');
    const out = await r.call('gh pr merge 7');
    assert.deepEqual(r.seen[0]!.argv, ['pr', 'merge', '7', '--squash', '--repo', REPO]);
    assert.ok(out.text.startsWith('#7 merged (squash)'));
    assert.deepEqual(r.updates, ['PR #7: merged']);
    await r.call('pr merge 8 --merge --match-head-commit abc');
    assert.deepEqual(r.seen[1]!.argv, ['pr', 'merge', '8', '--merge', '--match-head-commit', 'abc', '--repo', REPO]);

    const f = rig('Pull request is not mergeable: checks failing', 1);
    const bad = await f.call('pr merge 7');
    assert.ok(bad.isError);
    assert.ok(bad.text.startsWith('GitHub refused to merge #7:'));
    assert.match(bad.text, /not mergeable/);
    assert.deepEqual(f.updates, []);
  });

  it('reports a failed read', async () => {
    const out = await rig('boom', 1).call('pr view 99');
    assert.ok(out.isError);
    assert.equal(out.text, 'gh pr view failed (exit 1): boom');
  });

  it('refuses without an app, or when the app is not installed', async () => {
    setGitHubApp(undefined);
    const seen: string[][] = [];
    const t = createGitHubTool(REPO, () => {}, { run: async (a) => { seen.push(a); return { exitCode: 0, output: '', timedOut: false }; } });
    const r = (await t.handler({ command: 'pr view 1' }, {})) as Reply;
    assert.equal(r.isError, true);
    assert.match(r.content[0]!.text, /none is registered/);
    assert.equal(seen.length, 0);
    const n = rig('x', 0, { GIT_CONFIG_COUNT: '0' });
    const out = await n.call('pr view 1');
    assert.equal(out.text, 'the GitHub App is not installed on owner');
    assert.equal(n.seen.length, 0);
  });

  it('gets the token from the registered app', async () => {
    setGitHubApp({ env: async (owner?: string) => ({ GH_TOKEN: `tok-secret-${owner}` }), identity: async () => ({ name: 'n', email: 'e' }) } as never);
    const seen: Seen[] = [];
    const t = createGitHubTool(REPO, () => {}, { run: async (argv, o) => { seen.push({ argv, env: o.env }); return { exitCode: 0, output: 'fine', timedOut: false }; } });
    await t.handler({ command: 'pr view 1' }, {});
    assert.equal(seen[0]!.env.GH_TOKEN, 'tok-secret-owner');
  });

  it('redacts the token on success and failure and caps output', async () => {
    const leak = 'x tok-secret y ghs_abcdefghijklmnopqrstuv z';
    for (const code of [0, 1]) {
      const out = await rig(leak, code).call('pr view 1');
      assert.ok(!out.text.includes('tok-secret') && !out.text.includes('ghs_'), out.text);
      assert.ok(out.text.includes('[token]'));
    }
    const big = await rig('a'.repeat(60_000)).call('pr diff 1');
    assert.ok(big.text.endsWith('(output cut at 50000 characters)'));
    assert.ok(big.text.length < 50_100);
    assert.equal(redactSecrets('a tok b ghp_abcdefghijklmnopqrstuvwx', ['tok']), 'a [token] b [token]');
  });
});
