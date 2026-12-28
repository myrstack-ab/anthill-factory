import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { requiredProof } from '../src/proof.js';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { proofSettings, parseConfig, projectConfigSchema, autoMergeSettings, ConfigError, DEFAULT_MODELS, DEFAULT_REVISION_ROUNDS, loadFactoryConfig, loadProjectConfig, productDebugModel, projectConfigPath, readerModel, overseerSettings, remoteMcpOf, revisionRoundsOf, cacheTtlOf, sessionStrategyOf, stepModel, warmMinutesOf } from '../src/config.js';
import type { FactoryConfig } from '../src/config.js';
import { fakeProject } from './fixture.js';
import { makeTmpDir, removeTmpDir } from './tmp.js';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** `factory.yml` of spec §8, verbatim. */
const FACTORY_YML = `home: ./data
task-prefix: FAC
slack:
  channels:            # channel id → project name
    C0123ABCD: spark
models:                # model per agent step
  extract: haiku
  judge: sonnet
  implement: opus
  review: sonnet
dry-run: false         # true: open-pr writes the report and skips push and PR
`;

/** `projects/<name>.yml` of spec §8, verbatim. */
const PROJECT_YML = `name: spark
repo: Dwight-D/spark         # GitHub owner/name
base: main
stack: >                      # free text handed to every agent step
  Go CLI and MCP server for a personal knowledge graph.
commands:                     # each optional; an absent command is skipped
  build: go build ./...
  lint: go vet ./...
  test: go test ./...
tests: ["**/*_test.go"]       # globs identifying test files
protected: [".github/**", "**/.env*", "go.sum"]
limits:
  files: 10
  lines: 400
  rewinds: 2
  step-timeout-minutes: 20
`;

let root: string;

before(async () => {
  root = await makeTmpDir('config');
});

after(async () => {
  await removeTmpDir(root);
});

/** Writes `content` to `<fresh dir>/<name>` and returns the file path. */
async function writeConfig(name: string, content: string): Promise<string> {
  const dir = await mkdtemp(join(root, 'case-'));
  const file = join(dir, name);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, content, 'utf8');
  return file;
}

/** Asserts the load fails with a ConfigError whose message names the offending key. */
async function assertInvalid(load: Promise<unknown>, key: string): Promise<void> {
  await assert.rejects(load, (err: unknown) => {
    assert.ok(err instanceof ConfigError, `a ConfigError is thrown, got: ${String(err)}`);
    assert.ok(err.message.includes(key), `the error names the key "${key}": ${err.message}`);
    return true;
  });
}

describe('dispatch limits (FAC-20)', () => {
  it('defaults to concurrency 2 and pending 5 when absent', async () => {
    const file = await writeConfig('factory.yml', FACTORY_YML);
    assert.deepEqual((await loadFactoryConfig(file)).dispatch, { concurrencyLimit: 2, pendingLimit: 5 });
  });

  it('reads explicit values; pending-limit 0 is accepted', async () => {
    const file = await writeConfig('factory.yml', `${FACTORY_YML}dispatch:\n  concurrency-limit: 3\n  pending-limit: 0\n`);
    assert.deepEqual((await loadFactoryConfig(file)).dispatch, { concurrencyLimit: 3, pendingLimit: 0 });
  });

  const bad: [string, string][] = [
    ['concurrency-limit', '0'],
    ['concurrency-limit', '1.5'],
    ['concurrency-limit', '"2"'],
    ['pending-limit', '-1'],
    ['pending-limit', '0.5'],
  ];
  for (const [key, value] of bad) {
    it(`rejects ${key}: ${value}`, async () => {
      const file = await writeConfig('factory.yml', `${FACTORY_YML}dispatch:\n  ${key}: ${value}\n`);
      await assertInvalid(loadFactoryConfig(file), key);
    });
  }
});

describe('mcp: remote MCP servers (spec §8, §9.1)', () => {
  it('none when absent', async () => {
    const file = await writeConfig('factory.yml', FACTORY_YML);
    assert.deepEqual(remoteMcpOf(await loadFactoryConfig(file)), []);
  });

  it('reads a server with its url and steps', async () => {
    const file = await writeConfig('factory.yml', `${FACTORY_YML}mcp:\n  paper:\n    url: https://mcp.paper.design\n    steps: [sketch, ideation]\n`);
    assert.deepEqual(remoteMcpOf(await loadFactoryConfig(file)), [{ name: 'paper', url: 'https://mcp.paper.design', steps: ['sketch', 'ideation'] }]);
  });

  const bad: [string, string, string][] = [
    ['an http URL', 'paper:\n    url: http://mcp.paper.design\n    steps: [sketch]', 'url'],
    ['an unknown step', 'paper:\n    url: https://mcp.paper.design\n    steps: [draw]', 'steps'],
    ['no steps', 'paper:\n    url: https://mcp.paper.design\n    steps: []', 'steps'],
    ['the name factory', 'factory:\n    url: https://mcp.paper.design\n    steps: [sketch]', 'factory'],
    ['an upper-case name', 'Paper:\n    url: https://mcp.paper.design\n    steps: [sketch]', 'Paper'],
    ['an unknown key', 'paper:\n    url: https://mcp.paper.design\n    steps: [sketch]\n    token: x', 'token'],
  ];
  for (const [what, entry, key] of bad) {
    it(`rejects ${what}`, async () => {
      const file = await writeConfig('factory.yml', `${FACTORY_YML}mcp:\n  ${entry}\n`);
      await assertInvalid(loadFactoryConfig(file), key);
    });
  }
});

describe('factory.yml (spec §8)', () => {
  it('loads the spec sample, kebab-case keys included', async () => {
    const file = await writeConfig('factory.yml', FACTORY_YML);
    const config = await loadFactoryConfig(file);

    assert.equal(config.taskPrefix, 'FAC');
    assert.deepEqual(config.slack.channels, { C0123ABCD: 'spark' });
    assert.deepEqual(config.models, { extract: 'haiku', judge: 'sonnet', implement: 'opus', review: 'sonnet' });
    assert.equal(config.dryRun, false);
  });

  it('reads dry-run: true', async () => {
    const file = await writeConfig('factory.yml', FACTORY_YML.replace('dry-run: false', 'dry-run: true'));
    assert.equal((await loadFactoryConfig(file)).dryRun, true);
  });

  it('resolves home relative to the config file, not the working directory', async () => {
    const file = await writeConfig('factory.yml', FACTORY_YML);
    const config = await loadFactoryConfig(file);
    assert.ok(isAbsolute(config.home));
    assert.equal(config.home, resolve(dirname(file), 'data'));
    assert.notEqual(config.home, resolve(process.cwd(), 'data'));
  });

  it('resolves a home that climbs out of the config directory', async () => {
    const file = await writeConfig('nested/conf/factory.yml', FACTORY_YML.replace('home: ./data', 'home: ../state'));
    const config = await loadFactoryConfig(file);
    assert.equal(config.home, resolve(dirname(file), '..', 'state'));
  });

  it('keeps an absolute home as given', async () => {
    const absolute = join(root, 'elsewhere', 'home');
    const file = await writeConfig('factory.yml', FACTORY_YML.replace('home: ./data', `home: ${JSON.stringify(absolute)}`));
    assert.equal((await loadFactoryConfig(file)).home, resolve(absolute));
  });

  it('defaults home to ./data beside the config file (spec §6)', async () => {
    const file = await writeConfig('factory.yml', FACTORY_YML.replace('home: ./data\n', ''));
    assert.equal((await loadFactoryConfig(file)).home, resolve(dirname(file), 'data'));
  });

  it('fails naming task-prefix when it is missing', async () => {
    const file = await writeConfig('factory.yml', FACTORY_YML.replace('task-prefix: FAC\n', ''));
    await assertInvalid(loadFactoryConfig(file), 'task-prefix');
  });

  it('fails naming the model key that is missing', async () => {
    const file = await writeConfig('factory.yml', FACTORY_YML.replace('  review: sonnet\n', ''));
    await assertInvalid(loadFactoryConfig(file), 'review');
  });

  it('fails naming dry-run when it is not a boolean', async () => {
    const file = await writeConfig('factory.yml', FACTORY_YML.replace('dry-run: false', 'dry-run: sometimes'));
    await assertInvalid(loadFactoryConfig(file), 'dry-run');
  });

  it('fails when the file does not exist', async () => {
    await assert.rejects(loadFactoryConfig(join(root, 'absent', 'factory.yml')));
  });

  it('the repo sample factory.yml is valid', async () => {
    const config = await loadFactoryConfig(join(repoRoot, 'factory.yml'));
    assert.equal(typeof config.taskPrefix, 'string');
    assert.ok(isAbsolute(config.home));
  });
});

describe('projects/<name>.yml (spec §8)', () => {
  it('loads the spec sample, kebab-case keys included', async () => {
    const file = await writeConfig('projects/spark.yml', PROJECT_YML);
    const config = await loadProjectConfig(file);

    assert.equal(config.name, 'spark');
    assert.equal(config.repo, 'Dwight-D/spark');
    assert.equal(config.base, 'main');
    assert.match(config.stack, /Go CLI and MCP server for a personal knowledge graph\./);
    assert.deepEqual(config.commands, { build: 'go build ./...', lint: 'go vet ./...', test: 'go test ./...' });
    assert.deepEqual(config.tests, ['**/*_test.go']);
    assert.deepEqual(config.protected, ['.github/**', '**/.env*', 'go.sum']);
    assert.equal(config.limits.files, 10);
    assert.equal(config.limits.lines, 400);
    assert.equal(config.limits.rewinds, 2);
    assert.equal(config.limits.stepTimeoutMinutes, 20);
  });

  it('accepts a project with a command left out; the absent command is undefined', async () => {
    const file = await writeConfig('projects/spark.yml', PROJECT_YML.replace('  lint: go vet ./...\n', ''));
    const config = await loadProjectConfig(file);
    assert.equal(config.commands.lint, undefined);
    assert.equal(config.commands.build, 'go build ./...');
    assert.equal(config.commands.test, 'go test ./...');
  });

  it('accepts limits.rewinds 0', async () => {
    const file = await writeConfig('projects/spark.yml', PROJECT_YML.replace('rewinds: 2', 'rewinds: 0'));
    assert.equal((await loadProjectConfig(file)).limits.rewinds, 0);
  });

  it('fails naming limits.files when it is not a number', async () => {
    const file = await writeConfig('projects/spark.yml', PROJECT_YML.replace('files: 10', 'files: ten'));
    await assertInvalid(loadProjectConfig(file), 'files');
  });

  it('fails naming limits.rewinds when it is negative', async () => {
    const file = await writeConfig('projects/spark.yml', PROJECT_YML.replace('rewinds: 2', 'rewinds: -1'));
    await assertInvalid(loadProjectConfig(file), 'rewinds');
  });

  it('defaults step-timeout-minutes to 60 when it is omitted', async () => {
    const file = await writeConfig('projects/spark.yml', PROJECT_YML.replace('  step-timeout-minutes: 20\n', ''));
    assert.equal((await loadProjectConfig(file)).limits.stepTimeoutMinutes, 60);
  });

  it('loads a configured step-timeout-minutes and rejects a non-positive one', async () => {
    const ok = await writeConfig('projects/spark.yml', PROJECT_YML.replace('step-timeout-minutes: 20', 'step-timeout-minutes: 90'));
    assert.equal((await loadProjectConfig(ok)).limits.stepTimeoutMinutes, 90);
    const bad = await writeConfig('projects/spark.yml', PROJECT_YML.replace('step-timeout-minutes: 20', 'step-timeout-minutes: 0'));
    await assertInvalid(loadProjectConfig(bad), 'step-timeout-minutes');
  });

  it('fails naming repo when it is missing', async () => {
    const file = await writeConfig('projects/spark.yml', PROJECT_YML.replace(/^repo: .*\n/m, ''));
    await assertInvalid(loadProjectConfig(file), 'repo');
  });

  it('fails naming tests when it is not a list', async () => {
    const file = await writeConfig(
      'projects/spark.yml',
      PROJECT_YML.replace(/^tests: .*$/m, 'tests: 5'),
    );
    await assertInvalid(loadProjectConfig(file), 'tests');
  });

  it('the project file of a factory lives at projects/<name>.yml beside factory.yml', () => {
    const factoryFile = join(root, 'install', 'factory.yml');
    assert.equal(projectConfigPath(factoryFile, 'spark'), join(root, 'install', 'projects', 'spark.yml'));
  });

  it('the repo sample projects/spark.yml is valid and found through projectConfigPath', async () => {
    const config = await loadProjectConfig(projectConfigPath(join(repoRoot, 'factory.yml'), 'spark'));
    assert.equal(config.name, 'spark');
  });
});

describe('route configuration: models plan, sketch and sign-off, limits.revision-rounds (FACTORY_SPEC §8)', () => {
  const STEP_TIMEOUT = '  step-timeout-minutes: 20\n';
  const REVIEW = '  review: sonnet\n';

  it('factory.yml accepts the models plan, sketch and sign-off', async () => {
    const file = await writeConfig('factory.yml', FACTORY_YML.replace(REVIEW, `${REVIEW}  plan: sonnet\n  sketch: opus\n  sign-off: haiku\n`));
    const config = await loadFactoryConfig(file);
    assert.equal(config.models.plan, 'sonnet');
    assert.equal(config.models.sketch, 'opus');
    assert.equal(config.models['sign-off'], 'haiku');
    assert.equal(config.models.review, 'sonnet');
  });

  it('the models implement, plan, sketch and sign-off may be left out', async () => {
    const file = await writeConfig('factory.yml', FACTORY_YML.replace('  implement: opus\n', ''));
    const config = await loadFactoryConfig(file);
    assert.equal(config.models.implement, undefined);
    assert.equal(config.models.plan, undefined);
    assert.equal(config.models.sketch, undefined);
    assert.equal(config.models['sign-off'], undefined);
  });

  for (const key of ['plan', 'sign-off']) {
    it(`fails naming ${key} when it is empty`, async () => {
      const file = await writeConfig('factory.yml', FACTORY_YML.replace(REVIEW, `${REVIEW}  ${key}: ""\n`));
      await assertInvalid(loadFactoryConfig(file), key);
    });
  }

  it('limits.revision-rounds defaults to 3', async () => {
    const config = await loadProjectConfig(await writeConfig('projects/spark.yml', PROJECT_YML));
    assert.equal(DEFAULT_REVISION_ROUNDS, 3);
    assert.equal(config.limits.revisionRounds, 3);
    assert.equal(revisionRoundsOf(config), 3);
  });

  it('reads an explicit limits.revision-rounds', async () => {
    const file = await writeConfig('projects/spark.yml', PROJECT_YML.replace(STEP_TIMEOUT, `${STEP_TIMEOUT}  revision-rounds: 5\n`));
    const config = await loadProjectConfig(file);
    assert.equal(config.limits.revisionRounds, 5);
    assert.equal(revisionRoundsOf(config), 5);
  });

  for (const bad of ['0', '-1', '1.5', 'many']) {
    it(`fails naming revision-rounds when it is ${bad}`, async () => {
      const file = await writeConfig('projects/spark.yml', PROJECT_YML.replace(STEP_TIMEOUT, `${STEP_TIMEOUT}  revision-rounds: ${bad}\n`));
      await assertInvalid(loadProjectConfig(file), 'revision-rounds');
    });
  }

  it('limits.sketch-rounds is an unknown key', async () => {
    const file = await writeConfig('projects/spark.yml', PROJECT_YML.replace(STEP_TIMEOUT, `${STEP_TIMEOUT}  sketch-rounds: 2\n`));
    await assertInvalid(loadProjectConfig(file), 'sketch-rounds');
  });

  it('revisionRoundsOf a config built in code without revisionRounds is the default', () => {
    assert.equal(revisionRoundsOf(fakeProject()), DEFAULT_REVISION_ROUNDS);
    assert.equal(revisionRoundsOf(fakeProject({ limits: { files: 1, lines: 1, rewinds: 0, stepTimeoutMinutes: 1, revisionRounds: 7 } })), 7);
  });
});

describe('stepModel — the model of an agent step (FACTORY_SPEC §8, §9)', () => {
  const base: FactoryConfig = {
    home: 'h',
    taskPrefix: 'FAC',
    slack: { channels: {}, triggers: [] },
    models: { extract: 'm-extract', judge: 'm-judge', review: 'm-review' },
    dryRun: true,
  };

  it('the configure step is sonnet by default and configurable (FAC-33)', () => {
    assert.equal(stepModel(base, 'configure'), 'sonnet');
    assert.equal(stepModel({ ...base, models: { ...base.models, configure: 'opus' } }, 'configure'), 'opus');
  });

  it('the configured model of a step', () => {
    assert.equal(stepModel(base, 'judge'), 'm-judge');
    const configured = { ...base, models: { ...base.models, implement: 'opus', plan: 'sonnet', sketch: 'opus', 'sign-off': 'sonnet' } };
    assert.equal(stepModel(configured, 'implement'), 'opus');
    assert.equal(stepModel(configured, 'plan'), 'sonnet');
    assert.equal(stepModel(configured, 'sketch'), 'opus');
    assert.equal(stepModel(configured, 'sign-off'), 'sonnet');
  });

  it('models.router is no longer accepted and the config names the key (FAC-14)', async () => {
    const file = await writeConfig('factory.yml', FACTORY_YML.replace('  review: sonnet\n', '  review: sonnet\n  router: haiku\n'));
    await assertInvalid(loadFactoryConfig(file), 'router');
  });

  it('controller defaults to sonnet and uses a configured model', () => {
    assert.equal(stepModel(base, 'controller'), 'sonnet');
    assert.equal(stepModel({ ...base, models: { ...base.models, controller: 'opus' } }, 'controller'), 'opus');
  });

  it('investigate defaults to sonnet and uses a configured model', () => {
    assert.equal(DEFAULT_MODELS.investigate, 'sonnet');
    assert.equal(stepModel(base, 'investigate'), 'sonnet');
    assert.equal(stepModel({ ...base, models: { ...base.models, investigate: 'opus' } }, 'investigate'), 'opus');
  });

  it('survey defaults to haiku and reader to haiku; both use a configured model (SURVEY_SPEC.md §7)', async () => {
    assert.equal(stepModel(base, 'survey'), 'haiku');
    assert.equal(readerModel(base), 'haiku');
    const configured = { ...base, models: { ...base.models, survey: 'opus', reader: 'sonnet' } };
    assert.equal(stepModel(configured, 'survey'), 'opus');
    assert.equal(readerModel(configured), 'sonnet');
    const loaded = await loadFactoryConfig(await writeConfig('factory-survey.yml', FACTORY_YML.replace('  extract: haiku\n', '  extract: haiku\n  survey: opus\n  reader: sonnet\n')));
    assert.equal(stepModel(loaded, 'survey'), 'opus');
    assert.equal(readerModel(loaded), 'sonnet');
  });

  it('implement, plan, sketch and sign-off fall back to their defaults: sonnet, opus, sonnet, haiku', () => {
    assert.deepEqual(DEFAULT_MODELS, { implement: 'sonnet', classify: 'haiku', 'proof-report': 'sonnet', configure: 'sonnet', revise: 'sonnet', plan: 'opus', sketch: 'sonnet', investigate: 'sonnet', 'sign-off': 'haiku', controller: 'sonnet', session: 'sonnet', survey: 'haiku', ideation: 'sonnet', reader: 'haiku', 'factory-debug': 'opus', 'product-debug': 'sonnet', overseer: 'sonnet', escalation: 'sonnet' });
    assert.equal(stepModel(base, 'factory-debug'), 'opus');
    assert.equal(stepModel(base, 'implement'), 'sonnet');
    assert.equal(stepModel(base, 'plan'), 'opus');
    assert.equal(stepModel(base, 'sketch'), 'sonnet');
    assert.equal(stepModel(base, 'sign-off'), 'haiku');
    assert.equal(stepModel(base, 'revise'), 'sonnet');
    assert.equal(stepModel(base, 'session'), 'sonnet');
  });
});

describe('agents.session — the session strategy (EVAL_SPEC.md A1)', () => {
  it('defaults to cold when the agents section is absent', async () => {
    const config = await loadFactoryConfig(await writeConfig('factory.yml', FACTORY_YML));
    assert.deepEqual(config.agents, { session: 'cold', cacheTtl: '5m', warmMinutes: 4 });
    assert.equal(sessionStrategyOf(config), 'cold');
  });

  it('defaults to cold when agents has no session', async () => {
    const config = await loadFactoryConfig(await writeConfig('factory.yml', `${FACTORY_YML}agents: {}\n`));
    assert.equal(sessionStrategyOf(config), 'cold');
  });

  for (const session of ['cold', 'warm', 'notes', 'auto'] as const) {
    it(`reads ${session}`, async () => {
      const config = await loadFactoryConfig(await writeConfig('factory.yml', `${FACTORY_YML}agents:\n  session: ${session}\n`));
      assert.deepEqual(config.agents, { session, cacheTtl: '5m', warmMinutes: 4 });
      assert.equal(sessionStrategyOf(config), session);
    });
  }

  it('fails naming agents.session for an unknown value', async () => {
    await assertInvalid(loadFactoryConfig(await writeConfig('factory.yml', `${FACTORY_YML}agents:\n  session: hot\n`)), 'agents.session');
  });

  it('sessionStrategyOf a config built in code without agents is cold', () => {
    assert.equal(sessionStrategyOf({}), 'cold');
  });

  it('reads agents.warm-minutes', async () => {
    const config = await loadFactoryConfig(await writeConfig('factory.yml', `${FACTORY_YML}agents:\n  session: auto\n  cache-ttl: 1h\n  warm-minutes: 30\n`));
    assert.deepEqual(config.agents, { session: 'auto', cacheTtl: '1h', warmMinutes: 30 });
    assert.equal(warmMinutesOf(config), 30);
  });

  it('warm-minutes defaults by the cache lifetime: 4 with 5m, 55 with 1h; also for a config built in code', async () => {
    const hour = await loadFactoryConfig(await writeConfig('factory.yml', `${FACTORY_YML}agents:\n  cache-ttl: 1h\n`));
    assert.deepEqual(hour.agents, { session: 'cold', cacheTtl: '1h', warmMinutes: 55 });
    assert.equal(warmMinutesOf({}), 4);
    assert.equal(warmMinutesOf({ agents: { session: 'auto' } }), 4);
    assert.equal(warmMinutesOf({ agents: { session: 'auto', cacheTtl: '1h' } }), 55);
  });

  for (const bad of ['0', '60', '12.5', 'soon']) {
    it(`fails naming agents.warm-minutes when it is ${bad}`, async () => {
      await assertInvalid(loadFactoryConfig(await writeConfig('factory.yml', `${FACTORY_YML}agents:\n  cache-ttl: 1h\n  warm-minutes: ${bad}\n`)), 'agents.warm-minutes');
    });
  }

  it('warm-minutes must be below the cache lifetime: 5 fails with 5m (the default), 4 passes', async () => {
    await assertInvalid(loadFactoryConfig(await writeConfig('factory.yml', `${FACTORY_YML}agents:\n  warm-minutes: 5\n`)), 'agents.warm-minutes');
    await assertInvalid(loadFactoryConfig(await writeConfig('factory.yml', `${FACTORY_YML}agents:\n  cache-ttl: 5m\n  warm-minutes: 30\n`)), 'agents.warm-minutes');
    const config = await loadFactoryConfig(await writeConfig('factory.yml', `${FACTORY_YML}agents:\n  warm-minutes: 4\n`));
    assert.equal(warmMinutesOf(config), 4);
  });
});

describe('agents.cache-ttl — the prompt cache lifetime (EVAL_SPEC.md A1b)', () => {
  it('defaults to 5m, also for a config built in code', async () => {
    const config = await loadFactoryConfig(await writeConfig('factory.yml', FACTORY_YML));
    assert.equal(cacheTtlOf(config), '5m');
    assert.equal(cacheTtlOf({}), '5m');
  });

  for (const ttl of ['5m', '1h'] as const) {
    it(`reads ${ttl}`, async () => {
      const config = await loadFactoryConfig(await writeConfig('factory.yml', `${FACTORY_YML}agents:\n  cache-ttl: ${ttl}\n`));
      assert.equal(cacheTtlOf(config), ttl);
    });
  }

  it('fails naming agents.cache-ttl for another value', async () => {
    await assertInvalid(loadFactoryConfig(await writeConfig('factory.yml', `${FACTORY_YML}agents:\n  cache-ttl: 10m\n`)), 'agents.cache-ttl');
  });
});

describe('pr-watch (FAC-8)', () => {
  const LIMITS = 'limits:\n  files: 10\n  lines: 400\n  rewinds: 2\n  step-timeout-minutes: 20\n';
  const base = 'name: spark\nrepo: o/r\nbase: main\n';
  const load = async (block: string) => loadProjectConfig(await writeConfig('spark.yml', `${base}${block}${LIMITS}`));

  it('is off when the block is absent', async () => {
    assert.equal((await load('')).prWatch, undefined);
  });

  it('lists only the enabled triggers, with default workflows, interval and cap', async () => {
    const config = await load('pr-watch:\n  conflict:\n    enabled: true\n  checks-failed:\n    enabled: false\n  green:\n    enabled: true\n');
    assert.deepEqual(config.prWatch, {
      intervalMinutes: 5,
      triggers: {
        conflict: { workflow: 'revision', maxInvocations: 3 },
        green: { workflow: 'notify', maxInvocations: 3 },
      },
    });
  });

  it('honours overrides: block cap, trigger cap, workflow, instructions, interval', async () => {
    const config = await load(
      'pr-watch:\n  interval-minutes: 1\n  max-invocations: 2\n  checks-failed:\n    enabled: true\n    max-invocations: 1\n    instructions: Run npm test first.\n  green:\n    enabled: true\n    workflow: revision\n',
    );
    assert.deepEqual(config.prWatch, {
      intervalMinutes: 1,
      triggers: {
        'checks-failed': { workflow: 'revision', maxInvocations: 1, instructions: 'Run npm test first.' },
        green: { workflow: 'revision', maxInvocations: 2 },
      },
    });
  });

  it('rejects an unknown key, a zero cap, a bad workflow and a missing enabled', async () => {
    await assertInvalid(load('pr-watch:\n  merge:\n    enabled: true\n'), 'pr-watch');
    await assertInvalid(load('pr-watch:\n  max-invocations: 0\n'), 'pr-watch.max-invocations');
    await assertInvalid(load('pr-watch:\n  green:\n    enabled: true\n    workflow: merge\n'), 'pr-watch.green.workflow');
    await assertInvalid(load('pr-watch:\n  conflict:\n    instructions: x\n'), 'pr-watch.conflict.enabled');
  });

  it('allows the pr-review workflow on green only (FAC-32)', async () => {
    const config = await load('pr-watch:\n  green:\n    enabled: true\n    workflow: pr-review\n');
    assert.equal(config.prWatch?.triggers.green?.workflow, 'pr-review');
    assert.equal((await load('pr-watch:\n  green:\n    enabled: true\n')).prWatch?.triggers.green?.workflow, 'notify');
    await assertInvalid(load('pr-watch:\n  conflict:\n    enabled: true\n    workflow: pr-review\n'), 'pr-watch.conflict.workflow');
    await assertInvalid(load('pr-watch:\n  checks-failed:\n    enabled: true\n    workflow: pr-review\n'), 'pr-watch.checks-failed.workflow');
  });
});

describe('proof (FAC-78)', () => {
  const LIMITS = 'limits:\n  files: 10\n  lines: 400\n  rewinds: 2\n  step-timeout-minutes: 20\n';
  const base = 'name: spark\nrepo: o/r\nbase: main\n';
  const load = async (block: string) => loadProjectConfig(await writeConfig('spark.yml', `${base}${block}${LIMITS}`));

  it('without the block every kind is on, with report', async () => {
    const config = await load('');
    assert.equal('proof' in config, false);
    assert.equal(proofSettings(config).dir, '.factory/proof');
    assert.deepEqual(proofSettings(config).kinds.screenshots, { proof: true, report: true });
    assert.deepEqual(requiredProof(['ui'], proofSettings(config)).map((r) => r.kind), ['screenshots']);
  });

  it('a disabled kind is not required, and a kind with proof off has no report', async () => {
    const config = await load('proof:\n  kinds:\n    load-test:\n      proof: false\n    screenshots:\n      report: false\n');
    const settings = proofSettings(config);
    assert.deepEqual(settings.kinds['load-test'], { proof: false, report: true });
    assert.deepEqual(requiredProof(['non-functional'], settings), []);
    assert.deepEqual(requiredProof(['ui'], settings), [{ kind: 'screenshots', changeType: 'ui', report: false }]);
    assert.deepEqual(settings.kinds['spec-change'], { proof: true, report: true });
  });

  it('rejects an unknown kind and an unknown key', async () => {
    await assertInvalid(load('proof:\n  kinds:\n    video:\n      proof: true\n'), 'proof.kinds');
    await assertInvalid(load('proof:\n  kinds:\n    screenshots:\n      required: true\n'), 'proof.kinds.screenshots');
  });

  it('classify and proof-report fall back to haiku and sonnet', () => {
    assert.equal(DEFAULT_MODELS.classify, 'haiku');
    assert.equal(DEFAULT_MODELS['proof-report'], 'sonnet');
  });
});

describe('pull-requests (FAC-32)', () => {
  const LIMITS = 'limits:\n  files: 10\n  lines: 400\n  rewinds: 2\n  step-timeout-minutes: 20\n';
  const base = 'name: spark\nrepo: o/r\nbase: main\n';
  const load = async (block: string) => loadProjectConfig(await writeConfig('spark.yml', `${base}${block}${LIMITS}`));
  const block = (mode: string, rules = '[docs-only]') => `pull-requests:\n  auto-merge:\n    mode: ${mode}\n    rules: ${rules}\n`;

  it('loads unchanged without the block, with the default settings', async () => {
    const config = await load('');
    assert.equal('pullRequests' in config, false);
    assert.deepEqual(autoMergeSettings(config), { mode: 'explicit_approve', rules: ['docs-only'] });
  });

  it('accepts both modes with valid rules', async () => {
    for (const mode of ['explicit_approve', 'explicit_deny'] as const) {
      assert.deepEqual((await load(block(mode))).pullRequests, { autoMerge: { mode, rules: ['docs-only'] } });
    }
  });

  it('rejects a bad mode, an unknown rule, an empty rules list and an unknown key', async () => {
    await assertInvalid(load(block('always')), 'pull-requests.auto-merge.mode');
    await assertInvalid(load(block('explicit_approve', '[code-only]')), 'pull-requests.auto-merge.rules');
    await assertInvalid(load(block('explicit_deny', '[]')), 'pull-requests.auto-merge.rules');
    await assertInvalid(load('pull-requests:\n  listener: true\n'), 'pull-requests');
  });
});

describe('github-issues (FAC-35)', () => {
  const LIMITS = 'limits:\n  files: 10\n  lines: 400\n  rewinds: 2\n  step-timeout-minutes: 20\n';
  const base = 'name: spark\nrepo: o/r\nbase: main\n';
  const load = async (block: string) => loadProjectConfig(await writeConfig('spark.yml', `${base}${block}${LIMITS}`));

  it('is off when the block is absent', async () => {
    assert.equal((await load('')).githubIssues, undefined);
  });

  it('defaults the label to READY and the interval to 5 minutes', async () => {
    assert.deepEqual((await load('github-issues:\n  enabled: true\n')).githubIssues, { enabled: true, label: 'READY', intervalMinutes: 5 });
  });

  it('keeps a custom label and interval', async () => {
    const config = await load('github-issues:\n  enabled: true\n  label: factory-go\n  interval-minutes: 1\n');
    assert.deepEqual(config.githubIssues, { enabled: true, label: 'factory-go', intervalMinutes: 1 });
  });

  it('rejects a missing enabled and an unknown key', async () => {
    await assertInvalid(load('github-issues:\n  label: x\n'), 'github-issues');
    await assertInvalid(load('github-issues:\n  enabled: true\n  webhook: yes\n'), 'github-issues');
  });
});

describe('project debug block and productDebugModel (FAC-40)', () => {
  const base: FactoryConfig = { home: 'h', taskPrefix: 'FAC', slack: { channels: {}, triggers: [] }, models: { extract: 'm', judge: 'm', review: 'm' }, dryRun: true };
  it('accepts debug.context and debug.model, trimming the context', async () => {
    const file = await writeConfig('projects/spark.yml', `${PROJECT_YML}debug:\n  context: "  Read docs/ARCH.md.  "\n  model: opus\n`);
    assert.deepEqual((await loadProjectConfig(file)).debug, { context: 'Read docs/ARCH.md.', model: 'opus' });
  });
  it('has no debug without the block, and rejects an unknown key under it', async () => {
    assert.equal((await loadProjectConfig(await writeConfig('projects/spark.yml', PROJECT_YML))).debug, undefined);
    await assert.rejects(loadProjectConfig(await writeConfig('projects/spark.yml', `${PROJECT_YML}debug:\n  tone: loud\n`)));
  });
  it('productDebugModel: sonnet by default, models.product-debug, then the project debug.model', async () => {
    const project = await loadProjectConfig(await writeConfig('projects/spark.yml', PROJECT_YML));
    assert.equal(DEFAULT_MODELS['product-debug'], 'sonnet');
    assert.equal(productDebugModel(base, project), 'sonnet');
    const configured = { ...base, models: { ...base.models, 'product-debug': 'haiku' } };
    assert.equal(productDebugModel(configured, project), 'haiku');
    assert.equal(productDebugModel(configured, { ...project, debug: { model: 'opus' } }), 'opus');
  });
});

describe('slack.triggers (FAC-43)', () => {
  const withRule = (rule: string): string =>
    FACTORY_YML.replace('    C0123ABCD: spark\n', `    C0123ABCD: spark\n  triggers:\n    - ${rule}\n`);
  const RULE = "project: spark\n      match: '\\[Error report'\n      workflow: product-debug";

  it('loads a rule and keeps its fields', async () => {
    const config = await loadFactoryConfig(await writeConfig('factory.yml', withRule(`${RULE}\n      channel: C0123ABCD`)));
    assert.deepEqual(config.slack.triggers, [{ project: 'spark', match: '\\[Error report', workflow: 'product-debug', channel: 'C0123ABCD' }]);
  });

  it('a config without rules has none', async () => {
    const config = await loadFactoryConfig(await writeConfig('factory.yml', FACTORY_YML));
    assert.deepEqual(config.slack.triggers, []);
  });

  it('rejects bad rules, naming the key', async () => {
    const bad: [string, string][] = [
      ["project: spark\n      match: '[Error report'\n      workflow: product-debug", 'match'],
      ["project: spark\n      match: x\n      workflow: foo", 'workflow'],
      ['project: other\n      match: x\n      workflow: change', 'project'],
      ['project: spark\n      match: x\n      workflow: change\n      channel: C9', 'channel'],
      ['project: spark\n      match: x\n      workflow: change\n      extra: 1', 'extra'],
    ];
    for (const [rule, key] of bad) await assertInvalid(loadFactoryConfig(await writeConfig('factory.yml', withRule(rule))), key);
  });
});

describe('project mcp: servers per workflow (FAC-37)', () => {
  const MCP_FACTORY = `${FACTORY_YML}mcp:\n  paper:\n    url: https://mcp.paper.design\n`;

  it('a factory server without steps loads with no steps', async () => {
    const file = await writeConfig('factory.yml', MCP_FACTORY);
    assert.deepEqual(remoteMcpOf(await loadFactoryConfig(file)), [{ name: 'paper', url: 'https://mcp.paper.design', steps: [] }]);
  });

  it('a valid block loads into project.mcp', async () => {
    const file = await writeConfig('spark.yml', `${PROJECT_YML}mcp:\n  solution: [paper]\n  one-shot: [paper]\n  session: [paper]\n`);
    assert.deepEqual((await loadProjectConfig(file)).mcp, { solution: ['paper'], 'one-shot': ['paper'], session: ['paper'] });
  });

  it('absent gives no mcp', async () => {
    assert.equal((await loadProjectConfig(await writeConfig('spark.yml', PROJECT_YML))).mcp, undefined);
  });

  it('rejects an unknown flow name', async () => {
    await assertInvalid(loadProjectConfig(await writeConfig('spark.yml', `${PROJECT_YML}mcp:\n  debugging: [paper]\n`)), 'debugging');
  });

  it('rejects an upper-case server name', async () => {
    await assertInvalid(loadProjectConfig(await writeConfig('spark.yml', `${PROJECT_YML}mcp:\n  solution: [Paper]\n`)), 'mcp.solution');
  });

  it('rejects a server missing from factory.yml, accepts a known one', async () => {
    const factory = await loadFactoryConfig(await writeConfig('factory.yml', MCP_FACTORY));
    const bad = await writeConfig('spark.yml', `${PROJECT_YML}mcp:\n  solution: [figma]\n`);
    await assertInvalid(loadProjectConfig(bad, factory), 'mcp.solution');
    const good = await writeConfig('spark.yml', `${PROJECT_YML}mcp:\n  solution: [paper]\n`);
    assert.deepEqual((await loadProjectConfig(good, factory)).mcp, { solution: ['paper'] });
  });
});

describe('overseer settings (FAC-47)', () => {
  it('default to the sonnet model, enabled, a 200k-token compaction threshold and a 20000-character journal', async () => {
    const config = await loadFactoryConfig(await writeConfig('factory.yml', FACTORY_YML));
    assert.equal(stepModel(config, 'overseer'), 'sonnet');
    assert.deepEqual(overseerSettings(config), { enabled: true, compactTokens: 200_000, journalChars: 20_000 });
  });

  it('are read from models.overseer and the overseer block', async () => {
    const yml = FACTORY_YML.replace('models:                # model per agent step\n', 'models:\n  overseer: opus\n') + 'overseer:\n  enabled: false\n  compact-tokens: 50000\n  journal-chars: 5000\n  channel: C0999\n';
    const config = await loadFactoryConfig(await writeConfig('factory.yml', yml));
    assert.equal(stepModel(config, 'overseer'), 'opus');
    assert.deepEqual(overseerSettings(config), { enabled: false, compactTokens: 50_000, journalChars: 5000, channel: 'C0999' });
  });

  it('rejects a compaction threshold below 20000 tokens', async () => {
    const file = await writeConfig('factory.yml', `${FACTORY_YML}overseer:\n  compact-tokens: 100\n`);
    await assertInvalid(loadFactoryConfig(file), 'overseer.compact-tokens');
  });
});

describe('slack-workspace (FAC-61)', () => {
  const base = { name: 'acme', repo: 'acme/widget', base: 'main', limits: { files: 1, lines: 1, rewinds: 0, 'step-timeout-minutes': 1 } };

  it('accepts an optional slack-workspace and exposes it as slackWorkspace', () => {
    assert.equal(parseConfig(projectConfigSchema, { ...base, 'slack-workspace': 'Myrstack' }, 'p.yml').slackWorkspace, 'Myrstack');
    assert.equal(parseConfig(projectConfigSchema, base, 'p.yml').slackWorkspace, undefined);
  });

  it('rejects an empty slack-workspace', () => {
    assert.throws(() => parseConfig(projectConfigSchema, { ...base, 'slack-workspace': '' }, 'p.yml'), /slack-workspace/);
  });
});
