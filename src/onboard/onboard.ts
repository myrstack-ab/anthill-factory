import { tool } from '@anthropic-ai/claude-agent-sdk';
import { stringify as stringifyYaml } from 'yaml';
import { z } from 'zod';
import type { SlackDirectory } from '../channel/slack.js';
import { ConfigError, parseConfig, projectConfigSchema } from '../config.js';
import type { ProjectConfig } from '../config.js';
import type { SubmitOutcome, TaskJob } from '../dispatch/dispatcher.js';
import { FACTORY_PROJECT, isFactoryProject } from '../factory-project.js';
import { githubRemote } from '../git/workspace.js';
import { slackThreadLink } from '../report.js';
import { taskSource } from '../steps/file.js';
import type { ControllerOptions, ControllerSession } from '../steps/controller.js';
import type { RunContext, SdkTool } from '../types.js';
import { devEnvCheck, remoteHead, sanityCheck } from './checks.js';
import { openConfigPr } from './config-pr.js';
import type { ConfigPrGitHub } from './config-pr.js';

/** The workspace recorded when `auth.test` cannot name it. */
export const DEFAULT_WORKSPACE = 'Myrstack';

/** What the onboarding tool needs from the running factory (built in `cli.ts`; tests pass fakes). */
export interface OnboardHost {
  home: string;
  /** True when the name is used: a project file, a channel binding, an activated project or an onboarding branch on the factory remote. */
  isNameTaken(name: string): Promise<boolean>;
  /** The project a channel is bound to. */
  channelProject(id: string): string | undefined;
  slack: SlackDirectory;
  /** The clone source of a GitHub `owner/name`; default `githubRemote`. */
  remoteFor?(repo: string): string;
  /** The clone source of the factory repo, tests only. */
  factoryRemote?: string;
  github?: ConfigPrGitHub;
  /** Makes the project work in the running factory without a restart. */
  activate(project: ProjectConfig, channel: string): Promise<void>;
  dispatch(job: TaskJob): SubmitOutcome;
}

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: true };
const ok = (text: string): ToolResult => ({ content: [{ type: 'text', text }] });
const fail = (text: string): ToolResult => ({ content: [{ type: 'text', text: `not onboarded: ${text}` }], isError: true });

/** The `owner/name` of a repository reference (`owner/name`, a GitHub URL or an ssh URL), or the error text. Pure. */
export function parseRepoRef(raw: string): string | { error: string } {
  const text = raw.trim();
  const m = /^(?:(?:https?:\/\/github\.com\/|git@github\.com:)([^/\s]+\/[^/\s]+?)|([^/\s:@]+\/[^/\s:@]+?))(?:\.git)?\/?$/.exec(text);
  const repo = m?.[1] ?? m?.[2];
  if (repo === undefined || /\.\./.test(repo)) return { error: `not a repository: ${raw} (expected owner/name, https://github.com/owner/name or git@github.com:owner/name.git)` };
  return repo;
}

/** The Slack channel id in a channel link, `<#C…|name>` or a bare id, or the error text. Pure. */
export function parseChannelRef(raw: string): string | { error: string } {
  const text = raw.trim();
  const m = /^(?:<#([CG][A-Z0-9]+)(?:\|[^>]*)?>|https?:\/\/[^\s/]+\/archives\/([CG][A-Z0-9]+)(?:[/?#]\S*)?|([CG][A-Z0-9]+))$/.exec(text);
  const id = m?.[1] ?? m?.[2] ?? m?.[3];
  return id ?? { error: `not a Slack channel: ${raw} (expected a channel link, <#C…|name> or a channel id)` };
}

const NAME = /^[a-z0-9][a-z0-9-]*$/;

/** The text of the test tweak: the `ANTHILL_FACTORY.md` marker file. */
export function tweakDescription(channelName: string, channelId: string, workspace: string): string {
  return [
    'Add a file `ANTHILL_FACTORY.md` at the repository root. Keep it to a few lines.',
    `It states that this repository is connected to the Anthill factory and that requests for it go through the Slack channel #${channelName} (${channelId}) in the ${workspace} workspace.`,
    "Describe nothing about how the factory works (it would go stale): the file is only a committed marker that shows from the repo that it is connected, and to which channel.",
  ].join('\n\n');
}

/** The lower-case repo name as a default project name. */
function defaultName(repo: string): string {
  return repo.split('/')[1]!.toLowerCase();
}

/**
 * The `onboard_project` tool (controller only): registers a project in the factory config (a pull
 * request on the factory repo, active at once in memory), checks it, and starts a test tweak that adds `ANTHILL_FACTORY.md`.
 */
export function onboardProjectTool(ctx: RunContext, session: ControllerSession, options: ControllerOptions, sourceTs: string): SdkTool {
  return tool(
    'onboard_project',
    [
      'Onboards a new project onto the factory: a git repository and a Slack channel of this workspace.',
      'Works only in the anthill-factory channel. Call it only when a person asks to onboard a project.',
      'If the repo, the channel or the commands (install, build, lint, test) are missing, do not guess: finish with outcome ask and ask the person.',
      'It validates the input, opens a config pull request on the factory repo, activates the project, runs a sanity check and a dev-environment check, and starts a test task that adds ANTHILL_FACTORY.md to the repo.',
      'Finish with done and report the result as given, including the config pull request link to merge and any server changes needed.',
    ].join(' '),
    {
      repo: z.string().describe('The GitHub repository: owner/name, a github.com URL or git@github.com:owner/name.git.'),
      channel: z.string().describe('The Slack channel to link: a channel link, <#C…|name> or a channel id.'),
      name: z.string().optional().describe('Project name (a-z, 0-9, -); default the repository name.'),
      base: z.string().optional().describe("Base branch; default the repository's default branch."),
      stack: z.string().optional().describe('Free-text description of the stack.'),
      commands: z.object({ install: z.string().optional(), build: z.string().optional(), lint: z.string().optional(), test: z.string().optional() }).optional().describe('Project commands.'),
      testPaths: z.array(z.string()).optional().describe('Glob patterns of test files.'),
    },
    async (input) => {
      const args = input as { repo: string; channel: string; name?: string; base?: string; stack?: string; commands?: { install?: string; build?: string; lint?: string; test?: string }; testPaths?: string[] };
      const host = options.onboard;
      // 1. Channel gate.
      if (host === undefined || !isFactoryProject(ctx.project) || ctx.factory.slack.channels[ctx.thread.channel] !== FACTORY_PROJECT) {
        return fail('onboard_project works only in the anthill-factory channel');
      }
      // 2. Parse.
      const repo = parseRepoRef(args.repo);
      if (typeof repo !== 'string') return fail(repo.error);
      const channelId = parseChannelRef(args.channel);
      if (typeof channelId !== 'string') return fail(channelId.error);
      const name = (args.name ?? defaultName(repo)).trim();
      if (!NAME.test(name)) return fail(`bad project name ${name} (lower-case letters, digits and -, starting with a letter or digit)`);
      // 3. Name.
      if (await host.isNameTaken(name)) return fail(`project name ${name} is already in use`);
      // 4. Channel.
      const found = await host.slack.channel(channelId);
      if (found.kind === 'missing') return fail(`Slack channel ${channelId} does not exist or the bot cannot see it`);
      if (found.kind === 'error') {
        const scope = /missing_scope/.test(found.error) ? '; server change: add the channels:read (and groups:read) scope to the Slack app' : '';
        return fail(`cannot read Slack channel ${channelId}: ${found.error}${scope}`);
      }
      if (found.archived) return fail(`Slack channel ${channelId} (#${found.name}) is archived`);
      const linked = host.channelProject(channelId);
      if (linked !== undefined) return fail(`Slack channel ${channelId} (#${found.name}) is already linked to ${linked}`);
      const ws = await host.slack.workspace();
      if (found.teamId !== undefined && ws.id !== undefined && found.teamId !== ws.id) {
        return fail(`channel ${channelId} is not in the ${ws.name ?? ws.id} workspace`);
      }
      const workspace = ws.name ?? DEFAULT_WORKSPACE;
      // 5. Repo.
      const remote = (host.remoteFor ?? githubRemote)(repo);
      const head = await remoteHead(remote, args.base);
      if ('error' in head) return fail(`repo ${repo} ${head.error}`);
      const base = head.branch;
      // 6. Register.
      const commands = Object.fromEntries(Object.entries(args.commands ?? {}).filter(([, v]) => typeof v === 'string' && v.trim() !== '').map(([k, v]) => [k, (v as string).trim()]));
      const stack = args.stack?.trim();
      const raw = {
        name,
        repo,
        base,
        'slack-workspace': workspace,
        ...(stack !== undefined && stack !== '' ? { stack } : {}),
        commands,
        ...(args.testPaths !== undefined && args.testPaths.length > 0 ? { tests: args.testPaths } : {}),
        limits: { files: 20, lines: 600, rewinds: 2, 'step-timeout-minutes': 20 },
      };
      let project: ProjectConfig;
      try {
        project = parseConfig(projectConfigSchema, raw, `projects/${name}.yml`);
      } catch (err) {
        return fail(`invalid project config: ${err instanceof ConfigError || err instanceof Error ? err.message : String(err)}`);
      }
      const source = taskSource(ctx.thread, sourceTs);
      const pr = await openConfigPr({
        home: host.home,
        factoryRepo: ctx.project.repo,
        ...(host.factoryRemote !== undefined ? { factoryRemote: host.factoryRemote } : {}),
        base: ctx.project.base,
        name,
        channelId,
        channelName: found.name,
        projectYaml: stringifyYaml(raw),
        ...(host.github !== undefined ? { github: host.github } : {}),
        bodyLines: [
          `Onboards project \`${name}\` (${repo}, base ${base}).`,
          '',
          `- Slack channel: #${found.name} (${channelId}) in the ${workspace} workspace`,
          `- Requested in: ${slackThreadLink(source)}`,
          '',
          'The project is already active in the running factory; until this pull request is merged a restart drops it.',
        ],
      });
      if (pr.kind === 'failed') return fail(`config pull request failed: ${pr.error}`);
      try {
        await host.activate(project, channelId);
      } catch (err) {
        return fail(`config pull request ${pr.url} is open but the project could not be activated: ${err instanceof Error ? err.message : String(err)}`);
      }
      session.updates.push(`onboarded ${name} — config PR ${pr.url}`);
      // 7. Sanity check.
      const sanity = await sanityCheck({ home: host.home, name, repo, remote, base });
      // 8. Dev-environment check.
      const dev = await devEnvCheck({
        home: host.home,
        name,
        base,
        commands: { ...(project.commands.install !== undefined ? { install: project.commands.install } : {}), ...(project.commands.build !== undefined ? { build: project.commands.build } : {}) },
        timeoutMs: Math.round(ctx.project.limits.stepTimeoutMinutes * 60_000),
        botIsMember: found.isMember,
        channelName: found.name,
      });
      const serverChanges = [...sanity.serverChanges, ...dev.serverChanges];
      // 9. Test tweak.
      let tweak: string;
      if (sanity.passed && dev.passed) {
        const task = await ctx.tasks.create({
          title: 'Add ANTHILL_FACTORY.md',
          type: 'tweak',
          flow: 'one-shot',
          project: name,
          source: `${source}#onboard`,
          description: tweakDescription(found.name, channelId, workspace),
        });
        await ctx.tasks.appendLog(task.id, `filed by onboarding of ${name}`);
        const outcome = host.dispatch({ taskId: task.id, thread: ctx.thread });
        if (outcome === 'full') {
          await ctx.tasks.update(task.id, { status: 'blocked' });
          await ctx.tasks.appendLog(task.id, 'not started: the factory is full');
          tweak = `${task.id} created but not started: the factory is full (mention me again to retry)`;
        } else {
          tweak = `${task.id} started: adds ANTHILL_FACTORY.md (a pull request on ${repo}; the run posts in this thread)`;
        }
      } else {
        tweak = 'not started: a check failed';
      }
      return ok(
        [
          `onboarded ${name}: repo ${repo}, base ${base}, channel #${found.name} (${channelId}), workspace ${workspace}`,
          `config pull request: ${pr.url} — merge it to make the project permanent; until then a restart drops it`,
          `sanity check: ${sanity.passed ? 'passed' : 'FAILED'} — ${sanity.lines.join('; ')}`,
          `dev-environment check: ${dev.passed ? 'passed' : 'FAILED'} — ${dev.lines.join('; ')}`,
          `server changes needed: ${serverChanges.length === 0 ? 'none' : serverChanges.join('; ')}`,
          `test tweak: ${tweak}`,
        ].join('\n'),
      );
    },
  ) as unknown as SdkTool;
}
