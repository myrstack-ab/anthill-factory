import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';

// ---- factory.yml ----

export const factoryConfigSchema = z
  .strictObject({
    home: z.string().min(1).default('./data'),
    'task-prefix': z.string().regex(/^[A-Za-z][A-Za-z0-9]*$/, 'must be letters and digits, starting with a letter'),
    slack: z
      .strictObject({
        /** channel id → project name */
        channels: z.record(z.string(), z.string().min(1)).default({}),
      })
      .default({ channels: {} }),
    models: z.strictObject({
      extract: z.string().min(1),
      judge: z.string().min(1),
      implement: z.string().min(1),
      review: z.string().min(1),
      /** The `sketch` step's model (ROUTE_SPEC §10). */
      sketch: z.string().min(1).optional(),
      /** The `sign-off` step's model (ROUTE_SPEC §10). */
      'sign-off': z.string().min(1).optional(),
    }),
    'dry-run': z.boolean().default(false),
    watch: z
      .strictObject({
        /** How often `factory watch` checks the upstream branch. */
        'interval-minutes': z.number().positive().default(5),
        /** Slack channel id for the watch's update notices; absent: none. */
        notify: z.string().min(1).optional(),
      })
      .optional(),
  })
  .transform((c) => {
    const config: {
      home: string;
      taskPrefix: string;
      slack: typeof c.slack;
      models: typeof c.models;
      dryRun: boolean;
      watch?: WatchConfig;
    } = {
      home: c.home,
      taskPrefix: c['task-prefix'],
      slack: c.slack,
      models: c.models,
      dryRun: c['dry-run'],
    };
    if (c.watch !== undefined) {
      config.watch = {
        intervalMinutes: c.watch['interval-minutes'],
        ...(c.watch.notify === undefined ? {} : { notify: c.watch.notify }),
      };
    }
    return config;
  });

/** The `watch` section of factory.yml (see WATCH_SPEC.md). */
export interface WatchConfig {
  intervalMinutes: number;
  /** Slack channel id for update notices. */
  notify?: string;
}

/** The default upstream check interval of `factory watch`. */
export const DEFAULT_WATCH_INTERVAL_MINUTES = 5;

/** `home` is an absolute path once loaded with `loadFactoryConfig`. */
export type FactoryConfig = z.output<typeof factoryConfigSchema>;

/**
 * The models of the route steps when `factory.yml` names none (ROUTE_SPEC §10): an existing
 * factory.yml with the four original models still loads and runs.
 */
export const DEFAULT_ROUTE_MODELS = { sketch: 'sonnet', 'sign-off': 'haiku' } as const;

/** The model of an agent step: `models.<step>` of factory.yml, else its default (`DEFAULT_ROUTE_MODELS`). */
export function stepModel(config: FactoryConfig, step: keyof FactoryConfig['models']): string {
  const configured = config.models[step];
  if (configured !== undefined) return configured;
  if (step === 'sketch' || step === 'sign-off') return DEFAULT_ROUTE_MODELS[step];
  throw new Error(`factory.yml: no model for step ${step}`);
}

/** The watch settings of a factory config, with the defaults for an absent `watch` section. */
export function watchSettings(config: FactoryConfig): WatchConfig {
  return config.watch ?? { intervalMinutes: DEFAULT_WATCH_INTERVAL_MINUTES };
}

// ---- projects/<name>.yml ----

/** The default of a project's `limits.sketch-rounds`. */
export const DEFAULT_SKETCH_ROUNDS = 3;

const command = z.string().min(1).optional();
const positiveInt = z.number().int().positive();

export const projectConfigSchema = z
  .strictObject({
    name: z.string().min(1),
    repo: z.string().regex(/^[^/\s]+\/[^/\s]+$/, 'must be GitHub owner/name'),
    base: z.string().min(1),
    stack: z.string().default(''),
    commands: z
      .strictObject({ install: command, build: command, lint: command, test: command })
      .default({}),
    tests: z.array(z.string().min(1)).default([]),
    protected: z.array(z.string().min(1)).default([]),
    limits: z.strictObject({
      files: positiveInt,
      lines: positiveInt,
      rewinds: z.number().int().min(0),
      'step-timeout-minutes': z.number().positive(),
      /** How many sketch rounds a task may have before sign-off gives up (ROUTE_SPEC §5). */
      'sketch-rounds': positiveInt.default(DEFAULT_SKETCH_ROUNDS),
    }),
  })
  .transform((c) => ({
    name: c.name,
    repo: c.repo,
    base: c.base,
    stack: c.stack.trim(),
    commands: c.commands,
    tests: c.tests,
    protected: c.protected,
    limits: {
      files: c.limits.files,
      lines: c.limits.lines,
      rewinds: c.limits.rewinds,
      stepTimeoutMinutes: c.limits['step-timeout-minutes'],
      sketchRounds: c.limits['sketch-rounds'],
    } as ProjectLimits,
  }));

export type ProjectConfig = z.output<typeof projectConfigSchema>;

/**
 * A project's limits. `sketchRounds` is always set on a loaded config (default
 * `DEFAULT_SKETCH_ROUNDS`); the type admits its absence for configs built in code — read it through
 * `sketchRoundsOf`.
 */
export interface ProjectLimits {
  files: number;
  lines: number;
  rewinds: number;
  stepTimeoutMinutes: number;
  sketchRounds?: number;
}

/** A project's sketch-round limit: `limits.sketch-rounds`, default `DEFAULT_SKETCH_ROUNDS`. */
export function sketchRoundsOf(project: ProjectConfig): number {
  return project.limits.sketchRounds ?? DEFAULT_SKETCH_ROUNDS;
}

// ---- loading ----

/** Thrown for an unreadable, unparsable or invalid config file. `key` is the offending YAML key path. */
export class ConfigError extends Error {
  readonly file: string;
  readonly key?: string;
  constructor(file: string, message: string, key?: string) {
    super(message);
    this.name = 'ConfigError';
    this.file = file;
    this.key = key;
  }
}

function issueKey(issue: z.core.$ZodIssue): string {
  const path = issue.path.map(String);
  if (issue.code === 'unrecognized_keys' && issue.keys.length > 0) path.push(String(issue.keys[0]));
  return path.join('.') || '(root)';
}

/** Validates already-parsed YAML; throws a ConfigError naming the offending key. */
export function parseConfig<S extends z.ZodType>(schema: S, data: unknown, file: string): z.output<S> {
  const result = schema.safeParse(data ?? {});
  if (result.success) return result.data;
  const lines = result.error.issues.map((issue) => `${issueKey(issue)}: ${issue.message}`);
  throw new ConfigError(file, `${file}: invalid config — ${lines.join('; ')}`, issueKey(result.error.issues[0]!));
}

async function loadYaml(file: string): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (err) {
    throw new ConfigError(file, `${file}: cannot read config — ${(err as Error).message}`);
  }
  try {
    return parseYaml(text);
  } catch (err) {
    throw new ConfigError(file, `${file}: invalid YAML — ${(err as Error).message}`);
  }
}

/** Loads and validates factory.yml; `home` is resolved relative to the file's directory. */
export async function loadFactoryConfig(file: string): Promise<FactoryConfig> {
  const path = resolve(file);
  const config = parseConfig(factoryConfigSchema, await loadYaml(path), path);
  return { ...config, home: resolve(dirname(path), config.home) };
}

/** Loads and validates one projects/<name>.yml. */
export async function loadProjectConfig(file: string): Promise<ProjectConfig> {
  const path = resolve(file);
  return parseConfig(projectConfigSchema, await loadYaml(path), path);
}

/** The path of a project's config: `projects/<name>.yml` beside factory.yml. */
export function projectConfigPath(factoryFile: string, name: string): string {
  return join(dirname(resolve(factoryFile)), 'projects', `${name}.yml`);
}
