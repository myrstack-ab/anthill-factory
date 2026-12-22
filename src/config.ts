import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { AGENT_STEPS, MCP_WORKFLOWS, REQUEST_TYPES } from './types.js';
import type { AgentStepName, McpWorkflow } from './types.js';
import { PR_REVIEW_RULES } from './pr-review/rules.js';
import type { PrReviewRule } from './pr-review/rules.js';

// ---- factory.yml ----

/**
 * How a loop-back call of `plan` or `implement` gets its context (EVAL_SPEC.md Part A): `cold` a new
 * session with the full prompt, `warm` the step's previous session resumed with a short follow-up,
 * `notes` a new session with the full prompt plus the files and searches of the previous call,
 * `auto` `warm` while the previous call is less than `agents.warm-minutes` old, else `notes`.
 */
export const SESSION_STRATEGIES = ['cold', 'warm', 'notes', 'auto'] as const;
export type SessionStrategy = (typeof SESSION_STRATEGIES)[number];
export const DEFAULT_SESSION_STRATEGY: SessionStrategy = 'cold';

/**
 * The prompt cache lifetime of agent calls (`agents.cache-ttl`, EVAL_SPEC.md A1b), passed to the SDK
 * as `settings.promptCacheTtl`. A cache write costs 1.25x the base input price with `5m`, 2x with `1h`.
 */
export const CACHE_TTLS = ['5m', '1h'] as const;
export type CacheTtl = (typeof CACHE_TTLS)[number];
export const DEFAULT_COMPACT_TOKENS = 200_000;
export const MIN_COMPACT_TOKENS = 20_000;
export const DEFAULT_JOURNAL_CHARS = 20_000;
export const MIN_JOURNAL_CHARS = 2_000;

export const DEFAULT_CACHE_TTL: CacheTtl = '5m';

/**
 * `agents.warm-minutes` per cache lifetime: the default, and the largest value allowed (below the
 * lifetime, so a resumed session still finds its history in the cache).
 */
export const WARM_MINUTES: Readonly<Record<CacheTtl, { default: number; max: number }>> = {
  '5m': { default: 4, max: 4 },
  '1h': { default: 55, max: 59 },
};

/** The `dispatch` section of factory.yml: the limits of the task dispatcher. */
export interface DispatchConfig {
  concurrencyLimit: number;
  pendingLimit: number;
}
export const DEFAULT_CONCURRENCY_LIMIT = 2;
export const DEFAULT_PENDING_LIMIT = 5;

function isRegex(source: string): boolean {
  try {
    new RegExp(source);
    return true;
  } catch {
    return false;
  }
}

export const factoryConfigSchema = z
  .strictObject({
    home: z.string().min(1).default('./data'),
    'task-prefix': z.string().regex(/^[A-Za-z][A-Za-z0-9]*$/, 'must be letters and digits, starting with a letter'),
    slack: z
      .strictObject({
        /** channel id → project name */
        channels: z.record(z.string(), z.string().min(1)).default({}),
        /** Rules that start a workflow from a top-level message matching a regex, without a mention. */
        triggers: z
          .array(
            z.strictObject({
              /** A project named in `channels`. */
              project: z.string().min(1),
              /** Limits the rule to one of the project's channels; default all of them. */
              channel: z.string().min(1).optional(),
              /** JavaScript regex source, no flags, tested against the message text. */
              match: z.string().min(1).refine(isRegex, 'must be a valid regular expression'),
              workflow: z.enum(REQUEST_TYPES),
            }),
          )
          .default([]),
      })
      .superRefine((slack, ctx) => {
        slack.triggers.forEach((rule, i) => {
          const projects = Object.values(slack.channels);
          if (!projects.includes(rule.project)) {
            ctx.addIssue({
              code: 'custom',
              path: ['triggers', i, 'project'],
              message: `no channel of project ${rule.project} in slack.channels`,
            });
          }
          if (rule.channel !== undefined && slack.channels[rule.channel] !== rule.project) {
            ctx.addIssue({
              code: 'custom',
              path: ['triggers', i, 'channel'],
              message: `channel ${rule.channel} is not a channel of project ${rule.project} in slack.channels`,
            });
          }
        });
      })
      .default({ channels: {}, triggers: [] }),
    models: z.strictObject({
      extract: z.string().min(1),
      judge: z.string().min(1),
      review: z.string().min(1),
      /** The `implement` step's model; default `DEFAULT_MODELS.implement`. */
      implement: z.string().min(1).optional(),
      /** The `revise` step's model; default `DEFAULT_MODELS.revise`. */
      revise: z.string().min(1).optional(),
      /** The `plan` step's model; default `DEFAULT_MODELS.plan`. */
      plan: z.string().min(1).optional(),
      /** The `sketch` step's model; default `DEFAULT_MODELS.sketch`. */
      sketch: z.string().min(1).optional(),
      /** The `investigate` step's model; default `DEFAULT_MODELS.investigate`. */
      investigate: z.string().min(1).optional(),
      /** The `factory-debug` step's model, also its readers'; default `DEFAULT_MODELS['factory-debug']`. */
      'factory-debug': z.string().min(1).optional(),
      /** The `product-debug` step's model; default `DEFAULT_MODELS['product-debug']`. A project's `debug.model` wins. */
      'product-debug': z.string().min(1).optional(),
      /** The model that classifies sign-off answers (both gates); default `DEFAULT_MODELS['sign-off']`. */
      'sign-off': z.string().min(1).optional(),
      /** The Controller agent's model; default `DEFAULT_MODELS.controller`. */
      controller: z.string().min(1).optional(),
      /** The interactive session agent's model when the launch message names none; default `DEFAULT_MODELS.session`. */
      session: z.string().min(1).optional(),
      /** The `ideation` step's model; default `DEFAULT_MODELS.ideation`. */
      ideation: z.string().min(1).optional(),
      /** The `configure` step's model; default `DEFAULT_MODELS.configure`. */
      configure: z.string().min(1).optional(),
      /** The `accept-plan` agent's model (the acceptance scenarios, FACTORY_SPEC §7.6); default `DEFAULT_MODELS['accept-plan']`. */
      'accept-plan': z.string().min(1).optional(),
      /** The `accept` agent's model (runs the acceptance scenarios as a user); default `DEFAULT_MODELS.accept`. */
      accept: z.string().min(1).optional(),
      /** The `survey` step's model; default `DEFAULT_MODELS.survey`. */
      survey: z.string().min(1).optional(),
      /** The model of the reader agents a step delegates reading to (SURVEY_SPEC.md §2); default `DEFAULT_MODELS.reader`. */
      reader: z.string().min(1).optional(),
      /** The overseer's model (FAC-47); default `DEFAULT_MODELS.overseer`. */
      overseer: z.string().min(1).optional(),
      /** The controller session that answers a worker's escalation (FAC-57); default `DEFAULT_MODELS.escalation`. */
      escalation: z.string().min(1).optional(),
    }),
    'dry-run': z.boolean().default(false),
    agents: z
      .strictObject({
        /** The session strategy of loop-back calls of `plan` and `implement`. */
        session: z.enum(SESSION_STRATEGIES).default(DEFAULT_SESSION_STRATEGY),
        /** The prompt cache lifetime of every agent call. */
        'cache-ttl': z.enum(CACHE_TTLS).default(DEFAULT_CACHE_TTL),
        /** `auto`: the longest gap, in minutes, after which the previous session is resumed; below the cache lifetime. */
        'warm-minutes': z.number().int().min(1).max(59).optional(),
      })
      .superRefine((agents, ctx) => {
        const { max } = WARM_MINUTES[agents['cache-ttl']];
        const minutes = agents['warm-minutes'];
        if (minutes !== undefined && minutes > max) {
          ctx.addIssue({ code: 'custom', path: ['warm-minutes'], message: `must be 1-${max} with cache-ttl ${agents['cache-ttl']}` });
        }
      })
      .default({ session: DEFAULT_SESSION_STRATEGY, 'cache-ttl': DEFAULT_CACHE_TTL }),
    watch: z
      .strictObject({
        /** How often `factory watch` checks the upstream branch. */
        'interval-minutes': z.number().positive().default(5),
        /** Slack channel id for the watch's update notices; absent: none. */
        notify: z.string().min(1).optional(),
      })
      .optional(),
    dispatch: z
      .strictObject({
        /** How many task runs execute at once. */
        'concurrency-limit': z.number().int().min(1).default(DEFAULT_CONCURRENCY_LIMIT),
        /** How many more jobs may wait (queued, or waiting for input); ongoing jobs <= concurrency + pending. */
        'pending-limit': z.number().int().min(0).default(DEFAULT_PENDING_LIMIT),
      })
      .default({ 'concurrency-limit': DEFAULT_CONCURRENCY_LIMIT, 'pending-limit': DEFAULT_PENDING_LIMIT }),
    /** Remote MCP servers (HTTP) handed to the agent calls of the listed steps (spec §9.1). */
    mcp: z
      .record(
        z
          .string()
          .regex(/^[a-z][a-z0-9-]*$/, 'must be lowercase letters, digits and -, starting with a letter')
          .refine((name) => name !== 'factory', 'factory is the name of the in-process server'),
        z.strictObject({
          /** The server's streamable HTTP endpoint; https only. */
          url: z.url({ protocol: /^https$/, error: 'must be an https URL' }),
          /** The agent steps whose calls get the server and all its tools. Omit to enable it only per project and workflow. */
          steps: z.array(z.enum(AGENT_STEPS)).min(1).optional(),
        }),
      )
      .default({}),
    /** The overseer, an agent that watches failed jobs (FAC-47). */
    overseer: z
      .strictObject({
        enabled: z.boolean().default(true),
        /** The context size (tokens) at which the overseer updates its journal and compacts. */
        'compact-tokens': z.number().int().min(MIN_COMPACT_TOKENS).default(DEFAULT_COMPACT_TOKENS),
        /** The journal's longest length in characters; a longer one is summarized. */
        'journal-chars': z.number().int().min(MIN_JOURNAL_CHARS).default(DEFAULT_JOURNAL_CHARS),
        /** The Slack channel for systemic suggestions; default `watch.notify`. */
        channel: z.string().min(1).optional(),
      })
      .optional(),
    web: z
      .strictObject({
        /** The address the web server listens on. */
        host: z.string().min(1).default('127.0.0.1'),
        /** The port the web server listens on. */
        port: z.number().int().min(1).max(65535).default(4280),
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
      agents?: AgentsConfig;
      dispatch?: DispatchConfig;
      watch?: WatchConfig;
      web?: WebConfig;
      mcp?: RemoteMcpServer[];
      overseer?: OverseerConfig;
    } = {
      home: c.home,
      taskPrefix: c['task-prefix'],
      slack: c.slack,
      models: c.models,
      dryRun: c['dry-run'],
      agents: {
        session: c.agents.session,
        cacheTtl: c.agents['cache-ttl'],
        warmMinutes: c.agents['warm-minutes'] ?? WARM_MINUTES[c.agents['cache-ttl']].default,
      },
      dispatch: { concurrencyLimit: c.dispatch['concurrency-limit'], pendingLimit: c.dispatch['pending-limit'] },
    };
    if (c.watch !== undefined) {
      config.watch = {
        intervalMinutes: c.watch['interval-minutes'],
        ...(c.watch.notify === undefined ? {} : { notify: c.watch.notify }),
      };
    }
    if (c.overseer !== undefined) {
      config.overseer = {
        enabled: c.overseer.enabled,
        compactTokens: c.overseer['compact-tokens'],
        journalChars: c.overseer['journal-chars'],
        ...(c.overseer.channel === undefined ? {} : { channel: c.overseer.channel }),
      };
    }
    if (c.web !== undefined) config.web = { host: c.web.host, port: c.web.port };
    const mcp = Object.entries(c.mcp).map(([name, server]) => ({ name, url: server.url, steps: server.steps ?? [] }));
    if (mcp.length > 0) config.mcp = mcp;
    return config;
  });

/**
 * The `agents` section of factory.yml. Always set on a loaded config (`session` default
 * `DEFAULT_SESSION_STRATEGY`); the type admits its absence for configs built in code — read it
 * through `sessionStrategyOf`.
 */
export interface AgentsConfig {
  session: SessionStrategy;
  /** `agents.cache-ttl`; read it through `cacheTtlOf`. */
  cacheTtl?: CacheTtl;
  /** `agents.warm-minutes`; read it through `warmMinutesOf`. */
  warmMinutes?: number;
}

/** The session strategy of a factory config: `agents.session`, default `DEFAULT_SESSION_STRATEGY`. */
export function sessionStrategyOf(config: Pick<FactoryConfig, 'agents'>): SessionStrategy {
  return config.agents?.session ?? DEFAULT_SESSION_STRATEGY;
}

/** One entry of `mcp` in factory.yml: a remote MCP server and the agent steps that get it (spec §9.1). */
export interface RemoteMcpServer {
  /** The key in `mcp`; the SDK names the server's tools `mcp__<name>__<tool>`. */
  name: string;
  url: string;
  steps: AgentStepName[];
}

/** The `mcp` servers of a factory config; none when the key is absent. */
export function remoteMcpOf(config: Pick<FactoryConfig, 'mcp'>): RemoteMcpServer[] {
  return config.mcp ?? [];
}

/** `agents.cache-ttl` of a factory config, default `DEFAULT_CACHE_TTL`. */
export function cacheTtlOf(config: Pick<FactoryConfig, 'agents'>): CacheTtl {
  return config.agents?.cacheTtl ?? DEFAULT_CACHE_TTL;
}

/** `agents.warm-minutes` of a factory config, default the `WARM_MINUTES` default of its cache lifetime. */
export function warmMinutesOf(config: Pick<FactoryConfig, 'agents'>): number {
  return config.agents?.warmMinutes ?? WARM_MINUTES[cacheTtlOf(config)].default;
}

/** The `overseer` section of factory.yml (FAC-47). */
export interface OverseerConfig {
  enabled: boolean;
  compactTokens: number;
  journalChars: number;
  /** Slack channel id for systemic suggestions. */
  channel?: string;
}

/** The overseer settings of a factory config, with the defaults for an absent `overseer` section. */
export function overseerSettings(config: Pick<FactoryConfig, 'overseer'>): OverseerConfig {
  return config.overseer ?? { enabled: true, compactTokens: DEFAULT_COMPACT_TOKENS, journalChars: DEFAULT_JOURNAL_CHARS };
}

/** The `web` section of factory.yml (see WATCH_SPEC.md). */
export interface WebConfig {
  host: string;
  port: number;
}

export const DEFAULT_WEB_HOST = '127.0.0.1';
export const DEFAULT_WEB_PORT = 4280;

/** The web server settings of a factory config, with the defaults for an absent `web` section. */
export function webSettings(config: FactoryConfig): WebConfig {
  return config.web ?? { host: DEFAULT_WEB_HOST, port: DEFAULT_WEB_PORT };
}

/** The `watch` section of factory.yml (see WATCH_SPEC.md). */
export interface WatchConfig {
  intervalMinutes: number;
  /** Slack channel id for update notices. */
  notify?: string;
}

/** The default upstream check interval of `factory watch`. */
export const DEFAULT_WATCH_INTERVAL_MINUTES = 5;

/** The dispatcher limits of a factory config, with the defaults for an absent `dispatch` section. */
export function dispatchOf(config: Pick<FactoryConfig, 'dispatch'>): DispatchConfig {
  return config.dispatch ?? { concurrencyLimit: DEFAULT_CONCURRENCY_LIMIT, pendingLimit: DEFAULT_PENDING_LIMIT };
}

/** `home` is an absolute path once loaded with `loadFactoryConfig`. */
export type FactoryConfig = z.output<typeof factoryConfigSchema>;
export type TriggerRule = FactoryConfig['slack']['triggers'][number];

/** The model of an agent step when `factory.yml` names none (FACTORY_SPEC §8). */
export const DEFAULT_MODELS = {
  implement: 'sonnet',
  configure: 'sonnet',
  revise: 'sonnet',
  plan: 'opus',
  sketch: 'sonnet',
  investigate: 'sonnet',
  'sign-off': 'haiku',
  controller: 'sonnet',
  session: 'sonnet',
  survey: 'haiku',
  ideation: 'sonnet',
  'accept-plan': 'sonnet',
  accept: 'sonnet',
  reader: 'haiku',
  'factory-debug': 'opus',
  'product-debug': 'sonnet',
  overseer: 'sonnet',
  escalation: 'sonnet',
} as const;

/** The model of an agent step: `models.<step>` of factory.yml, else its default (`DEFAULT_MODELS`). */
export function stepModel(config: FactoryConfig, step: keyof FactoryConfig['models']): string {
  const configured = config.models[step];
  if (configured !== undefined) return configured;
  if (step in DEFAULT_MODELS) return DEFAULT_MODELS[step as keyof typeof DEFAULT_MODELS];
  throw new Error(`factory.yml: no model for step ${step}`);
}

/** The model of the `product-debug` debugger: the project's `debug.model`, else `models.product-debug`, else the default. */
export function productDebugModel(factory: FactoryConfig, project: ProjectConfig): string {
  return project.debug?.model ?? stepModel(factory, 'product-debug');
}

/**
 * The model of the reader agents (SURVEY_SPEC.md §7): `models.reader` of factory.yml, else
 * `DEFAULT_MODELS.reader`. `reader` is not a step; its usage is part of its parent's call.
 */
export function readerModel(config: FactoryConfig): string {
  return stepModel(config, 'reader');
}

/** The watch settings of a factory config, with the defaults for an absent `watch` section. */
export function watchSettings(config: FactoryConfig): WatchConfig {
  return config.watch ?? { intervalMinutes: DEFAULT_WATCH_INTERVAL_MINUTES };
}

// ---- projects/<name>.yml ----

/** The default of a project's `limits.revision-rounds`. */
export const DEFAULT_REVISION_ROUNDS = 3;

/** The default label of the GitHub issues sync (FAC-35). */
export const DEFAULT_ISSUE_LABEL = 'READY';
/** The default minutes between two polls of the GitHub issues sync (FAC-35). */
export const DEFAULT_ISSUE_INTERVAL_MINUTES = 5;

/** PR watching (FAC-8): the states that start a workflow, the workflows, and the defaults. */
export const PR_WATCH_TRIGGERS = ['conflict', 'checks-failed', 'green'] as const;
export type PrWatchTrigger = (typeof PR_WATCH_TRIGGERS)[number];
export const PR_WATCH_WORKFLOWS = ['revision', 'notify', 'pr-review'] as const;
export type PrWatchWorkflow = (typeof PR_WATCH_WORKFLOWS)[number];
export const DEFAULT_PR_WATCH_INTERVAL_MINUTES = 5;
export const DEFAULT_PR_WATCH_MAX_INVOCATIONS = 3;
export const DEFAULT_PR_WATCH_WORKFLOWS: Record<PrWatchTrigger, PrWatchWorkflow> = {
  conflict: 'revision',
  'checks-failed': 'revision',
  green: 'notify',
};

export interface PrWatchTriggerSettings {
  workflow: PrWatchWorkflow;
  maxInvocations: number;
  instructions?: string;
}
export interface PrWatchSettings {
  intervalMinutes: number;
  /** Only the enabled triggers. */
  triggers: Partial<Record<PrWatchTrigger, PrWatchTriggerSettings>>;
}

/** PR review auto-merge (FAC-32): the base postures and the defaults. */
export const AUTO_MERGE_MODES = ['explicit_approve', 'explicit_deny'] as const;
export type AutoMergeMode = (typeof AUTO_MERGE_MODES)[number];
export interface AutoMergeSettings {
  mode: AutoMergeMode;
  rules: PrReviewRule[];
}
export const DEFAULT_AUTO_MERGE: AutoMergeSettings = { mode: 'explicit_approve', rules: ['docs-only'] };

const command = z.string().min(1).optional();
const positiveInt = z.number().int().positive();

/** How a user meets a project (FACTORY_SPEC §7.6): what the `accept` step exercises. */
export const ACCEPT_KINDS = ['cli', 'web', 'service', 'library'] as const;
export type AcceptKind = (typeof ACCEPT_KINDS)[number];
/** The default of `accept.ready-timeout-seconds`. */
export const DEFAULT_ACCEPT_READY_SECONDS = 60;

/** A project's `accept` block, loaded. */
export interface AcceptSettings {
  enabled: boolean;
  kind: AcceptKind;
  /** A long-running command the step starts before the agent and stops after; `{port}` is a free port. */
  start?: string;
  /** Where the started program answers; `{port}` is the same port. */
  url?: string;
  readyTimeoutSeconds: number;
  /** Free text: how a user exercises the project. */
  notes: string;
}

function prWatchTrigger(name: PrWatchTrigger) {
  const greenOnly = name === 'green' ? '' : ' `pr-review` is rejected here (allowed only on green).';
  return z
    .strictObject({
      enabled: z.boolean().describe(`Whether the ${name} trigger is on.`),
      workflow: z
        .enum(PR_WATCH_WORKFLOWS)
        .optional()
        .describe(`Workflow that runs when the PR state is \`${name}\`. Default \`${DEFAULT_PR_WATCH_WORKFLOWS[name]}\`.${greenOnly}`),
      instructions: z.string().min(1).optional().describe('Extra instructions for the workflow agent.'),
      'max-invocations': positiveInt
        .optional()
        .describe('Most workflow runs per PR for this trigger. Default: the block-level `max-invocations`.'),
    })
    .optional()
    .describe(`Optional ${name} trigger; absent means off.`);
}

interface PrWatchTriggerBlock {
  enabled: boolean;
  workflow?: PrWatchWorkflow | undefined;
  instructions?: string | undefined;
  'max-invocations'?: number | undefined;
}

function prWatchSettings(block: {
  'interval-minutes': number;
  'max-invocations': number;
  conflict?: PrWatchTriggerBlock | undefined;
  'checks-failed'?: PrWatchTriggerBlock | undefined;
  green?: PrWatchTriggerBlock | undefined;
}): PrWatchSettings {
  const triggers: PrWatchSettings['triggers'] = {};
  for (const name of PR_WATCH_TRIGGERS) {
    const t = block[name];
    if (t === undefined || !t.enabled) continue;
    triggers[name] = {
      workflow: t.workflow ?? DEFAULT_PR_WATCH_WORKFLOWS[name],
      maxInvocations: t['max-invocations'] ?? block['max-invocations'],
      ...(t.instructions !== undefined ? { instructions: t.instructions } : {}),
    };
  }
  return { intervalMinutes: block['interval-minutes'], triggers };
}

function projectMcpBlock() {
  const names = z.array(z.string().regex(/^[a-z][a-z0-9-]*$/, 'must be lowercase letters, digits and -, starting with a letter'));
  const shape = Object.fromEntries(
    MCP_WORKFLOWS.map((w) => [w, names.optional().describe(`Names of the factory.yml \`mcp\` servers enabled for the ${w} workflow. Default none.`)]),
  ) as Record<McpWorkflow, z.ZodOptional<typeof names>>;
  return z.strictObject(shape).optional().describe('MCP servers per workflow, by name from factory.yml `mcp`; a workflow with no entry gets none. Optional block.');
}

export const projectConfigSchema = z
  .strictObject({
    name: z.string().min(1).describe('Project name; the file is projects/<name>.yml.'),
    repo: z.string().regex(/^[^/\s]+\/[^/\s]+$/, 'must be GitHub owner/name').describe('GitHub repository, owner/name.'),
    base: z.string().min(1).describe('Base branch that pull requests target.'),
    stack: z.string().default('').describe('Free-text description of the stack, given to agents.'),
    commands: z
      .strictObject({
        install: command.describe('Install command.'),
        build: command.describe('Build or typecheck command.'),
        lint: command.describe('Lint command.'),
        test: command.describe('Test command.'),
      })
      .default({})
      .describe('Shell commands agents and gates run.'),
    tests: z.array(z.string().min(1)).default([]).describe('Glob patterns of test files.'),
    protected: z.array(z.string().min(1)).default([]).describe('Glob patterns of paths agents must not change.'),
    limits: z
      .strictObject({
        files: positiveInt.describe('Most files one change may touch.'),
        lines: positiveInt.describe('Most lines one change may add plus remove.'),
        rewinds: z.number().int().min(0).describe('Most rewinds of a pipeline run.'),
        'step-timeout-minutes': z.number().positive().describe('Minutes before a step times out.'),
        'revision-rounds': positiveInt
          .default(DEFAULT_REVISION_ROUNDS)
          .describe("How many rounds a sign-off gate's subject may have before the gate gives up."),
      })
      .describe('Size and effort limits.'),
    'github-issues': z
      .strictObject({
        enabled: z.boolean().describe('Whether the GitHub issues sync is on.'),
        label: z.string().min(1).default(DEFAULT_ISSUE_LABEL).describe('Issue label that marks an issue ready to pick up.'),
        'interval-minutes': z.number().positive().default(DEFAULT_ISSUE_INTERVAL_MINUTES).describe('Minutes between polls.'),
      })
      .optional()
      .describe('GitHub issues sync; optional block, absent means off.'),
    'pr-watch': z
      .strictObject({
        'interval-minutes': z
          .number()
          .positive()
          .default(DEFAULT_PR_WATCH_INTERVAL_MINUTES)
          .describe('Minutes between PR checks.'),
        'max-invocations': positiveInt
          .default(DEFAULT_PR_WATCH_MAX_INVOCATIONS)
          .describe('Default most workflow runs per PR and trigger.'),
        conflict: prWatchTrigger('conflict'),
        'checks-failed': prWatchTrigger('checks-failed'),
        green: prWatchTrigger('green'),
      })
      .superRefine((block, ctx) => {
        for (const name of ['conflict', 'checks-failed'] as const) {
          if (block[name]?.workflow === 'pr-review') {
            ctx.addIssue({
              code: 'custom',
              path: [name, 'workflow'],
              message: 'pr-review is allowed only on green',
            });
          }
        }
      })
      .optional()
      .describe('PR watching; optional block, absent means off. All PR-watch settings live here.'),
    'pull-requests': z
      .strictObject({
        'auto-merge': z
          .strictObject({
            mode: z.enum(AUTO_MERGE_MODES).default('explicit_approve').describe('Base posture of the auto-merge gate.'),
            rules: z
              .array(z.enum(PR_REVIEW_RULES))
              .min(1)
              .default(['docs-only'])
              .describe('Rules that change the posture.'),
          })
          .describe('Auto-merge gate settings.'),
      })
      .optional()
      .describe('PR review settings; optional block, absent means the defaults. PR watching is configured under `pr-watch`, not here.'),
    accept: z
      .strictObject({
        enabled: z.boolean().default(true).describe('Whether the `accept` step runs; `false` records it as skipped.'),
        kind: z.enum(ACCEPT_KINDS).describe('How a user meets the project: `cli` (a command line), `web` (pages in a browser), `service` (an HTTP API) or `library` (code that imports it).'),
        start: command.describe(
          'Long-running command the step starts in the worktree before the agent and stops after (its whole process group), e.g. a dev server. `{port}` is replaced by a free port, also given as `PORT`.',
        ),
        url: z.string().min(1).optional().describe('Where the started program answers, e.g. `http://127.0.0.1:{port}/`; the step waits until it responds.'),
        'ready-timeout-seconds': z
          .number()
          .positive()
          .default(DEFAULT_ACCEPT_READY_SECONDS)
          .describe('Seconds the step waits for `url` to respond after `start`.'),
        notes: z.string().default('').describe('Free text for the agent: how a user runs and exercises the project (commands, pages, sample data, credentials to avoid).'),
      })
      .optional()
      .describe('The acceptance test (`accept` step): how an agent uses the project as a user would. Optional block; absent, the agent works it out from the stack and the README.'),
    mcp: projectMcpBlock(),
    debug: z
      .strictObject({
        context: z.string().optional().describe('Free-form project-specific instructions for the debugger agent.'),
        model: z.string().min(1).optional().describe('Model for the debugger agent.'),
      })
      .optional()
      .describe("The `product-debug` workflow's settings; optional block, absent means the defaults."),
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
      revisionRounds: c.limits['revision-rounds'],
    } as ProjectLimits,
    ...(c.mcp === undefined ? {} : { mcp: c.mcp as Partial<Record<McpWorkflow, string[]>> }),
    ...(c.accept === undefined
      ? {}
      : {
          accept: {
            enabled: c.accept.enabled,
            kind: c.accept.kind,
            ...(c.accept.start !== undefined ? { start: c.accept.start } : {}),
            ...(c.accept.url !== undefined ? { url: c.accept.url } : {}),
            readyTimeoutSeconds: c.accept['ready-timeout-seconds'],
            notes: c.accept.notes.trim(),
          } as AcceptSettings,
        }),
    ...(c.debug === undefined
      ? {}
      : {
          debug: {
            ...(c.debug.context !== undefined ? { context: c.debug.context.trim() } : {}),
            ...(c.debug.model !== undefined ? { model: c.debug.model } : {}),
          },
        }),
    ...(c['github-issues'] === undefined
      ? {}
      : {
          githubIssues: {
            enabled: c['github-issues'].enabled,
            label: c['github-issues'].label,
            intervalMinutes: c['github-issues']['interval-minutes'],
          },
        }),
    ...(c['pr-watch'] === undefined ? {} : { prWatch: prWatchSettings(c['pr-watch']) }),
    ...(c['pull-requests'] === undefined
      ? {}
      : {
          pullRequests: {
            autoMerge: {
              mode: c['pull-requests']['auto-merge'].mode,
              rules: c['pull-requests']['auto-merge'].rules as PrReviewRule[],
            } as AutoMergeSettings,
          },
        }),
  }));

export type ProjectConfig = z.output<typeof projectConfigSchema>;

/**
 * A project's limits. `revisionRounds` is always set on a loaded config (default
 * `DEFAULT_REVISION_ROUNDS`); the type admits its absence for configs built in code — read it through
 * `revisionRoundsOf`.
 */
export interface ProjectLimits {
  files: number;
  lines: number;
  rewinds: number;
  stepTimeoutMinutes: number;
  revisionRounds?: number;
}

/** A project's round limit of every sign-off gate: `limits.revision-rounds`, default `DEFAULT_REVISION_ROUNDS`. */
export function revisionRoundsOf(project: ProjectConfig): number {
  return project.limits.revisionRounds ?? DEFAULT_REVISION_ROUNDS;
}

/** A project's auto-merge settings (FAC-32); without the `pull-requests` block, the defaults. */
export function autoMergeSettings(project: ProjectConfig): AutoMergeSettings {
  return project.pullRequests?.autoMerge ?? DEFAULT_AUTO_MERGE;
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

/** Every problem of already-parsed YAML against a schema: the key path and the message. */
export function configIssues(schema: z.ZodType, data: unknown): { key: string; message: string }[] {
  const result = schema.safeParse(data ?? {});
  if (result.success) return [];
  return result.error.issues.map((issue) => ({ key: issueKey(issue), message: issue.message }));
}

/** Validates already-parsed YAML; throws a ConfigError naming the offending key. */
export function parseConfig<S extends z.ZodType>(schema: S, data: unknown, file: string): z.output<S> {
  const result = schema.safeParse(data ?? {});
  if (result.success) return result.data;
  const lines = result.error.issues.map((issue) => `${issueKey(issue)}: ${issue.message}`);
  throw new ConfigError(file, `${file}: invalid config — ${lines.join('; ')}`, issueKey(result.error.issues[0]!));
}

/** Reads and parses a YAML config file; throws a ConfigError when unreadable or not YAML. */
export async function readConfigYaml(file: string): Promise<unknown> {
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
  const config = parseConfig(factoryConfigSchema, await readConfigYaml(path), path);
  return { ...config, home: resolve(dirname(path), config.home) };
}

/** Loads and validates one projects/<name>.yml. */
export async function loadProjectConfig(file: string, factory?: Pick<FactoryConfig, 'mcp'>): Promise<ProjectConfig> {
  const path = resolve(file);
  const project = parseConfig(projectConfigSchema, await readConfigYaml(path), path);
  if (factory !== undefined) {
    const problem = projectMcpProblems(project, remoteMcpOf(factory))[0];
    if (problem !== undefined) throw new ConfigError(path, `${path}: ${problem.key}: ${problem.message}`, problem.key);
  }
  return project;
}

/** The server names in a project's `mcp` that factory.yml does not define. */
export function projectMcpProblems(project: Pick<ProjectConfig, 'mcp'>, servers: readonly RemoteMcpServer[]): { key: string; message: string }[] {
  const problems: { key: string; message: string }[] = [];
  for (const [workflow, names] of Object.entries(project.mcp ?? {})) {
    for (const name of names ?? []) {
      if (!servers.some((s) => s.name === name)) problems.push({ key: `mcp.${workflow}`, message: `unknown server ${name} (not in factory.yml mcp)` });
    }
  }
  return problems;
}

/** The path of a project's config: `projects/<name>.yml` beside factory.yml. */
export function projectConfigPath(factoryFile: string, name: string): string {
  return join(dirname(resolve(factoryFile)), 'projects', `${name}.yml`);
}
