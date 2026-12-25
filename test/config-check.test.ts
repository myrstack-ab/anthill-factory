import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { checkConfigCommand, checkConfigTree, checkFactoryConfig, checkProjectConfig, problemLines } from '../src/config-check.js';
import { makeTmpDir, removeTmpDir } from './tmp.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CLI = join(REPO_ROOT, 'src', 'cli.ts');
const TSX_LOADER = pathToFileURL(join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href;

const FACTORY_YML = [
  'task-prefix: FAC',
  'slack:',
  '  channels:',
  '    C1: portal',
  'models:',
  '  extract: haiku',
  '  judge: sonnet',
  '  review: claude-sonnet-4-5',
  '',
].join('\n');

const PROJECT_YML = (name: string, extra = ''): string =>
  [`name: ${name}`, 'repo: acme/portal', 'base: main', 'limits:', '  files: 10', '  lines: 400', '  rewinds: 2', '  step-timeout-minutes: 20', extra, ''].join('\n');

let root: string;
let n = 0;

before(async () => {
  root = await makeTmpDir('config-check');
});
after(async () => {
  await removeTmpDir(root);
});

/** A fresh config tree: factory.yml and projects/portal.yml, with the given replacements. */
async function tree(options: { factory?: string; projects?: Record<string, string> } = {}): Promise<string> {
  const dir = join(root, `t${n++}`);
  await mkdir(join(dir, 'projects'), { recursive: true });
  await writeFile(join(dir, 'factory.yml'), options.factory ?? FACTORY_YML);
  for (const [name, text] of Object.entries(options.projects ?? { portal: PROJECT_YML('portal') })) {
    await writeFile(join(dir, 'projects', `${name}.yml`), text);
  }
  return join(dir, 'factory.yml');
}

/** The one problem of a tree, asserted to name `key`. */
async function onlyProblem(factoryFile: string, key: string): Promise<string> {
  const problems = await checkConfigTree(factoryFile);
  assert.equal(problems.length, 1, problemLines(problems).join('\n'));
  assert.equal(problems[0]!.key, key);
  return problems[0]!.message;
}

describe('config check (FAC-33)', () => {
  it('a valid tree has no problems', async () => {
    assert.deepEqual(await checkConfigTree(await tree()), []);
  });

  it("the repository's own config passes", async () => {
    const problems = await checkConfigTree(join(REPO_ROOT, 'factory.yml'));
    assert.deepEqual(problemLines(problems), []);
  });

  it('bad YAML is a problem of the file', async () => {
    const message = await onlyProblem(await tree({ factory: 'models: [unclosed\n' }), '(file)');
    assert.match(message, /YAML/);
  });

  it('an unknown key names the key', async () => {
    await onlyProblem(await tree({ projects: { portal: PROJECT_YML('portal', 'limit: 3') } }), 'limit');
  });

  it('a misspelled enum value names the key', async () => {
    await onlyProblem(await tree({ factory: `${FACTORY_YML}agents:\n  session: hot\n` }), 'agents.session');
    const extra = 'pr-watch:\n  conflict:\n    workflow: revisoin';
    const problems = await checkConfigTree(await tree({ projects: { portal: PROJECT_YML('portal', extra) } }));
    assert.ok(problems.some((p) => p.key === 'pr-watch.conflict.workflow'), problemLines(problems).join('\n'));
  });

  it('a project server name missing from factory.yml is reported (FAC-37)', async () => {
    const message = await onlyProblem(
      await tree({ factory: `${FACTORY_YML}mcp:\n  paper:\n    url: https://mcp.paper.design\n`, projects: { portal: PROJECT_YML('portal', 'mcp:\n  solution: [figma]') } }),
      'mcp.solution',
    );
    assert.match(message, /unknown server figma/);
  });

  it('an unknown model names the key', async () => {
    const message = await onlyProblem(await tree({ factory: FACTORY_YML.replace('judge: sonnet', 'judge: sonet') }), 'models.judge');
    assert.match(message, /sonet/);
  });

  it('a channel without a project file names the channel', async () => {
    const file = await tree({ factory: FACTORY_YML.replace('C1: portal', 'C1: ghost') });
    const message = await onlyProblem(file, 'slack.channels.C1');
    assert.match(message, /missing file .*ghost\.yml/);
  });

  it('a trigger workflow missing in its project names the key', async () => {
    const factory = `${FACTORY_YML}`.replace('    C1: portal', '    C1: portal\n  triggers:\n    - { project: portal, match: "x", workflow: debug }');
    await onlyProblem(await tree({ factory }), 'slack.triggers.0.workflow');
  });

  it('a name that differs from the file name is a problem', async () => {
    await onlyProblem(await tree({ projects: { portal: PROJECT_YML('porta') } }), 'name');
  });

  it('debug on anthill-factory is a problem', async () => {
    const file = await tree({
      factory: FACTORY_YML.replace('C1: portal', 'C1: anthill-factory'),
      projects: { 'anthill-factory': PROJECT_YML('anthill-factory', 'debug:\n  context: x') },
    });
    await onlyProblem(file, 'debug');
  });

  it('an unknown debug model names the key', async () => {
    const file = await tree({ projects: { portal: PROJECT_YML('portal', 'debug:\n  model: sonet') } });
    assert.deepEqual((await checkProjectConfig(join(dirname(file), 'projects', 'portal.yml'))).map((p) => p.key), ['debug.model']);
  });

  it('--project limits the check to one project file', async () => {
    const file = await tree({ projects: { portal: PROJECT_YML('portal'), bad: PROJECT_YML('wrong') } });
    assert.deepEqual(await checkConfigTree(file, { project: 'portal' }), []);
    assert.equal((await checkConfigTree(file, { project: 'bad' })).length, 1);
    assert.equal((await checkFactoryConfig(file)).length, 0);
  });
});

describe('check-config command', () => {
  it('returns 0 and prints ok lines for a clean tree', async () => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await checkConfigCommand(['--config', await tree()], (l) => out.push(l), (l) => err.push(l));
    assert.equal(code, 0);
    assert.equal(out.length, 2);
    assert.ok(out.every((l) => l.startsWith('ok ')));
    assert.deepEqual(err, []);
  });

  it('returns 2 and prints the problem lines', async () => {
    const err: string[] = [];
    const code = await checkConfigCommand(['--config', await tree({ factory: FACTORY_YML.replace('judge: sonnet', 'judge: sonet') })], () => {}, (l) => err.push(l));
    assert.equal(code, 2);
    assert.equal(err.length, 1);
    assert.match(err[0]!, /factory\.yml: models\.judge: unknown model sonet/);
  });

  it('reports a bad scheduled job file and exits 2; a good one passes (FAC-71)', async () => {
    const good = '---\nschedule: daily\noutcomes:\n  report: optional\ntoken-budget: 10\n---\nGo.\n';
    const file = await tree();
    const dir = join(dirname(file), 'projects', 'portal', 'jobs');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'good.md'), good);
    assert.deepEqual(problemLines(await checkConfigTree(file)), []);
    await writeFile(join(dir, 'bad.md'), good.replace('daily', '61 * * * *'));
    const err: string[] = [];
    assert.equal(await checkConfigCommand(['--config', file], () => {}, (l) => err.push(l)), 2);
    assert.equal(err.length, 1);
    assert.match(err[0]!, /bad\.md: schedule: /);
  });

  it('returns 2 for a usage error', async () => {
    const err: string[] = [];
    assert.equal(await checkConfigCommand(['--nope'], () => {}, (l) => err.push(l)), 2);
    assert.ok(err.length > 0);
  });

  it('runs as `factory check-config` and exits 0 or non-zero', async () => {
    const run = (config: string) =>
      spawnSync(process.execPath, ['--import', TSX_LOADER, CLI, 'check-config', '--config', config], { encoding: 'utf8', timeout: 120_000 });
    const good = run(await tree());
    assert.equal(good.status, 0, good.stderr);
    const bad = run(await tree({ factory: FACTORY_YML.replace('judge: sonnet', 'judge: sonet') }));
    assert.equal(bad.status, 2);
    assert.match(bad.stderr, /models\.judge/);
  });
});
