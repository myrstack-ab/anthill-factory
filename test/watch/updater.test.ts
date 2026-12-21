import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { exec } from '../../src/exec.js';
import type { ExecResult } from '../../src/exec.js';
import {
  VERIFY_COMMANDS,
  VERIFY_ENV_REMOVED,
  createUpdater,
  refusedLogPath,
  runUpdateCycle,
  shortSha,
  verifyWorktreePath,
} from '../../src/watch/updater.js';
import type { ApplyResult, CheckResult, CycleListener, ExecFn, Updater } from '../../src/watch/updater.js';
import { commitToOrigin, gitOut, makeFixture, normPath } from '../fixture.js';
import type { Fixture } from '../fixture.js';

const OK: ExecResult = { exitCode: 0, output: '', timedOut: false };

function failed(output: string): ExecResult {
  return { exitCode: 1, output, timedOut: false };
}

/** Where a command ran: the checkout (`root`), a verify worktree (`verify`), or the path itself. */
type Where = 'root' | 'verify' | string;

interface Harness {
  fx: Fixture;
  /** The factory's own checkout: a clone of the fixture origin, `main` tracking `origin/main`. */
  checkout: string;
  /**
   * Every command the updater ran as `<where>: <command>`, and the listener's
   * `drain` / `start`, in one sequence.
   */
  events: string[];
  logs: string[];
  notices: string[];
  /** The HEAD of the verify worktree each time `npm test` ran in it. */
  verifiedHeads: string[];
  /** The `env` option of each verify command, in order. */
  verifyEnvs: (Record<string, string | undefined> | undefined)[];
  /**
   * Scripts a command's result. Git commands without a script run for real;
   * npm commands without a script succeed without running.
   */
  script: (command: string, where: Where) => ExecResult | undefined;
  exec: ExecFn;
  listener: CycleListener;
  web: CycleListener;
  newUpdater(): Updater;
  cycle(updater: Updater): Promise<CheckResult | ApplyResult>;
  head(): string;
}

let harness: Harness | undefined;

afterEach(async () => {
  await harness?.fx.cleanup();
  harness = undefined;
});

async function makeHarness(label: string): Promise<Harness> {
  const fx = await makeFixture(label);
  gitOut(fx.root, ['clone', '--quiet', fx.origin, 'checkout']);
  const checkout = join(fx.root, 'checkout');
  const events: string[] = [];
  const logs: string[] = [];
  const notices: string[] = [];
  const verifiedHeads: string[] = [];
  const verifyEnvs: Harness['verifyEnvs'] = [];

  const where = (cwd: string): Where => {
    const path = normPath(cwd);
    if (path === normPath(checkout)) return 'root';
    if (path.includes('/watch/verify/')) return 'verify';
    return cwd;
  };

  const h: Harness = {
    fx,
    checkout,
    events,
    logs,
    notices,
    verifiedHeads,
    verifyEnvs,
    script: () => undefined,
    exec: async (command, options) => {
      const at = where(options.cwd);
      events.push(`${at}: ${command}`);
      const scripted = h.script(command, at);
      if (command.startsWith('git ')) return scripted ?? exec(command, options);
      if (command.startsWith('npm ')) {
        if (at === 'verify') verifyEnvs.push(options.env);
        if (at === 'verify' && command === 'npm test') verifiedHeads.push(gitOut(options.cwd, ['rev-parse', 'HEAD']));
        return scripted ?? OK;
      }
      throw new Error(`unexpected command: ${command}`);
    },
    listener: {
      drain: async () => {
        events.push('drain');
      },
      start: () => {
        events.push('start');
      },
    },
    web: {
      drain: async () => {
        events.push('web drain');
      },
      start: () => {
        events.push('web start');
      },
    },
    newUpdater: () => createUpdater({ root: checkout, home: fx.home, exec: h.exec, log: (text) => logs.push(text) }),
    cycle: (updater) =>
      runUpdateCycle({
        updater,
        listener: h.listener,
        web: h.web,
        log: (text) => logs.push(text),
        notify: async (text) => {
          notices.push(text);
        },
      }),
    head: () => gitOut(checkout, ['rev-parse', 'HEAD']),
  };
  harness = h;
  return h;
}

function indexOf(events: string[], predicate: (event: string) => boolean, what: string): number {
  const index = events.findIndex(predicate);
  assert.ok(index >= 0, `${what} not found in:\n${events.join('\n')}`);
  return index;
}

const isNpm = (event: string): boolean => /^\S+: npm /.test(event);
const isVerifyCommand = (event: string): boolean => event.startsWith('verify: npm ');
const isMerge = (event: string): boolean => event.startsWith('root: git merge --ff-only');

describe('update check (WATCH_SPEC §4)', () => {
  it('no update: an up-to-date checkout is skipped without verifying, draining or restarting', async () => {
    const h = await makeHarness('watch-noupdate');
    const before = h.head();
    const result = await h.cycle(h.newUpdater());

    assert.equal(result.kind, 'skip');
    assert.equal(result.kind === 'skip' && result.reason, 'up-to-date');
    assert.equal(h.head(), before);
    assert.deepEqual(h.events.filter(isNpm), []);
    assert.ok(!h.events.some((e) => /drain|start/.test(e) && !e.includes(': ')), h.events.join('\n'));
    assert.ok(!h.events.some(isMerge));
    assert.deepEqual(h.notices, []);
    assert.ok(h.events.includes('root: git fetch'), 'the upstream is fetched');
  });

  it('an update is verified in a temporary worktree at the new sha, then drained, fast-forwarded and restarted, in that order', async () => {
    const h = await makeHarness('watch-update');
    const from = h.head();
    const to = await commitToOrigin(h.fx, { write: { 'README.md': '# fake project, updated\n' } }, 'Update README');

    const result = await h.cycle(h.newUpdater());

    assert.deepEqual(result, { kind: 'applied', from, to, npmCi: false, watchChanged: false });
    assert.equal(h.head(), to);

    // The verify commands ran in order, in a worktree at the new sha.
    assert.deepEqual(
      h.events.filter(isVerifyCommand).map((event) => event.replace(/^verify: /, '')),
      [...VERIFY_COMMANDS],
    );
    assert.deepEqual(h.verifiedHeads, [to]);
    const worktreeAdd = indexOf(h.events, (e) => e.startsWith('root: git worktree add --detach'), 'worktree add');
    assert.ok(h.events[worktreeAdd]!.endsWith(to), h.events[worktreeAdd]);

    // Order: verify → drain → merge → start.
    const lastVerify = h.events.map(isVerifyCommand).lastIndexOf(true);
    const drain = indexOf(h.events, (e) => e === 'drain', 'drain');
    const merge = indexOf(h.events, isMerge, 'merge');
    const start = indexOf(h.events, (e) => e === 'start', 'start');
    assert.ok(lastVerify < drain, 'verification ends before the drain');
    assert.ok(drain < merge, 'the listener is drained before the merge');
    assert.ok(merge < start, 'the listener is started after the merge');
    const webDrain = indexOf(h.events, (e) => e === 'web drain', 'web drain');
    const webStart = indexOf(h.events, (e) => e === 'web start', 'web start');
    assert.ok(drain < webDrain && webDrain < merge, 'the web server is drained after the listener, before the merge');
    assert.ok(merge < webStart, 'the web server is started after the merge');
    assert.equal(h.events[merge], `root: git merge --ff-only ${to}`);

    // The worktree is gone; the notice names both short shas.
    assert.equal(existsSync(verifyWorktreePath(h.fx.home, to)), false);
    assert.equal(gitOut(h.checkout, ['worktree', 'list', '--porcelain']).split(/\r?\n/).filter((l) => l.startsWith('worktree ')).length, 1);
    assert.deepEqual(h.notices, [`factory watch: updated ${shortSha(from)} → ${shortSha(to)}`]);

    // The next cycle finds nothing to do.
    const again = await h.cycle(h.newUpdater());
    assert.equal(again.kind === 'skip' && again.reason, 'up-to-date');
  });

  it('the verify commands run without the credentials the watch holds', async () => {
    const h = await makeHarness('watch-verify-env');
    await commitToOrigin(h.fx, { write: { 'README.md': '# fake project, updated\n' } }, 'Update README');

    await h.cycle(h.newUpdater());

    assert.equal(h.verifyEnvs.length, VERIFY_COMMANDS.length);
    for (const env of h.verifyEnvs) {
      for (const name of VERIFY_ENV_REMOVED) {
        assert.ok(env !== undefined && name in env && env[name] === undefined, `${name} is removed`);
      }
    }
  });

  it('apply fast-forwards to the verified sha even when @{u} has moved since', async () => {
    const h = await makeHarness('watch-moved');
    const updater = h.newUpdater();
    const verified = await commitToOrigin(h.fx, { write: { 'a.txt': 'a\n' } }, 'A');
    const check = await updater.check();
    assert.equal(check.kind, 'update');
    assert.ok(check.kind === 'update');

    const later = await commitToOrigin(h.fx, { write: { 'b.txt': 'b\n' } }, 'B');
    gitOut(h.checkout, ['fetch', '--quiet']);
    const applied = await updater.apply(check.from, check.to);

    assert.equal(applied.kind, 'applied');
    assert.equal(h.head(), verified);
    assert.notEqual(h.head(), later);
  });

  it('verification runs the config check, and a failing check refuses the sha (FAC-33)', async () => {
    assert.equal(VERIFY_COMMANDS[VERIFY_COMMANDS.length - 1], 'npm run check-config');
    const h = await makeHarness('watch-config-check');
    const before = h.head();
    const bad = await commitToOrigin(h.fx, { write: { 'README.md': '# broken config\n' } }, 'Break the config');
    h.script = (command, at) => (at === 'verify' && command === 'npm run check-config' ? failed('projects/x.yml: name: wrong\n') : undefined);
    const result = await h.cycle(h.newUpdater());
    assert.equal(result.kind, 'refused');
    assert.equal(result.kind === 'refused' && result.command, 'npm run check-config');
    assert.equal(h.head(), before);
    assert.ok(!h.events.some((e) => e.endsWith('drain') || e.endsWith('start')));
    assert.ok(h.notices[0]!.includes(`refused ${shortSha(bad)}`));
  });

  it('a sha that fails verification is refused: logged to <home>/watch/refused/<sha>.log, notified, never retried, never drained', async () => {
    const h = await makeHarness('watch-refused');
    const before = h.head();
    const bad = await commitToOrigin(h.fx, { write: { 'README.md': '# broken\n' } }, 'Break it');
    h.script = (command, at) =>
      at === 'verify' && command === 'npm test' ? failed('not ok 1 - TEST-FAILURE-MARKER\n') : undefined;
    const updater = h.newUpdater();

    const first = await h.cycle(updater);
    const logFile = refusedLogPath(h.fx.home, bad);
    assert.deepEqual(first, { kind: 'refused', sha: bad, command: 'npm test', logFile });
    const recorded = readFileSync(logFile, 'utf8');
    assert.ok(recorded.startsWith('npm test'), recorded);
    assert.ok(recorded.includes('TEST-FAILURE-MARKER'), recorded);
    assert.ok(h.logs.some((line) => line.includes(`refused ${shortSha(bad)}`) && line.includes('TEST-FAILURE-MARKER')), h.logs.join('\n'));
    assert.equal(h.notices.length, 1);
    assert.ok(h.notices[0]!.includes(`refused ${shortSha(bad)}`) && h.notices[0]!.includes(logFile), h.notices[0]);
    assert.ok(!h.events.some((e) => e.endsWith('drain') || e.endsWith('start')));
    assert.equal(h.head(), before);
    assert.equal(existsSync(verifyWorktreePath(h.fx.home, bad)), false, 'the verify worktree is removed');
    assert.ok(updater.refused.has(bad));

    const verifyRuns = h.events.filter(isVerifyCommand).length;
    const second = await h.cycle(updater);
    assert.deepEqual(second, { kind: 'skip', reason: 'refused-before', head: before, upstream: bad });
    assert.equal(h.events.filter(isVerifyCommand).length, verifyRuns, 'the refused sha is not verified again');
    assert.equal(h.notices.length, 1, 'no second notice');
    assert.equal(h.head(), before);
  });

  it('a refused-log file on disk refuses the sha for a new watch process too', async () => {
    const h = await makeHarness('watch-refused-disk');
    const bad = await commitToOrigin(h.fx, { write: { 'README.md': '# broken\n' } }, 'Break it');
    h.script = (command, at) => (at === 'verify' && command === 'npm run typecheck' ? failed('error TS2322') : undefined);
    const first = await h.cycle(h.newUpdater());
    assert.equal(first.kind, 'refused');

    h.script = () => undefined; // even a now-passing verification is not attempted
    const verifyRuns = h.events.filter(isVerifyCommand).length;
    const fresh = h.newUpdater();
    const result = await h.cycle(fresh);
    assert.equal(result.kind === 'skip' && result.reason, 'refused-before');
    assert.equal(h.events.filter(isVerifyCommand).length, verifyRuns);
    assert.ok(fresh.refused.has(bad));
  });

  it('verification stops at the first failing command', async () => {
    const h = await makeHarness('watch-refused-ci');
    await commitToOrigin(h.fx, { write: { 'README.md': '# x\n' } }, 'X');
    h.script = (command, at) => (at === 'verify' && command === 'npm ci' ? failed('npm ERR! ci') : undefined);
    const result = await h.cycle(h.newUpdater());
    assert.equal(result.kind === 'refused' && result.command, 'npm ci');
    assert.deepEqual(h.events.filter(isVerifyCommand), ['verify: npm ci']);
  });

  it('a newer upstream sha past a refused one is verified and applied', async () => {
    const h = await makeHarness('watch-refused-then-fixed');
    await commitToOrigin(h.fx, { write: { 'README.md': '# broken\n' } }, 'Break it');
    h.script = (command, at) => (at === 'verify' && command === 'npm test' ? failed('boom') : undefined);
    const updater = h.newUpdater();
    assert.equal((await h.cycle(updater)).kind, 'refused');

    const fixed = await commitToOrigin(h.fx, { write: { 'README.md': '# fixed\n' } }, 'Fix it');
    h.script = () => undefined;
    const result = await h.cycle(updater);
    assert.equal(result.kind, 'applied');
    assert.equal(h.head(), fixed);
  });

  it('a checkout with uncommitted changes to tracked files is skipped, logged once per upstream sha', async () => {
    const h = await makeHarness('watch-dirty');
    const before = h.head();
    await commitToOrigin(h.fx, { write: { 'a.txt': 'a\n' } }, 'A');
    await writeFile(join(h.checkout, 'README.md'), '# local edit\n', 'utf8');
    const updater = h.newUpdater();

    const first = await h.cycle(updater);
    const second = await h.cycle(updater);
    assert.equal(first.kind === 'skip' && first.reason, 'dirty');
    assert.equal(second.kind === 'skip' && second.reason, 'dirty');
    const dirtyLines = (): number => h.logs.filter((line) => line.includes('uncommitted changes')).length;
    assert.equal(dirtyLines(), 1);

    await commitToOrigin(h.fx, { write: { 'b.txt': 'b\n' } }, 'B');
    await h.cycle(updater);
    assert.equal(dirtyLines(), 2, 'a new upstream sha is logged again');

    assert.deepEqual(h.events.filter(isNpm), []);
    assert.ok(!h.events.includes('drain') && !h.events.includes('web drain'));
    assert.equal(h.head(), before);
    assert.equal(readFileSync(join(h.checkout, 'README.md'), 'utf8'), '# local edit\n');
  });

  it('untracked files do not make the checkout dirty', async () => {
    const h = await makeHarness('watch-untracked');
    const to = await commitToOrigin(h.fx, { write: { 'a.txt': 'a\n' } }, 'A');
    await writeFile(join(h.checkout, 'scratch.txt'), 'local\n', 'utf8');
    const result = await h.cycle(h.newUpdater());
    assert.equal(result.kind, 'applied');
    assert.equal(h.head(), to);
  });

  it('a diverged checkout is skipped, logged once per new upstream sha', async () => {
    const h = await makeHarness('watch-diverged');
    await writeFile(join(h.checkout, 'local.txt'), 'local\n', 'utf8');
    gitOut(h.checkout, ['add', '-A']);
    gitOut(h.checkout, ['commit', '--quiet', '-m', 'Local commit']);
    const local = h.head();
    await commitToOrigin(h.fx, { write: { 'a.txt': 'a\n' } }, 'A');
    const updater = h.newUpdater();

    const first = await h.cycle(updater);
    const second = await h.cycle(updater);
    assert.equal(first.kind === 'skip' && first.reason, 'diverged');
    assert.equal(second.kind === 'skip' && second.reason, 'diverged');
    const divergedLines = (): number => h.logs.filter((line) => line.includes('diverged')).length;
    assert.equal(divergedLines(), 1);

    await commitToOrigin(h.fx, { write: { 'b.txt': 'b\n' } }, 'B');
    await h.cycle(updater);
    assert.equal(divergedLines(), 2, 'a new upstream sha is logged again');

    assert.deepEqual(h.events.filter(isNpm), []);
    assert.ok(!h.events.includes('drain') && !h.events.includes('web drain'));
    assert.equal(h.head(), local);
  });

  it('a checkout ahead of its upstream is not updated', async () => {
    const h = await makeHarness('watch-ahead');
    await writeFile(join(h.checkout, 'local.txt'), 'local\n', 'utf8');
    gitOut(h.checkout, ['add', '-A']);
    gitOut(h.checkout, ['commit', '--quiet', '-m', 'Local commit']);
    const local = h.head();
    const result = await h.cycle(h.newUpdater());
    assert.equal(result.kind === 'skip' && result.reason, 'diverged');
    assert.equal(h.head(), local);
    assert.deepEqual(h.events.filter(isNpm), []);
  });

  it('a detached HEAD, a branch without upstream and a failed fetch each skip the cycle', async () => {
    const h = await makeHarness('watch-skips');
    await commitToOrigin(h.fx, { write: { 'a.txt': 'a\n' } }, 'A');

    gitOut(h.checkout, ['checkout', '--quiet', '--detach']);
    const detached = await h.newUpdater().check();
    assert.equal(detached.kind === 'skip' && detached.reason, 'detached');
    assert.ok(detached.kind === 'skip' && detached.detail?.includes('detached'));

    gitOut(h.checkout, ['checkout', '--quiet', '-b', 'local-only']);
    const noUpstream = await h.newUpdater().check();
    assert.equal(noUpstream.kind === 'skip' && noUpstream.reason, 'no-upstream');

    gitOut(h.checkout, ['checkout', '--quiet', 'main']);
    h.script = (command) => (command === 'git fetch' ? failed('fatal: unable to access the remote') : undefined);
    const fetchFailed = await h.newUpdater().check();
    assert.equal(fetchFailed.kind === 'skip' && fetchFailed.reason, 'fetch-failed');
    assert.ok(h.logs.some((line) => line.includes('fatal: unable to access the remote')), h.logs.join('\n'));
    assert.ok(fetchFailed.kind === 'skip' && fetchFailed.detail?.includes('fatal: unable to access the remote'));

    assert.deepEqual(h.events.filter(isNpm), []);
  });

  it('git that cannot run in the checkout (e.g. its directory is gone) is git-failed, not detached', async () => {
    const h = await makeHarness('watch-git-failed');
    h.script = (command) => (command.startsWith('git rev-parse') ? { exitCode: -1, output: 'spawn /bin/sh ENOENT\n', timedOut: false } : undefined);
    const result = await h.newUpdater().check();
    assert.equal(result.kind === 'skip' && result.reason, 'git-failed');
    assert.ok(result.kind === 'skip' && result.detail?.includes('spawn /bin/sh ENOENT'), JSON.stringify(result));
    assert.ok(!h.logs.some((line) => line.includes('detached')), h.logs.join('\n'));
  });
});

describe('applying an update (WATCH_SPEC §4 step 7)', () => {
  it('npm ci runs in the checkout when package-lock.json changed', async () => {
    const h = await makeHarness('watch-lockfile');
    const from = h.head();
    const to = await commitToOrigin(h.fx, { write: { 'package-lock.json': '{ "lockfileVersion": 3 }\n' } }, 'Lockfile');
    const result = await h.cycle(h.newUpdater());

    assert.deepEqual(result, { kind: 'applied', from, to, npmCi: true, watchChanged: false });
    const merge = indexOf(h.events, isMerge, 'merge');
    const install = indexOf(h.events, (e) => e === 'root: npm ci', 'npm ci in the checkout');
    const start = indexOf(h.events, (e) => e === 'start', 'start');
    assert.ok(merge < install && install < start, h.events.join('\n'));
    assert.equal(h.events.filter((e) => e === 'root: npm ci').length, 1);
  });

  it('no npm ci runs in the checkout when package-lock.json did not change', async () => {
    const h = await makeHarness('watch-no-lockfile');
    await commitToOrigin(h.fx, { write: { 'src/greet.js': 'module.exports = () => 1;\n' } }, 'Source only');
    const result = await h.cycle(h.newUpdater());
    assert.equal(result.kind === 'applied' && result.npmCi, false);
    assert.deepEqual(h.events.filter((e) => e.startsWith('root: npm')), []);
  });

  it('a failed npm ci after the fast-forward is logged and notified, and the listener is started anyway', async () => {
    const h = await makeHarness('watch-ci-fails');
    const to = await commitToOrigin(h.fx, { write: { 'package-lock.json': '{}\n' } }, 'Lockfile');
    h.script = (command, at) => (at === 'root' && command === 'npm ci' ? failed('npm ERR! INSTALL-FAILURE') : undefined);
    const result = await h.cycle(h.newUpdater());

    assert.equal(result.kind, 'failed');
    assert.ok(result.kind === 'failed' && result.error.includes('INSTALL-FAILURE'));
    assert.equal(h.head(), to, 'the checkout holds the fast-forward');
    const install = indexOf(h.events, (e) => e === 'root: npm ci', 'npm ci');
    const start = indexOf(h.events, (e) => e === 'start', 'start');
    assert.ok(install < start);
    assert.equal(h.notices.length, 1);
    assert.ok(h.notices[0]!.includes('failed') && h.notices[0]!.includes('INSTALL-FAILURE'), h.notices[0]);
    assert.ok(h.logs.some((line) => line.includes(`update to ${shortSha(to)} failed`)), h.logs.join('\n'));
  });

  it('an update touching src/watch/ is reported as changing the watch itself', async () => {
    const h = await makeHarness('watch-self');
    await commitToOrigin(h.fx, { write: { 'src/watch/cli.ts': '// new watch\n' } }, 'Watch change');
    const result = await h.cycle(h.newUpdater());
    assert.equal(result.kind === 'applied' && result.watchChanged, true);
    assert.ok(h.logs.some((line) => line.includes('src/watch/')), h.logs.join('\n'));
    assert.ok(h.events.includes('start'), 'the listener still runs the new code');
    assert.ok(h.events.includes('web start'), 'the web server is started anyway');
    assert.ok(h.notices.some((n) => n.includes('updated') && n.includes('src/watch/')), h.notices.join('\n'));
  });
});
