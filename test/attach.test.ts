import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createTaskStore } from '../src/tasks/store.js';
import type { TaskStore } from '../src/tasks/store.js';
import { createWorkDir } from '../src/work/workdir.js';
import { makeTmpDir, removeTmpDir } from './tmp.js';

// `factory attach <task-id> <slot> <path> [--config <factory.yml>]` (ROUTE_SPEC §3): attaches a
// document to an attachable slot of a task's work directory. The command touches only files, so
// every case spawns it against a temp home; nothing reaches Slack, GitHub or a model.

const cleanups: (() => Promise<void>)[] = [];

after(async () => {
  for (const cleanup of cleanups) await cleanup();
});

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const CLI = join(REPO_ROOT, 'src', 'cli.ts');
const TSX_LOADER = pathToFileURL(join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href;

const FACTORY_YML = `home: ./home
task-prefix: FAC
models:
  extract: no-such-model
  judge: no-such-model
  implement: no-such-model
  review: no-such-model
dry-run: true
`;

interface Rig {
  /** The directory holding `factory.yml` and the documents; the command runs there unless told otherwise. */
  root: string;
  config: string;
  /** The factory home the config points at. */
  home: string;
  tasks: TaskStore;
  /** `<root>/brief.md`, an existing document. */
  doc: string;
}

/** A temp directory with a `factory.yml` (home `<root>/home`), a task `FAC-1` and a document `brief.md`. */
async function rig(label: string): Promise<Rig> {
  const root = await makeTmpDir(label);
  cleanups.push(() => removeTmpDir(root));
  const config = join(root, 'factory.yml');
  await writeFile(config, FACTORY_YML, 'utf8');
  const home = join(root, 'home');
  const tasks = createTaskStore(home, 'FAC');
  await tasks.create({ title: 'Greet the world', type: 'tweak', project: 'fake', source: 'slack:C0123ABCD/1.0/1.0', description: 'd' });
  const doc = join(root, 'brief.md');
  await writeFile(doc, 'The brief. BRIEF-MARKER\n', 'utf8');
  return { root, config, home, tasks, doc };
}

interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function factory(cwd: string, args: string[]): CliResult {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_SSH_COMMAND: 'false', GIT_TERMINAL_PROMPT: '0' };
  for (const name of ['SLACK_BOT_TOKEN', 'SLACK_APP_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN']) delete env[name];
  const result = spawnSync(process.execPath, ['--import', TSX_LOADER, CLI, ...args], {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 120_000,
    windowsHide: true,
  });
  assert.equal(result.error, undefined, `the command could be started: ${String(result.error)}`);
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

/** The `factory: <message>` line of stderr. */
function factoryLine(result: CliResult): string {
  const line = result.stderr.split(/\r?\n/).find((text) => text.startsWith('factory: '));
  assert.ok(line !== undefined, `stderr has a "factory: " line:\n${result.stderr}`);
  return line;
}

/** A usage error: exit code 2, `factory: <message>` then the usage text on stderr, nothing on stdout. */
function assertUsageError(result: CliResult, message: string): void {
  assert.equal(result.code, 2, `exit code\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);
  assert.equal(factoryLine(result), `factory: ${message}`);
  assert.ok(result.stderr.includes('Usage:'), result.stderr);
  assert.ok(result.stderr.includes('factory attach <task-id> <slot> <path>'), result.stderr);
  assert.equal(result.stdout, '');
}

const attachFile = (r: Rig, slot = 'context', id = 'FAC-1'): string => join(r.home, 'work', id, `${slot}.attach`);

describe('factory attach — success (ROUTE_SPEC §3)', () => {
  it('attaches the document to the context slot: exit 0, "<ID>: <slot> ← <absolute path>", the slot reads the document', async () => {
    const r = await rig('attach-ok');
    const result = factory(r.root, ['attach', 'FAC-1', 'context', 'brief.md', '--config', r.config]);

    assert.equal(result.code, 0, `stdout: ${result.stdout}\nstderr: ${result.stderr}`);
    assert.equal(result.stdout.trim(), `FAC-1: context ← ${r.doc}`);
    assert.equal(await readFile(attachFile(r), 'utf8'), `${r.doc}\n`);
    const work = createWorkDir(r.home, 'FAC-1');
    assert.equal(await work.filled('context'), true);
    assert.equal(await work.read('context'), 'The brief. BRIEF-MARKER\n');
    assert.equal(await work.location('context'), r.doc);
  });

  it('attaches a document to the spec slot: the slot reads it (FACTORY_SPEC §4.5: plan does not run for it)', async () => {
    const r = await rig('attach-spec');
    const result = factory(r.root, ['attach', 'FAC-1', 'spec', 'brief.md', '--config', r.config]);
    assert.equal(result.code, 0, `stdout: ${result.stdout}\nstderr: ${result.stderr}`);
    assert.equal(result.stdout.trim(), `FAC-1: spec ← ${r.doc}`);
    assert.equal(await readFile(attachFile(r, 'spec'), 'utf8'), `${r.doc}\n`);
    const work = createWorkDir(r.home, 'FAC-1');
    assert.equal(await work.read('spec'), 'The brief. BRIEF-MARKER\n');
    assert.equal(await work.location('spec'), r.doc);
  });

  it('a relative path is resolved against the working directory, not the config directory, and stored absolute', async () => {
    const r = await rig('attach-cwd');
    const sub = join(r.root, 'docs');
    await mkdir(sub, { recursive: true });
    const nested = join(sub, 'brief.md');
    await writeFile(nested, 'Nested brief.', 'utf8');
    const result = factory(sub, ['attach', 'FAC-1', 'context', 'brief.md', '--config', r.config]);

    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout.trim(), `FAC-1: context ← ${nested}`);
    assert.equal(await readFile(attachFile(r), 'utf8'), `${nested}\n`);
    assert.equal(await createWorkDir(r.home, 'FAC-1').read('context'), 'Nested brief.');
  });

  it('the default config is ./factory.yml of the working directory', async () => {
    const r = await rig('attach-default-config');
    const result = factory(r.root, ['attach', 'FAC-1', 'context', r.doc]);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(await readFile(attachFile(r), 'utf8'), `${r.doc}\n`);
  });

  it('a second attach replaces the first', async () => {
    const r = await rig('attach-replace');
    const other = join(r.root, 'other.md');
    await writeFile(other, 'Other.', 'utf8');
    assert.equal(factory(r.root, ['attach', 'FAC-1', 'context', r.doc, '--config', r.config]).code, 0);
    const result = factory(r.root, ['attach', 'FAC-1', 'context', other, '--config', r.config]);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(await createWorkDir(r.home, 'FAC-1').read('context'), 'Other.');
  });
});

describe('factory attach — usage errors, exit code 2 (ROUTE_SPEC §3)', () => {
  it('fewer than three arguments: "<task-id> <slot> <path> are required"', async () => {
    const r = await rig('attach-missing-args');
    for (const args of [[], ['FAC-1'], ['FAC-1', 'context']]) {
      const result = factory(r.root, ['attach', ...args, '--config', r.config]);
      assertUsageError(result, 'attach: <task-id> <slot> <path> are required');
    }
    assert.equal(existsSync(join(r.home, 'work')), false);
  });

  it('a fourth argument: "unexpected argument"', async () => {
    const r = await rig('attach-extra-arg');
    const result = factory(r.root, ['attach', 'FAC-1', 'context', r.doc, 'more', '--config', r.config]);
    assertUsageError(result, 'attach: unexpected argument: more');
    assert.equal(existsSync(attachFile(r)), false);
  });

  it('an unknown option is rejected', async () => {
    const r = await rig('attach-unknown-option');
    const result = factory(r.root, ['attach', 'FAC-1', 'context', r.doc, '--force', '--config', r.config]);
    assert.equal(result.code, 2, result.stderr);
    assert.ok(result.stderr.includes('Usage:'), result.stderr);
    assert.equal(existsSync(attachFile(r)), false);
  });

  it('an unknown slot: names the slots', async () => {
    const r = await rig('attach-unknown-slot');
    const result = factory(r.root, ['attach', 'FAC-1', 'notes', r.doc, '--config', r.config]);
    assertUsageError(result, 'attach: unknown slot: notes (slots: context, brief, spec, sketches, signoff-plan, signoff-sketches, intent, signoff-intent)');
    assert.equal(existsSync(join(r.home, 'work')), false);
  });

  for (const slot of ['brief', 'sketches', 'signoff-plan', 'signoff-sketches']) {
    it(`the slot ${slot} is not attachable`, async () => {
      const r = await rig(`attach-${slot}`);
      const result = factory(r.root, ['attach', 'FAC-1', slot, r.doc, '--config', r.config]);
      assertUsageError(result, `attach: slot ${slot} is not attachable (attachable: context, spec)`);
      assert.equal(existsSync(attachFile(r, slot)), false);
    });
  }

  it('a task that does not exist: "task not found"', async () => {
    const r = await rig('attach-no-task');
    const result = factory(r.root, ['attach', 'FAC-99', 'context', r.doc, '--config', r.config]);
    assertUsageError(result, 'attach: task not found: FAC-99');
    assert.equal(existsSync(join(r.home, 'work', 'FAC-99')), false);
  });

  it('a document that does not exist: "file not found" with the absolute path', async () => {
    const r = await rig('attach-no-file');
    const result = factory(r.root, ['attach', 'FAC-1', 'context', 'missing.md', '--config', r.config]);
    assertUsageError(result, `attach: file not found: ${join(r.root, 'missing.md')}`);
    assert.equal(existsSync(attachFile(r)), false);
  });

  it('a slot that has its own file: refused, the slot file untouched', async () => {
    const r = await rig('attach-own-file');
    const work = createWorkDir(r.home, 'FAC-1');
    await work.write('context', 'Own context.');
    const result = factory(r.root, ['attach', 'FAC-1', 'context', r.doc, '--config', r.config]);
    assertUsageError(
      result,
      `attach: work FAC-1: slot context has its own file ${join(r.home, 'work', 'FAC-1', 'context.md')}; it cannot also have an attachment`,
    );
    assert.equal(existsSync(attachFile(r)), false);
    assert.equal(await work.read('context'), 'Own context.');
  });
});

describe('factory attach — config errors and usage text', () => {
  it('a config file that does not exist: exit code 2 naming the file, no usage text', async () => {
    const r = await rig('attach-no-config');
    const result = factory(r.root, ['attach', 'FAC-1', 'context', r.doc, '--config', join(r.root, 'no-such-factory.yml')]);
    assert.equal(result.code, 2, result.stderr);
    assert.ok(result.stderr.includes('no-such-factory.yml'), result.stderr);
    assert.ok(!result.stderr.includes('Usage:'), result.stderr);
    assert.equal(result.stdout, '');
  });

  it('the usage text lists the attach command', async () => {
    const r = await rig('attach-help');
    const result = factory(r.root, ['help']);
    assert.equal(result.code, 0, result.stderr);
    assert.ok(result.stdout.includes('factory attach <task-id> <slot> <path> [--config <factory.yml>]'), result.stdout);
  });
});
