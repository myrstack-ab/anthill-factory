import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { CACHE_TTLS, SESSION_STRATEGIES } from '../src/config.js';
import type { CacheTtl, SessionStrategy } from '../src/config.js';
import { analyzeHome, renderAnalysis } from './analyze.js';
import { caseName, runCase } from './harness.js';
import { buildReport, readResults, renderReport } from './report.js';
import { EVAL_DIR, SCENARIOS, WEB_SCENARIOS } from './scenarios.js';
import type { Scenario } from './scenarios.js';

const USAGE = [
  'Usage:',
  '  npm run eval -- list',
  '  npm run eval -- run <scenario|all> [--strategy cold|warm|notes|auto|all] [--repeat <n>]',
  '                      [--feedback-delay <minutes>] [--cache-ttl 5m|1h|both] [--out <dir>]',
  '                      [--models <step=model,…>] [--dry-agents]',
  '  npm run eval -- report <results dir> [--format md|json]',
  '  npm run eval -- analyze --home <factory home> [--task <ID>] [--json]',
].join('\n');

async function analyze(args: string[]): Promise<number> {
  let values: { home?: string; task?: string; json?: boolean };
  try {
    ({ values } = parseArgs({
      args,
      options: { home: { type: 'string' }, task: { type: 'string' }, json: { type: 'boolean' } },
      allowPositionals: false,
    }));
  } catch (err) {
    console.error(`${err instanceof Error ? err.message : String(err)}\n${USAGE}`);
    return 2;
  }
  if (values.home === undefined) {
    console.error(`analyze needs --home <factory home>\n${USAGE}`);
    return 2;
  }
  const analysis = await analyzeHome(values.home, values.task !== undefined ? { task: values.task } : {});
  process.stdout.write(values.json === true ? `${JSON.stringify(analysis, null, 2)}\n` : renderAnalysis(analysis));
  return 0;
}

class UsageError extends Error {}

function list(): number {
  for (const s of [...SCENARIOS, ...WEB_SCENARIOS]) {
    const faults = s.checks.map((c) => `${c.round} → ${c.kind} (${c.id})`).join(', ') || 'none';
    console.log(`${s.id.padEnd(20)} ${s.fixture.padEnd(6)} ${s.flow.padEnd(9)} answers ${s.answers.length}  faults ${faults}  ${s.cost}`);
  }
  return 0;
}

/** `step=model,step=model` → a record. */
export function parseModels(text: string | undefined): Record<string, string> {
  const models: Record<string, string> = {};
  if (text === undefined || text.trim() === '') return models;
  for (const pair of text.split(',')) {
    const [step, model] = pair.split('=').map((p) => p.trim());
    if (step === undefined || step === '' || model === undefined || model === '') throw new UsageError(`--models: expected step=model, got "${pair}"`);
    models[step] = model;
  }
  return models;
}

/** The scenarios and strategies a `run` selects. */
export function selectCases(which: string, strategy: string, cacheTtl: string): { scenarios: Scenario[]; strategies: SessionStrategy[]; ttls: CacheTtl[] } {
  const scenarios = which === 'all' ? [...SCENARIOS] : [...SCENARIOS, ...WEB_SCENARIOS].filter((s) => s.id === which);
  if (scenarios.length === 0) throw new UsageError(`unknown scenario ${which} (see \`list\`)`);
  if (strategy !== 'all' && !(SESSION_STRATEGIES as readonly string[]).includes(strategy)) throw new UsageError(`--strategy is ${SESSION_STRATEGIES.join(', ')} or all`);
  if (cacheTtl !== 'both' && !(CACHE_TTLS as readonly string[]).includes(cacheTtl)) throw new UsageError(`--cache-ttl is ${CACHE_TTLS.join(', ')} or both`);
  return {
    scenarios,
    strategies: strategy === 'all' ? [...SESSION_STRATEGIES] : [strategy as SessionStrategy],
    ttls: cacheTtl === 'both' ? [...CACHE_TTLS] : [cacheTtl as CacheTtl],
  };
}

async function run(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    options: {
      strategy: { type: 'string', default: 'all' },
      repeat: { type: 'string', default: '1' },
      'feedback-delay': { type: 'string', default: '0' },
      'cache-ttl': { type: 'string', default: '5m' },
      out: { type: 'string' },
      models: { type: 'string' },
      'dry-agents': { type: 'boolean', default: false },
    },
    allowPositionals: true,
  });
  if (positionals.length !== 1) throw new UsageError('run needs one scenario id or all');
  const { scenarios, strategies, ttls } = selectCases(positionals[0]!, values.strategy, values['cache-ttl']);
  if (values['dry-agents'] && scenarios.some((s) => s.fixture === 'pages')) throw new UsageError('the pages fixture has no dry agents; run it with real agents');
  const repeat = Number(values.repeat);
  const delay = Number(values['feedback-delay']);
  if (!Number.isInteger(repeat) || repeat < 1) throw new UsageError('--repeat is a positive integer');
  if (!Number.isFinite(delay) || delay < 0) throw new UsageError('--feedback-delay is minutes >= 0');
  const models = parseModels(values.models);
  const dryAgents = values['dry-agents'];
  const out = resolve(values.out ?? join(EVAL_DIR, 'results', new Date().toISOString().replace(/[:.]/g, '-')));

  const perScenario = strategies.length * ttls.length * repeat;
  const count = scenarios.length * perScenario;
  console.log(`${count} case(s) → ${out}${dryAgents ? ' (dry agents: no model calls)' : ''}`);
  if (!dryAgents) for (const s of scenarios) console.log(`  ${s.id}: ${s.cost} per case × ${perScenario}`);
  await mkdir(out, { recursive: true });

  for (const scenario of scenarios) {
    for (const strategy of strategies) {
      for (const cacheTtl of ttls) for (let r = 1; r <= repeat; r += 1) {
        const name = caseName(scenario.id, strategy, cacheTtl, r);
        const log = (line: string): void => console.log(`[${new Date().toISOString()}] ${name}: ${line}`);
        log('start');
        const result = await runCase({ scenario, strategy, cacheTtl, repeat: r, out, feedbackDelayMinutes: delay, models, dryAgents, log });
        log(`${result.ending} at ${result.endingStep}, $${result.totals.costUsd.toFixed(2)}${result.harnessError !== undefined ? `, harness error: ${result.harnessError}` : ''}`);
      }
    }
  }

  const { results, problems } = await readResults(out);
  const markdown = renderReport(buildReport(out, results, problems));
  await writeFile(join(out, 'report.md'), markdown, 'utf8');
  console.log(`
${markdown}`);
  return 0;
}

async function report(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({ args, options: { format: { type: 'string', default: 'md' } }, allowPositionals: true });
  if (positionals.length !== 1) throw new UsageError('report needs a results directory');
  if (values.format !== 'md' && values.format !== 'json') throw new UsageError('--format is md or json');
  const dir = resolve(positionals[0]!);
  const { results, problems } = await readResults(dir);
  const built = buildReport(dir, results, problems);
  process.stdout.write(values.format === 'json' ? `${JSON.stringify(built, null, 2)}
` : renderReport(built));
  return 0;
}

export async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  switch (command) {
    case 'analyze':
      return analyze(rest);
    case 'list':
      return list();
    case 'run':
    case 'report':
      try {
        return command === 'run' ? await run(rest) : await report(rest);
      } catch (err) {
        if (err instanceof UsageError || (err instanceof Error && 'code' in err && String(err.code).startsWith('ERR_PARSE_ARGS'))) {
          console.error(`${err.message}
${USAGE}`);
          return 2;
        }
        throw err;
      }
    default:
      console.error(USAGE);
      return 2;
  }
}

process.exitCode = await main(process.argv.slice(2));
