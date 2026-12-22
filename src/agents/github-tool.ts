import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import { tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import type { ExecResult } from '../exec.js';
import { githubEnv, repoOwner } from '../git/github-app.js';
import type { SdkTool } from '../types.js';

/** Injected GitHub access; defaults are githubEnv and `gh` via execFile. Tests pass fakes. */
export interface GitHubToolDeps {
  env?: (owner: string) => Promise<Record<string, string>>;
  run?: (args: string[], options: { env: Record<string, string>; timeoutMs: number }) => Promise<ExecResult>;
}

export const GITHUB_TOOL_NAME = 'github';

interface OptionRule {
  /** Short alias without the dash. */
  short?: string;
  /** Takes a value. */
  value: boolean;
  /** Largest numeric value. */
  max?: number;
  /** The only values allowed (lower case). */
  only?: string[];
}

type Positional = 'none' | 'pr' | 'issue' | 'run' | 'api' | 'repo';

export interface GhCommandRule {
  options: Record<string, OptionRule>;
  positional: Positional;
}

const JSON_OPTS: Record<string, OptionRule> = { json: { value: true }, jq: { short: 'q', value: true } };
const LIMIT: OptionRule = { short: 'L', value: true, max: 100 };
const rule = (positional: Positional, options: Record<string, OptionRule>): GhCommandRule => ({ positional, options });

/** The allowed gh commands: "<group> <verb>" → allowed options. */
export const GH_ALLOWED: Readonly<Record<string, GhCommandRule>> = {
  'pr view': rule('pr', { ...JSON_OPTS, comments: { value: false } }),
  'pr checks': rule('pr', { ...JSON_OPTS, required: { value: false } }),
  'pr list': rule('none', {
    ...JSON_OPTS, state: { short: 's', value: true }, limit: LIMIT, label: { short: 'l', value: true }, author: { short: 'A', value: true },
    assignee: { short: 'a', value: true }, base: { short: 'B', value: true }, head: { short: 'H', value: true }, search: { short: 'S', value: true },
    draft: { short: 'd', value: false },
  }),
  'pr diff': rule('pr', { 'name-only': { value: false }, patch: { value: false } }),
  'issue view': rule('issue', { ...JSON_OPTS, comments: { value: false } }),
  'issue list': rule('none', {
    ...JSON_OPTS, state: { short: 's', value: true }, limit: LIMIT, label: { short: 'l', value: true }, author: { short: 'A', value: true },
    assignee: { short: 'a', value: true }, milestone: { short: 'm', value: true }, search: { short: 'S', value: true },
  }),
  'repo view': rule('repo', { ...JSON_OPTS, branch: { short: 'b', value: true } }),
  'run list': rule('none', {
    ...JSON_OPTS, branch: { short: 'b', value: true }, status: { short: 's', value: true }, workflow: { short: 'w', value: true },
    event: { short: 'e', value: true }, commit: { short: 'c', value: true }, limit: LIMIT,
  }),
  'run view': rule('run', { ...JSON_OPTS, 'log-failed': { value: false } }),
  'release list': rule('none', { ...JSON_OPTS, limit: LIMIT }),
  api: rule('api', { method: { short: 'X', value: true, only: ['get'] }, jq: { short: 'q', value: true }, paginate: { value: false } }),
  'pr merge': rule('pr', {
    squash: { short: 's', value: false }, merge: { short: 'm', value: false }, rebase: { short: 'r', value: false },
    'match-head-commit': { value: true }, subject: { short: 't', value: true }, body: { short: 'b', value: true },
  }),
};

const SHELL_OPERATOR = /[|;&<>`]/;

/** Split a command line into arguments (quotes honoured, no shell) and drop leading "gh" words. */
export function normalizeGhCommand(command: string): { args: string[] } | { error: string } {
  const args: string[] = [];
  let current = '';
  let has = false;
  let quote: string | undefined;
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (quote !== undefined) {
      if (c === quote) quote = undefined;
      else current += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      has = true;
    } else if (/\s/.test(c)) {
      if (has) args.push(current);
      current = '';
      has = false;
    } else {
      if (SHELL_OPERATOR.test(c) || (c === '$' && command[i + 1] === '(')) {
        return { error: 'shell syntax is not supported: pass one gh command' };
      }
      current += c;
      has = true;
    }
  }
  if (quote !== undefined) return { error: 'unterminated quote in the command' };
  if (has) args.push(current);
  while (args.length > 0 && args[0]!.toLowerCase() === 'gh') args.shift();
  if (args.length === 0) return { error: 'no gh command given' };
  return { args };
}

function numberOf(raw: string, repo: string, kinds: string): number | undefined {
  const plain = /^#?(\d+)$/.exec(raw);
  if (plain !== null) return Number(plain[1]);
  const url = new RegExp(`^https://github\\.com/([^/]+/[^/]+)/(${kinds})/(\\d+)/?$`, 'i').exec(raw);
  if (url !== null && url[1]!.toLowerCase() === repo.toLowerCase()) return Number(url[3]);
  return undefined;
}

type Checked = { argv: string[]; command: string; merge?: number } | { error: string };

/** Check args against GH_ALLOWED and pin them to `repo`; returns the argv to run or why it is refused. Pure. */
export function checkGhArgs(args: string[], repo: string): Checked {
  const allowedList = Object.keys(GH_ALLOWED).join(', ');
  const key = args[0] === 'api' ? 'api' : `${args[0] ?? ''} ${args[1] ?? ''}`.trim();
  const found = GH_ALLOWED[key];
  if (found === undefined || !Object.hasOwn(GH_ALLOWED, key)) return { error: `gh ${key === '' ? args.join(' ') : key} is not allowed; allowed: ${allowedList}` };
  const rest = args.slice(key === 'api' ? 1 : 2);
  const byName = new Map<string, [string, OptionRule]>();
  for (const [name, r] of Object.entries(found.options)) {
    byName.set(`--${name}`, [name, r]);
    if (r.short !== undefined) byName.set(`-${r.short}`, [name, r]);
  }
  const positionals: string[] = [];
  const options: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    let token = rest[i]!;
    if (!token.startsWith('-') || token === '-') {
      positionals.push(token);
      continue;
    }
    let inline: string | undefined;
    const eq = token.startsWith('--') ? token.indexOf('=') : -1;
    if (eq > 0) {
      inline = token.slice(eq + 1);
      token = token.slice(0, eq);
    }
    if (token === '-R' || token === '--repo') {
      if (key === 'api') return { error: `option ${token} is not allowed for gh ${key}` };
      const value = inline ?? rest[++i];
      if (value === undefined) return { error: `option ${token} needs a value` };
      if (value.toLowerCase() !== repo.toLowerCase()) return { error: `only ${repo} is allowed` };
      continue;
    }
    const entry = byName.get(token);
    if (entry === undefined) return { error: `option ${token} is not allowed for gh ${key}` };
    const [name, r] = entry;
    if (!r.value) {
      if (inline !== undefined) return { error: `option ${token} takes no value` };
      options.push(`--${name}`);
      continue;
    }
    const value = inline ?? rest[++i];
    if (value === undefined) return { error: `option ${token} needs a value` };
    if (r.max !== undefined) {
      if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > r.max) return { error: `option ${token} must be a number from 1 to ${r.max}` };
    }
    if (r.only !== undefined && !r.only.includes(value.toLowerCase())) return { error: `option ${token} only allows ${r.only.join(', ').toUpperCase()} for gh ${key}` };
    options.push(`--${name}`, value);
  }

  let positionalArgs: string[] = [];
  let merge: number | undefined;
  const one = (): string | undefined => (positionals.length === 1 ? positionals[0] : undefined);
  switch (found.positional) {
    case 'none':
      if (positionals.length > 0) return { error: `gh ${key} takes no arguments (got ${positionals[0]})` };
      break;
    case 'pr':
    case 'issue': {
      const raw = one();
      if (raw === undefined) {
        if (key === 'pr merge') return { error: 'gh pr merge needs one pull request number' };
        if (positionals.length > 1) return { error: `gh ${key} takes one argument` };
        break;
      }
      const kinds = found.positional === 'pr' ? 'pull' : 'issues';
      const n = numberOf(raw, repo, kinds);
      if (n !== undefined) positionalArgs = [String(n)];
      else if (key === 'pr merge') return { error: `gh pr merge needs a pull request number or a URL of ${repo}` };
      else if (found.positional === 'pr' && /^[\w][\w./-]*$/.test(raw) && !raw.includes('..')) positionalArgs = [raw];
      else return { error: `not a ${found.positional === 'pr' ? 'pull request' : 'issue'} of ${repo}: ${raw}` };
      if (key === 'pr merge') merge = n;
      break;
    }
    case 'run':
      if (one() === undefined || !/^\d+$/.test(one()!)) return { error: 'gh run view needs a numeric run id' };
      positionalArgs = [one()!];
      break;
    case 'repo':
      if (positionals.length > 1 || (positionals.length === 1 && positionals[0]!.toLowerCase() !== repo.toLowerCase())) return { error: `only ${repo} is allowed` };
      break;
    case 'api': {
      const raw = one();
      if (raw === undefined) return { error: 'gh api needs one endpoint' };
      const endpoint = raw.replace(/^\//, '').replaceAll('{owner}', repoOwner(repo)).replaceAll('{repo}', repo.slice(repo.indexOf('/') + 1));
      const lower = endpoint.toLowerCase();
      const base = `repos/${repo.toLowerCase()}`;
      const inside = lower === base || lower.startsWith(`${base}/`) || lower.startsWith(`${base}?`);
      if (!inside || endpoint.includes('..') || /%2e/i.test(endpoint)) return { error: `gh api is limited to repos/${repo}` };
      positionalArgs = [endpoint];
      break;
    }
  }

  let command = key;
  if (key === 'pr merge') {
    const methodFlags = ['--squash', '--merge', '--rebase'].filter((f) => options.includes(f));
    if (methodFlags.length > 1) return { error: 'gh pr merge takes at most one of --squash, --merge, --rebase' };
    if (methodFlags.length === 0) options.unshift('--squash');
    command = 'pr merge';
  }
  const [group, verb] = key.split(' ') as [string, string | undefined];
  let argv: string[];
  if (key === 'api') argv = ['api', ...positionalArgs, ...options];
  else if (key === 'repo view') argv = ['repo', 'view', repo, ...options];
  else argv = [group, verb!, ...positionalArgs, ...options, '--repo', repo];
  return { argv, command, ...(merge !== undefined ? { merge } : {}) };
}

/** `text` with each secret (and any gh token pattern) replaced by `[token]`. Pure. */
export function redactSecrets(text: string, secrets: string[]): string {
  let out = text;
  for (const s of secrets) if (s !== '') out = out.split(s).join('[token]');
  return out.replace(/(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g, '[token]');
}

const TIMEOUT_MS = 60_000;
const MAX_OUTPUT = 50_000;
const DROPPED_ENV = ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_HOST', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN'];

function defaultRun(args: string[], options: { env: Record<string, string>; timeoutMs: number }): Promise<ExecResult> {
  const base: Record<string, string | undefined> = { ...process.env };
  for (const name of DROPPED_ENV) delete base[name];
  return new Promise((resolve) => {
    execFile('gh', args, { cwd: tmpdir(), env: { ...base, ...options.env }, timeout: options.timeoutMs, maxBuffer: MAX_OUTPUT * 20 }, (err, stdout, stderr) => {
      const output = `${stdout}${stderr}`;
      if (err === null) return resolve({ exitCode: 0, output, timedOut: false });
      const e = err as NodeJS.ErrnoException & { killed?: boolean; code?: unknown };
      const exitCode = typeof e.code === 'number' ? e.code : -1;
      resolve({ exitCode, output: output === '' ? e.message : output, timedOut: e.killed === true });
    });
  });
}

const text = (t: string, isError = false): { content: { type: 'text'; text: string }[]; isError?: true } =>
  ({ content: [{ type: 'text', text: t }], ...(isError ? { isError: true as const } : {}) });

/** The controller's `github` tool for `repo` (owner/name). `record` gets a line per merge. Effects: gh commands against github.com. */
export function createGitHubTool(repo: string, record: (update: string) => void, deps: GitHubToolDeps = {}): SdkTool {
  const getEnv = deps.env ?? githubEnv;
  const run = deps.run ?? defaultRun;
  return tool(
    GITHUB_TOOL_NAME,
    `Runs one GitHub CLI command against this project's repository (${repo}), with or without the leading "gh". Allowed: ${Object.keys(GH_ALLOWED).join(', ')} (api is GET only). Everything else is refused. Examples: "pr view 12 --json state,mergeable,statusCheckRollup", "gh pr merge 12 --squash".`,
    { command: z.string().describe('One gh command, for example "pr checks 12".') },
    async ({ command }) => {
      const normal = normalizeGhCommand(command);
      if ('error' in normal) return text(normal.error, true);
      const checked = checkGhArgs(normal.args, repo);
      if ('error' in checked) return text(checked.error, true);
      const owner = repoOwner(repo);
      let env: Record<string, string>;
      try {
        env = await getEnv(owner);
      } catch (err) {
        return text(`could not get a GitHub token: ${redactSecrets((err as Error).message, [])}`, true);
      }
      if (Object.keys(env).length === 0) {
        return text('the github tool needs the registered GitHub App (GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY_PATH); none is registered', true);
      }
      const token = env.GH_TOKEN;
      if (token === undefined || token === '') return text(`the GitHub App is not installed on ${owner}`, true);
      const result = await run(checked.argv, {
        env: { GH_TOKEN: token, GH_REPO: repo, GH_PROMPT_DISABLED: '1', NO_COLOR: '1', GH_PAGER: 'cat' },
        timeoutMs: TIMEOUT_MS,
      });
      const clean = redactSecrets(result.output, [token]);
      if (result.exitCode !== 0) {
        const tail = clean.slice(-2000);
        if (checked.merge !== undefined) return text(`GitHub refused to merge #${checked.merge}: ${tail}`, true);
        return text(`gh ${checked.command} failed (exit ${result.exitCode}${result.timedOut ? ', timed out' : ''}): ${tail}`, true);
      }
      const body = clean.length > MAX_OUTPUT ? `${clean.slice(0, MAX_OUTPUT)}\n(output cut at ${MAX_OUTPUT} characters)` : clean;
      if (checked.merge !== undefined) {
        record(`PR #${checked.merge}: merged`);
        const method = ['--merge', '--rebase'].find((f) => checked.argv.includes(f))?.slice(2) ?? 'squash';
        return text(`#${checked.merge} merged (${method})\n${body}`);
      }
      return text(body);
    },
  ) as unknown as SdkTool;
}
