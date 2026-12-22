import { existsSync } from 'node:fs';
import { cp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Channel, ThreadRef } from '../channel/channel.js';
import type { FactoryArtifact } from '../runs/factory-commit.js';
import type { TaskStore } from '../tasks/store.js';

/** The first Slack thread link in `text`: `https://<x>.slack.com/archives/<C>/p<digits>`, with `thread_ts` from the query when given. */
export function threadFromLink(text: string): ThreadRef | undefined {
  const match = /https:\/\/(?:[\w.-]+\.)?slack\.com\/archives\/([A-Z0-9]+)\/p(\d{7,})([^\s>)|]*)/.exec(text);
  if (match === null) return undefined;
  const query = /[?&]thread_ts=(\d+\.\d+)/.exec(match[3] ?? '');
  const digits = match[2]!;
  const threadTs = query !== null ? query[1]! : `${digits.slice(0, 10)}.${digits.slice(10)}`;
  return { channel: match[1]!, threadTs };
}

export interface DebugPackage {
  dir: string;
  target: ThreadRef;
  /** Paths relative to `dir`. */
  files: string[];
  /** `run` is `<ID>/<n>` or `threads/<ts>`. */
  commits: { run: string; commit: string | null }[];
  current: string | null;
}

export interface DebugPackageInput {
  home: string;
  tasks: TaskStore;
  channel: Channel;
  target: ThreadRef;
  /** The message that asked for the diagnosis, verbatim. */
  request: { text: string };
  /** The debugging run's own directory, relative to `home` (`runs/threads/<ts>`): never copied. */
  skipRun?: string;
  out: string;
  current: string | null;
}

async function walk(dir: string, base = dir): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...(await walk(path, base)));
    else found.push(path.slice(base.length + 1).split('\\').join('/'));
  }
  return found;
}

async function runDirs(parent: string): Promise<string[]> {
  if (!existsSync(parent)) return [];
  const names = await readdir(parent);
  const dirs: string[] = [];
  for (const name of names) if ((await stat(join(parent, name))).isDirectory()) dirs.push(name);
  return dirs;
}

async function commitOf(runPath: string): Promise<string | null> {
  try {
    return (JSON.parse(await readFile(join(runPath, 'factory.json'), 'utf8')) as FactoryArtifact).commit ?? null;
  } catch {
    return null;
  }
}

/** A relative path with forward slashes and no trailing slash, for comparing run paths. */
function norm(path: string): string {
  return path.split('\\').join('/').replace(/\/+$/, '');
}

/**
 * Collects the data of the target thread into `out`: the request, the thread, copies of the data
 * files of its tasks and of its thread runs (every `runs/threads/<ts>` whose ts is the thread's or
 * one of its messages'), the factory commit of each run, and an index. The run `skipRun` is left out.
 */
export async function buildDebugPackage(input: DebugPackageInput): Promise<DebugPackage> {
  const { home, target, out } = input;
  await rm(out, { recursive: true, force: true });
  await mkdir(join(out, 'data'), { recursive: true });

  await writeFile(join(out, 'request.md'), `${input.request.text}\n`, 'utf8');

  const messages = (await input.channel.readThread(target, { includeOwn: true })).map(
    ({ ts, user, text, factory }) => ({ ts, user, text, ...(factory === true ? { factory: true } : {}) }),
  );
  await writeFile(join(out, 'thread.json'), `${JSON.stringify({ channel: target.channel, threadTs: target.threadTs, messages }, null, 2)}\n`, 'utf8');
  const lines = messages.map((m) => `- ${m.ts} ${m.user}${m.factory === true ? ' [factory post]' : ''}: ${m.text.replace(/\n/g, '\n  ')}`);
  await writeFile(join(out, 'thread.md'), `# Slack thread ${target.channel}/${target.threadTs}\n\n${lines.join('\n')}\n`, 'utf8');

  const copy = async (relative: string): Promise<void> => {
    const from = join(home, relative);
    if (existsSync(from)) await cp(from, join(out, 'data', relative), { recursive: true });
  };
  const commits: DebugPackage['commits'] = [];
  for (const task of await input.tasks.listByThread(target)) {
    await copy(`tasks/${task.id}.md`);
    await copy(`runs/${task.id}`);
    await copy(`work/${task.id}`);
    for (const n of await runDirs(join(home, 'runs', task.id))) commits.push({ run: `${task.id}/${n}`, commit: await commitOf(join(home, 'runs', task.id, n)) });
  }
  const skip = input.skipRun === undefined ? undefined : norm(input.skipRun);
  const tsList = [...new Set([target.threadTs, ...messages.map((m) => m.ts)])];
  for (const ts of tsList) {
    const threadRun = `runs/threads/${ts}`;
    if (threadRun === skip || !existsSync(join(home, threadRun))) continue;
    await copy(threadRun);
    commits.push({ run: `threads/${ts}`, commit: await commitOf(join(home, threadRun)) });
  }

  await writeFile(join(out, 'commits.json'), `${JSON.stringify({ current: input.current, runs: commits }, null, 2)}\n`, 'utf8');

  const dataFiles = (await walk(join(out, 'data'))).map((f) => `data/${f}`).sort();
  const files = ['README.md', 'request.md', 'thread.json', 'thread.md', 'commits.json', ...dataFiles];
  const runLines = commits.map((c) => `- ${c.run}: ${c.commit === null ? 'factory commit unknown — not recorded for this run' : `factory commit ${c.commit}`}`);
  const readme = [
    '# Debug package',
    '',
    '## Request',
    input.request.text,
    '',
    '## Target thread',
    `${target.channel}/${target.threadTs} — ${messages.length} message(s) in thread.md and thread.json`,
    '',
    '## Factory commit per run',
    'The commit is HEAD of the factory checkout when the run started; it does not guarantee a clean tree.',
    ...(runLines.length > 0 ? runLines : ['- (no runs found for this thread)']),
    '',
    `The factory's current commit: ${input.current ?? 'unknown'}`,
    '',
    '## Files',
    ...files.map((f) => `- ${f}`),
    '',
  ].join('\n');
  await writeFile(join(out, 'README.md'), readme, 'utf8');

  return { dir: out, target, files, commits, current: input.current };
}
