import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { configIssues, factoryConfigSchema, projectConfigPath, projectConfigSchema, projectMcpProblems, readConfigYaml, remoteMcpOf } from './config.js';
import type { FactoryConfig } from './config.js';
import { isFactoryProject, requestTypesFor } from './factory-project.js';
import { loadProjectJobs } from './jobs/job.js';
import { OVERRIDE_MODELS } from './work/order.js';

/** One finding of the config check: the file, the key path and what is wrong. */
export interface ConfigProblem {
  file: string;
  key: string;
  message: string;
}

const FULL_MODEL_ID = /^claude-[a-z0-9.-]+(\[1m\])?$/;

/** True for a model alias (haiku, sonnet, opus) or a full `claude-…` model id. */
export function isKnownModel(name: string): boolean {
  return (OVERRIDE_MODELS as readonly string[]).includes(name) || FULL_MODEL_ID.test(name);
}

/** The `slack.triggers` whose workflow does not exist in their project (shared with `factory slack`). */
export function triggerProblems(factory: Pick<FactoryConfig, 'slack'>): { key: string; message: string }[] {
  const problems: { key: string; message: string }[] = [];
  factory.slack.triggers.forEach((rule, i) => {
    if (!requestTypesFor(isFactoryProject(rule.project)).includes(rule.workflow)) {
      problems.push({ key: `slack.triggers.${i}.workflow`, message: `${rule.workflow} is not available in project ${rule.project}` });
    }
  });
  return problems;
}

/** Reads a file and returns its shape problems, or the parsed data when the shape is valid. */
async function shapeOf(file: string, schema: Parameters<typeof configIssues>[0]): Promise<{ data?: unknown; problems: ConfigProblem[] }> {
  let data: unknown;
  try {
    data = await readConfigYaml(file);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { problems: [{ file, key: '(file)', message: message.startsWith(`${file}: `) ? message.slice(file.length + 2) : message }] };
  }
  const issues = configIssues(schema, data);
  if (issues.length > 0) return { problems: issues.map((issue) => ({ file, ...issue })) };
  return { data, problems: [] };
}

/** Problems of factory.yml: its shape, then (when valid) models, channel project files and trigger workflows. */
export async function checkFactoryConfig(factoryFile: string): Promise<ConfigProblem[]> {
  const file = resolve(factoryFile);
  const shape = await shapeOf(file, factoryConfigSchema);
  if (shape.data === undefined) return shape.problems;
  const config = factoryConfigSchema.parse(shape.data ?? {});
  const problems: ConfigProblem[] = [];
  for (const [step, model] of Object.entries(config.models)) {
    if (model !== undefined && !isKnownModel(model)) {
      problems.push({ file, key: `models.${step}`, message: `unknown model ${model} (use haiku, sonnet, opus or a claude-… id)` });
    }
  }
  for (const [channel, project] of Object.entries(config.slack.channels)) {
    const path = projectConfigPath(file, project);
    if (!existsSync(path)) problems.push({ file, key: `slack.channels.${channel}`, message: `missing file ${path}` });
  }
  for (const issue of triggerProblems(config)) problems.push({ file, ...issue });
  return problems;
}

/** Problems of one projects/<name>.yml: its shape, then (when valid) its name, debug and model. */
export async function checkProjectConfig(file: string, factory?: Pick<FactoryConfig, 'mcp'>): Promise<ConfigProblem[]> {
  const path = resolve(file);
  const shape = await shapeOf(path, projectConfigSchema);
  if (shape.data === undefined) return shape.problems;
  const config = projectConfigSchema.parse(shape.data ?? {});
  const problems: ConfigProblem[] = [];
  const expected = basename(path).replace(/\.yml$/, '');
  if (config.name !== expected) {
    problems.push({ file: path, key: 'name', message: `${config.name} does not match the file name ${basename(path)} (expected name: ${expected})` });
  }
  if (factory !== undefined) {
    for (const issue of projectMcpProblems(config, remoteMcpOf(factory))) problems.push({ file: path, ...issue });
  }
  if (config.debug !== undefined) {
    if (isFactoryProject(config.name)) {
      problems.push({ file: path, key: 'debug', message: 'debug applies only to projects other than anthill-factory' });
    }
    if (config.debug.model !== undefined && !isKnownModel(config.debug.model)) {
      problems.push({ file: path, key: 'debug.model', message: `unknown model ${config.debug.model} (use haiku, sonnet, opus or a claude-… id)` });
    }
  }
  return problems;
}

/** Problems of the scheduled job files of a project (FAC-71): one per rejected file; a job needs a channel of its project. */
export async function checkProjectJobs(factoryFile: string, project: string, channels?: Readonly<Record<string, string>>): Promise<ConfigProblem[]> {
  const { jobs, errors } = await loadProjectJobs(factoryFile, project);
  const problems: ConfigProblem[] = errors.map((e) => ({ file: e.file, key: e.key ?? '(file)', message: e.message }));
  if (channels !== undefined && !Object.values(channels).includes(project)) {
    for (const job of jobs) problems.push({ file: job.file, key: 'project', message: `project ${project} has no channel in slack.channels` });
  }
  return problems;
}

/** The project files beside a factory file: `only` when given, else every `projects/*.yml`. */
async function projectFiles(factoryFile: string, only?: string): Promise<string[]> {
  if (only !== undefined) return [projectConfigPath(factoryFile, only)];
  const dir = join(dirname(resolve(factoryFile)), 'projects');
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  return names.filter((name) => name.endsWith('.yml')).sort().map((name) => join(dir, name));
}

/** factory.yml, then every projects/*.yml beside it (or only `project` when given). */
export async function checkConfigTree(factoryFile: string, options: { project?: string } = {}): Promise<ConfigProblem[]> {
  const problems = options.project === undefined ? await checkFactoryConfig(factoryFile) : [];
  const parsed = factoryConfigSchema.safeParse(await readConfigYaml(resolve(factoryFile)).catch(() => undefined));
  const factory = parsed.success ? { mcp: parsed.data.mcp } : undefined;
  for (const file of await projectFiles(factoryFile, options.project)) {
    problems.push(...(await checkProjectConfig(file, factory)));
    problems.push(...(await checkProjectJobs(factoryFile, basename(file).replace(/\.yml$/, ''), parsed.success ? parsed.data.slack.channels : undefined)));
  }
  return problems;
}

/** One line per problem: `<file>: <key>: <message>`. */
export function problemLines(problems: readonly ConfigProblem[]): string[] {
  return problems.map((p) => `${p.file}: ${p.key}: ${p.message}`);
}

/**
 * The `check-config` command. Prints `ok <file>` per clean file and one line per problem.
 * Returns 0 when clean, 2 for problems or a usage error.
 */
export async function checkConfigCommand(
  args: string[],
  out: (line: string) => void = console.log,
  err: (line: string) => void = console.error,
): Promise<number> {
  let values: { config?: string; project?: string };
  try {
    ({ values } = parseArgs({ args, options: { config: { type: 'string' }, project: { type: 'string' } }, allowPositionals: false }));
  } catch (e) {
    err(`factory: ${e instanceof Error ? e.message : String(e)}`);
    err('Usage: factory check-config [--config <factory.yml>] [--project <name>]');
    return 2;
  }
  const factoryFile = resolve(values.config ?? 'factory.yml');
  const files = [...(values.project === undefined ? [factoryFile] : []), ...(await projectFiles(factoryFile, values.project))];
  const parsed = factoryConfigSchema.safeParse(await readConfigYaml(factoryFile).catch(() => undefined));
  const factory = parsed.success ? { mcp: parsed.data.mcp } : undefined;
  let failed = false;
  for (const file of files) {
    const problems = file === factoryFile ? await checkFactoryConfig(file) : await checkProjectConfig(file, factory);
    if (file !== factoryFile) problems.push(...(await checkProjectJobs(factoryFile, basename(file).replace(/\.yml$/, ''), parsed.success ? parsed.data.slack.channels : undefined)));
    if (problems.length === 0) out(`ok ${file}`);
    else {
      failed = true;
      for (const line of problemLines(problems)) err(line);
    }
  }
  return failed ? 2 : 0;
}
