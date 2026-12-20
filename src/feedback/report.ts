import { cp, mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import type { Channel, ThreadMessage, ThreadRef } from '../channel/channel.js';
import type { TaskStore } from '../tasks/store.js';

export interface FeedbackInput {
  home: string;
  tasks: TaskStore;
  channel: Channel;
  project: string | undefined;
  thread: ThreadRef;
  messageTs: string;
  user: string;
  message: string;
  now?: () => Date;
}

export interface AttachmentEntry {
  id: string;
  name: string;
  mimetype?: string;
  path?: string;
  error?: string;
}

export interface FeedbackReport {
  dir: string;
  files: string[];
  attachments: AttachmentEntry[];
  errors: string[];
}

const describe = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const safe = (text: string): string => text.replace(/[^A-Za-z0-9._-]/g, '_');

/** The report folder name: `<channel>-<messageTs>`, unsafe characters replaced. */
export function feedbackDirName(thread: ThreadRef, messageTs: string): string {
  return safe(`${thread.channel}-${messageTs}`);
}

/** `NN-<sanitised basename>`: cannot be `.`/`..` and cannot contain a separator. */
export function attachmentName(index: number, name: string): string {
  const base = name.split(/[\\/]/).pop() ?? '';
  const clean = safe(base).replace(/^\.+/, '').slice(0, 100);
  return `${String(index).padStart(2, '0')}-${clean === '' ? 'file' : clean}`;
}

async function listFiles(root: string, dir = ''): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(join(root, dir), { withFileTypes: true })) {
    const rel = dir === '' ? entry.name : `${dir}/${entry.name}`;
    if (entry.isDirectory()) out.push(...(await listFiles(root, rel)));
    else out.push(rel);
  }
  return out.sort();
}

/** Stores one feedback report folder under `<home>/feedback/`. Starts no task, run or pull request. */
export async function storeFeedbackReport(input: FeedbackInput): Promise<FeedbackReport> {
  const { home, thread, messageTs } = input;
  const errors: string[] = [];
  const name = feedbackDirName(thread, messageTs);
  const base = join(home, 'feedback');
  const partial = join(base, `.partial-${name}-${process.pid}`);
  await rm(partial, { recursive: true, force: true });
  await mkdir(join(partial, 'attachments'), { recursive: true });
  await mkdir(join(partial, 'data'), { recursive: true });

  let messages: ThreadMessage[];
  try {
    messages = await input.channel.readThread(thread, { includeOwn: true, includeFiles: true });
  } catch (err) {
    errors.push(`could not read the thread: ${describe(err)}`);
    messages = [{ ts: messageTs, user: input.user, text: input.message }];
  }
  const names = new Map<string, string>();
  const nameOf = async (id: string): Promise<string> => {
    const known = names.get(id);
    if (known !== undefined) return known;
    let value = id;
    try {
      value = (await input.channel.userName?.(id)) ?? id;
    } catch {
      value = id;
    }
    names.set(id, value);
    return value;
  };
  const threadMessages: Record<string, unknown>[] = [];
  for (const m of messages) {
    const display = await nameOf(m.user);
    threadMessages.push({
      ts: m.ts,
      user: m.user,
      ...(display !== m.user ? { name: display } : {}),
      text: m.text,
      ...(m.factory === true ? { factory: true } : {}),
      ...(m.files !== undefined && m.files.length > 0
        ? { files: m.files.map(({ id, name: n, mimetype, size }) => ({ id, name: n, ...(mimetype === undefined ? {} : { mimetype }), ...(size === undefined ? {} : { size }) })) }
        : {}),
    });
  }
  await writeFile(join(partial, 'feedback.md'), `${input.message}\n`, 'utf8');
  await writeFile(join(partial, 'thread.json'), `${JSON.stringify({ channel: thread.channel, threadTs: thread.threadTs, messages: threadMessages }, null, 2)}\n`, 'utf8');
  const lines = threadMessages.map(
    (m) => `- ${String(m.ts)} ${String(m.name ?? m.user)}${m.factory === true ? ' factory post' : ''}: ${String(m.text).replace(/\n/g, '\n  ')}`,
  );
  await writeFile(join(partial, 'thread.md'), `# Slack thread ${thread.channel}/${thread.threadTs}\n\n${lines.join('\n')}\n`, 'utf8');

  const copied: string[] = [];
  const copy = async (relative: string): Promise<void> => {
    const from = join(home, relative);
    if (!existsSync(from)) return;
    try {
      await cp(from, join(partial, 'data', relative), { recursive: true });
      copied.push(`data/${relative}`);
    } catch (err) {
      errors.push(`could not copy ${relative}: ${describe(err)}`);
    }
  };
  const taskIds: string[] = [];
  for (const task of await input.tasks.listByThread(thread)) {
    taskIds.push(task.id);
    await copy(`tasks/${task.id}.md`);
    await copy(`runs/${task.id}`);
    await copy(`work/${task.id}`);
  }
  for (const ts of new Set([thread.threadTs, ...messages.map((m) => m.ts)])) await copy(`runs/threads/${ts}`);
  const key = safe(`${thread.channel}-${thread.threadTs}`);
  await copy(`sessions/${key}.json`);
  await copy(`runs/sessions/${key}`);
  await copy(`controller/${key}.json`);
  await copy(`controller/shutdown-${key}.json`);

  const attachments: AttachmentEntry[] = [];
  const attachDir = resolve(partial, 'attachments');
  const files = messages.find((m) => m.ts === messageTs)?.files ?? [];
  let index = 0;
  for (const file of files) {
    index += 1;
    const entry: AttachmentEntry = { id: file.id, name: file.name, ...(file.mimetype === undefined ? {} : { mimetype: file.mimetype }) };
    try {
      if (input.channel.downloadFile === undefined) throw new Error('not downloaded: channel cannot download files');
      const bytes = await input.channel.downloadFile(file);
      const rel = attachmentName(index, file.name);
      const target = resolve(attachDir, rel);
      if (!target.startsWith(attachDir + sep)) throw new Error('unsafe attachment name');
      await writeFile(target, bytes);
      entry.path = `attachments/${rel}`;
    } catch (err) {
      entry.error = describe(err);
      errors.push(`attachment ${file.name}: ${entry.error}`);
    }
    attachments.push(entry);
  }

  const report = {
    version: 1,
    createdAt: (input.now?.() ?? new Date()).toISOString(),
    project: input.project ?? null,
    thread: { channel: thread.channel, threadTs: thread.threadTs },
    messageTs,
    user: input.user,
    message: input.message,
    attachments,
    linked: { tasks: taskIds, paths: copied },
    errors,
  };
  await writeFile(join(partial, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');

  let final = join(base, name);
  for (let n = 2; existsSync(final); n += 1) final = join(base, `${name}-${n}`);
  await rename(partial, final);
  return { dir: final, files: await listFiles(final), attachments, errors };
}
