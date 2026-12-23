import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type { SlackDirectory } from '../../src/channel/slack.js';
import { loadProjectConfig } from '../../src/config.js';
import type { ProjectConfig } from '../../src/config.js';
import type { TaskJob } from '../../src/dispatch/dispatcher.js';
import { onboardProjectTool, parseChannelRef, parseRepoRef, tweakDescription } from '../../src/onboard/onboard.js';
import type { OnboardHost } from '../../src/onboard/onboard.js';
import type { ControllerSession } from '../../src/steps/controller.js';
import type { RunContext } from '../../src/types.js';
import { TS1, fakeProject, gitOut, makeFixture } from '../fixture.js';
import type { Fixture } from '../fixture.js';
import { fakeGitHub, makeFactoryOrigin } from './helpers.js';
import type { FakePr } from './helpers.js';

const fixtures: Fixture[] = [];
afterEach(async () => {
  while (fixtures.length > 0) await fixtures.pop()!.cleanup();
});

type Found = Extract<Awaited<ReturnType<SlackDirectory['channel']>>, { kind: 'found' }>;

interface Rig {
  fx: Fixture;
  factoryOrigin: string;
  ctx: RunContext;
  session: ControllerSession;
  pr: FakePr;
  activated: { project: ProjectConfig; channel: string }[];
  dispatched: TaskJob[];
  slackCalls: string[];
  call(args: Record<string, unknown>, host?: Partial<OnboardHost> | 'none'): Promise<{ text: string; isError: boolean }>;
  nothingChanged(): Promise<void>;
}

async function rig(label: string, options: { channel?: Awaited<ReturnType<SlackDirectory['channel']>>; workspace?: { id?: string; name?: string }; threadChannel?: string; project?: string } = {}): Promise<Rig> {
  const fx = await makeFixture(label);
  fixtures.push(fx);
  const factoryOrigin = await makeFactoryOrigin(fx);
  const found: Found = { kind: 'found', name: 'acme-dev', teamId: 'T1', isMember: true, archived: false };
  const slackCalls: string[] = [];
  const slack: SlackDirectory = {
    async workspace() {
      slackCalls.push('workspace');
      return options.workspace ?? { id: 'T1', name: 'Acme' };
    },
    async channel(id) {
      slackCalls.push(`channel ${id}`);
      return options.channel ?? found;
    },
  };
  const pr = fakeGitHub();
  const activated: Rig['activated'] = [];
  const dispatched: TaskJob[] = [];
  const channels: Record<string, string> = { CFAC: 'anthill-factory', COTHER: 'portal' };
  const defaults: OnboardHost = {
    home: fx.home,
    isNameTaken: async (name) => Object.values(channels).includes(name) || existsSync(join(factoryOrigin, 'projects', `${name}.yml`)) || gitOut(factoryOrigin, ['branch', '--list', `factory/onboard-${name}`]) !== '',
    channelProject: (id) => channels[id],
    slack,
    remoteFor: (repo) => (repo === 'acme/widget' ? fx.origin : join(fx.root, 'nonexistent')),
    factoryRemote: factoryOrigin,
    github: pr.github,
    activate: async (project, channel) => {
      activated.push({ project, channel });
    },
    dispatch: (job) => {
      dispatched.push(job);
      return 'queued';
    },
  };
  const ctx = {
    factory: { home: fx.home, taskPrefix: 'FAC', slack: { channels, triggers: [] }, models: {}, dryRun: true },
    project: fakeProject({ name: options.project ?? 'anthill-factory', repo: 'owner/anthill-factory', base: 'main' }),
    channel: fx.channel,
    thread: { channel: options.threadChannel ?? 'CFAC', threadTs: TS1 },
    tasks: fx.tasks,
  } as unknown as RunContext;
  const session: ControllerSession = { keys: [], requestedBy: 'U9', request: 'onboard', updates: [], resumes: new Map(), stops: new Map(), files: [] };
  return {
    fx,
    factoryOrigin,
    ctx,
    session,
    pr,
    activated,
    dispatched,
    slackCalls,
    async call(args, host = {}) {
      const tool = onboardProjectTool(ctx, session, host === 'none' ? {} : { onboard: { ...defaults, ...host } }, TS1);
      const result = (await tool.handler(args, {})) as { content: { text: string }[]; isError?: boolean };
      return { text: result.content.map((c) => c.text).join('\n'), isError: result.isError === true };
    },
    async nothingChanged() {
      assert.equal(gitOut(factoryOrigin, ['branch', '--list', 'factory/onboard-*']), '');
      assert.equal(pr.opened.length, 0);
      assert.equal(activated.length, 0);
      assert.equal(dispatched.length, 0);
      assert.equal((await fx.tasks.list()).length, 0);
      assert.equal(session.updates.length, 0);
    },
  };
}

const GOOD = { repo: 'acme/widget', channel: '<#C123ABC|acme-dev>', name: 'acme', commands: { install: 'node -e 0', build: 'node check.js FAIL_BUILD' } };

describe('parseRepoRef and parseChannelRef (FAC-61)', () => {
  it('accepts the usual shapes and rejects others', () => {
    for (const raw of ['acme/widget', 'https://github.com/acme/widget', 'https://github.com/acme/widget.git', 'git@github.com:acme/widget.git']) assert.equal(parseRepoRef(raw), 'acme/widget', raw);
    assert.ok(typeof parseRepoRef('widget') === 'object');
    assert.ok(typeof parseRepoRef('https://example.com/a/b/c') === 'object');
    assert.equal(parseChannelRef('C123ABC'), 'C123ABC');
    assert.equal(parseChannelRef('<#C123ABC|acme-dev>'), 'C123ABC');
    assert.equal(parseChannelRef('https://acme.slack.com/archives/C123ABC'), 'C123ABC');
    assert.ok(typeof parseChannelRef('#general') === 'object');
  });
});

describe('onboard_project (FAC-61)', () => {
  it('refuses outside the factory channel and changes nothing', async () => {
    const other = await rig('onb-gate-channel', { threadChannel: 'COTHER' });
    const refused = await other.call(GOOD);
    assert.equal(refused.isError, true);
    assert.match(refused.text, /works only in the anthill-factory channel/);
    await other.nothingChanged();
    assert.deepEqual(other.slackCalls, []);

    const notFactory = await rig('onb-gate-project', { project: 'portal' });
    const second = await notFactory.call(GOOD);
    assert.match(second.text, /works only in the anthill-factory channel/);
    await notFactory.nothingChanged();

    const noHost = await rig('onb-gate-host');
    assert.match((await noHost.call(GOOD, 'none')).text, /works only in the anthill-factory channel/);
    await noHost.nothingChanged();
  });

  it('rejects bad input with a clear message and registers nothing', async () => {
    const cases: { label: string; args: Record<string, unknown>; options?: Parameters<typeof rig>[1]; host?: Partial<OnboardHost>; message: RegExp }[] = [
      { label: 'bad repo', args: { ...GOOD, repo: 'widget' }, message: /not a repository/ },
      { label: 'bad channel', args: { ...GOOD, channel: '#general' }, message: /not a Slack channel/ },
      { label: 'bad name', args: { ...GOOD, name: 'Bad Name' }, message: /bad project name/ },
      { label: 'unreachable', args: { ...GOOD, repo: 'acme/nowhere' }, message: /repo acme\/nowhere is unreachable or not a git repository/ },
      { label: 'missing channel', args: GOOD, options: { channel: { kind: 'missing' } }, message: /does not exist or the bot cannot see it/ },
      { label: 'scope', args: GOOD, options: { channel: { kind: 'error', error: 'missing_scope' } }, message: /missing_scope.*channels:read/ },
      { label: 'archived', args: GOOD, options: { channel: { kind: 'found', name: 'x', isMember: true, archived: true } }, message: /archived/ },
      { label: 'other workspace', args: GOOD, options: { channel: { kind: 'found', name: 'x', teamId: 'T9', isMember: true, archived: false } }, message: /not in the Acme workspace/ },
      { label: 'linked', args: { ...GOOD, channel: 'COTHER' }, message: /already linked to portal/ },
      { label: 'name in channels', args: { ...GOOD, name: 'portal' }, message: /project name portal is already in use/ },
      { label: 'name file', args: { ...GOOD, name: 'anthill-factory' }, message: /already in use/ },
      { label: 'unknown base', args: { ...GOOD, base: 'nope' }, message: /has no base branch nope/ },
    ];
    for (const c of cases) {
      const r = await rig(`onb-reject-${c.label.replace(/ /g, '-')}`, c.options);
      const result = await r.call(c.args, c.host);
      assert.equal(result.isError, true, c.label);
      assert.match(result.text, /^not onboarded: /, c.label);
      assert.match(result.text, c.message, c.label);
      await r.nothingChanged();
    }
  });

  it('rejects a repository with no commits and a directory that is not a git repository', async () => {
    const empty = await rig('onb-empty');
    const emptyRepo = join(empty.fx.root, 'empty');
    await mkdir(emptyRepo, { recursive: true });
    gitOut(emptyRepo, ['init', '-b', 'main']);
    const noCommits = await empty.call(GOOD, { remoteFor: () => emptyRepo });
    assert.match(noCommits.text, /no commits/);
    await empty.nothingChanged();

    const plain = await rig('onb-plain');
    const dir = join(plain.fx.root, 'plain');
    await mkdir(dir, { recursive: true });
    const notGit = await plain.call(GOOD, { remoteFor: () => dir });
    assert.match(notGit.text, /unreachable or not a git repository/);
    await plain.nothingChanged();
  });

  it('rejects a name whose onboarding branch exists', async () => {
    const r = await rig('onb-branch');
    gitOut(r.factoryOrigin, ['branch', 'factory/onboard-acme']);
    const result = await r.call(GOOD);
    assert.match(result.text, /project name acme is already in use/);
    assert.equal(r.pr.opened.length, 0);
    assert.equal(r.activated.length, 0);
  });

  it('registers, checks and reports', async () => {
    const r = await rig('onb-ok');
    const result = await r.call(GOOD);
    assert.equal(result.isError, false, result.text);
    assert.match(result.text, /onboarded acme: repo acme\/widget, base main, channel #acme-dev \(C123ABC\), workspace Acme/);
    assert.match(result.text, /https:\/\/github\.com\/owner\/anthill-factory\/pull\/7/);
    assert.match(result.text, /a restart drops it/);
    assert.match(result.text, /sanity check: passed/);
    assert.match(result.text, /dev-environment check: passed/);
    assert.match(result.text, /server changes needed: none/);
    assert.deepEqual(r.pr.opened, [{ repo: 'owner/anthill-factory', base: 'main', head: 'factory/onboard-acme', title: 'Onboard project acme' }]);
    assert.equal(r.activated.length, 1);
    assert.equal(r.activated[0]!.channel, 'C123ABC');
    assert.equal(r.activated[0]!.project.slackWorkspace, 'Acme');
    assert.deepEqual(r.session.updates, ['onboarded acme — config PR https://github.com/owner/anthill-factory/pull/7']);

    // The branch on the factory origin holds the config, with the comments of factory.yml kept.
    const factoryYml = gitOut(r.factoryOrigin, ['show', 'factory/onboard-acme:factory.yml']);
    assert.match(factoryYml, /# the factory/);
    assert.match(factoryYml, /# channel id → project name/);
    assert.match(factoryYml, /C123ABC: acme\s+# #acme-dev/);
    assert.match(factoryYml, /CFAC: anthill-factory/);
    const check = join(r.fx.root, 'check');
    await mkdir(join(check, 'projects'), { recursive: true });
    const projectYml = gitOut(r.factoryOrigin, ['show', 'factory/onboard-acme:projects/acme.yml']);
    await writeFile(join(check, 'projects', 'acme.yml'), projectYml);
    const loaded = await loadProjectConfig(join(check, 'projects', 'acme.yml'));
    assert.equal(loaded.slackWorkspace, 'Acme');
    assert.equal(loaded.repo, 'acme/widget');
    assert.equal(loaded.commands.build, 'node check.js FAIL_BUILD');
    assert.equal(gitOut(r.factoryOrigin, ['diff', '--name-only', 'main', 'factory/onboard-acme']).split('\n').sort().join(','), 'factory.yml,projects/acme.yml');
    // Throwaway worktrees are gone.
    assert.equal(existsSync(join(r.fx.home, 'worktrees', 'onboard-acme')), false);
    assert.equal(existsSync(join(r.fx.home, 'worktrees', 'onboard-acme-dev')), false);
  });

  it('records Myrstack when the workspace cannot be detected', async () => {
    const r = await rig('onb-myrstack', { workspace: {} });
    const result = await r.call(GOOD);
    assert.match(result.text, /workspace Myrstack/);
    assert.equal(r.activated[0]!.project.slackWorkspace, 'Myrstack');
  });

  it('reports a failing install as a server change and starts no tweak', async () => {
    const r = await rig('onb-install');
    const result = await r.call({ ...GOOD, commands: { install: 'nonexistent-cmd-xyz' } });
    assert.equal(result.isError, false);
    assert.match(result.text, /dev-environment check: FAILED/);
    assert.match(result.text, /install nonexistent-cmd-xyz on the factory server/);
    assert.match(result.text, /test tweak: not started/);
    assert.equal(r.dispatched.length, 0);
    assert.equal((await r.fx.tasks.list()).length, 0);
  });

  it('adds an invite to the server changes when the bot is not in the channel, and skips the check without commands', async () => {
    const r = await rig('onb-invite', { channel: { kind: 'found', name: 'acme-dev', teamId: 'T1', isMember: false, archived: false } });
    const result = await r.call({ repo: 'acme/widget', channel: 'C123ABC', name: 'acme' });
    assert.match(result.text, /invite the bot to #acme-dev/);
    assert.match(result.text, /skipped: no install or build command/);
  });

  it('starts the ANTHILL_FACTORY.md tweak', async () => {
    const r = await rig('onb-tweak');
    const result = await r.call(GOOD);
    const tasks = await r.fx.tasks.list();
    assert.equal(tasks.length, 1);
    const task = tasks[0]!;
    assert.equal(task.type, 'tweak');
    assert.equal(task.flow, 'one-shot');
    assert.equal(task.project, 'acme');
    assert.match(task.description, /ANTHILL_FACTORY\.md/);
    assert.match(task.description, /#acme-dev \(C123ABC\) in the Acme workspace/);
    assert.match(task.description, /Describe nothing about how the factory works/);
    assert.deepEqual(r.dispatched, [{ taskId: task.id, thread: r.ctx.thread }]);
    assert.match(result.text, new RegExp(`${task.id} started`));
  });

  it('blocks the tweak when the factory is full', async () => {
    const r = await rig('onb-full');
    await r.call(GOOD, { dispatch: () => 'full' });
    const task = (await r.fx.tasks.list())[0]!;
    assert.equal(task.status, 'blocked');
  });
});

describe('tweakDescription (FAC-61)', () => {
  it('names the file, the channel and the workspace, and forbids describing the factory', () => {
    const text = tweakDescription('acme-dev', 'C123ABC', 'Acme');
    assert.match(text, /`ANTHILL_FACTORY\.md`/);
    assert.match(text, /connected to the Anthill factory/);
    assert.match(text, /#acme-dev \(C123ABC\) in the Acme workspace/);
    assert.match(text, /Describe nothing about how the factory works/);
  });
});


