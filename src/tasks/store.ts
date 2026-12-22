import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { z } from 'zod';
import { CRITERION_METHODS, FLOW_NAMES, SKETCH_PLANS, TASK_STATUSES, TASK_TYPES } from '../types.js';
import type { Criterion, CriterionMethod, FlowName, Task, TaskStatus, TaskType } from '../types.js';

export interface NewTask {
  title: string;
  type: TaskType;
  project: string;
  source: string;
  /** The GitHub issue the task comes from, `<owner>/<repo>#<number>` (FAC-35). */
  issue?: string;
  description: string;
  /** Ids of the tasks this one comes after (FAC-30). */
  after?: string[];
  /** Default `new`. */
  status?: TaskStatus;
  /** The flow the task runs, when decided at filing (config-change). */
  flow?: FlowName;
}

/** The fields `update` can change; a key set to undefined is left as it is. */
export type TaskUpdate = Partial<
  Pick<Task, 'title' | 'type' | 'status' | 'auto' | 'flow' | 'sketch' | 'signoff' | 'ideation' | 'unsupervised' | 'project' | 'source' | 'description' | 'after'>
>;

export interface TaskStore {
  /** Absolute path of the `tasks/` directory. */
  dir: string;
  /** Writes a new task file, allocating the id `<prefix>-<n>` from `tasks/sequence`. */
  create(input: NewTask): Promise<Task>;
  /** Throws when the task file does not exist or is malformed. */
  read(id: string): Promise<Task>;
  /** All tasks, ordered by id number. */
  list(): Promise<Task[]>;
  findBySource(source: string): Promise<Task | undefined>;
  /** The tasks whose `source` is a message of the thread (`slack:<channel>/<threadTs>/…`), ordered by id number. */
  listByThread(thread: { channel: string; threadTs: string }): Promise<Task[]>;
  update(id: string, fields: TaskUpdate): Promise<Task>;
  /** Replaces the Acceptance section; criteria are numbered 1, 2, … in the given order. */
  setAcceptance(id: string, criteria: { method: CriterionMethod; text: string }[]): Promise<Task>;
  /** Replaces the Evidence section. */
  setEvidence(id: string, evidence: string): Promise<Task>;
  /** Appends `- <UTC ISO timestamp> <text>` to the Log section. */
  appendLog(id: string, text: string): Promise<Task>;
  /** Appends `- <UTC date YYYY-MM-DD> <text>` to the Plan section (ROUTE_SPEC §2). */
  appendPlan(id: string, text: string): Promise<Task>;
}

// ---- file format (spec §5) ----

/** The body sections in order. `Plan` is optional: a file without it parses, and it is rendered only when it has entries. */
const SECTIONS = ['Description', 'Plan', 'Acceptance', 'Evidence', 'Log'] as const;
type SectionName = (typeof SECTIONS)[number];
const OPTIONAL_SECTIONS: readonly SectionName[] = ['Plan'];

const frontmatterSchema = z.object({
  id: z.string().min(1),
  title: z.string(),
  type: z.enum(TASK_TYPES),
  status: z.enum(TASK_STATUSES),
  auto: z.enum(['yes', 'no']).optional(),
  flow: z.enum(FLOW_NAMES).optional(),
  sketch: z.enum(SKETCH_PLANS).optional(),
  signoff: z.enum(['yes', 'no']).optional(),
  ideation: z.enum(['yes', 'no']).optional(),
  unsupervised: z.enum(['yes', 'no']).optional(),
  after: z.array(z.string()).optional(),
  project: z.string(),
  source: z.string(),
  issue: z.string().optional(),
});

const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();

/** Parses `<n>. [<method>] <text>`; undefined when the line has another form. */
export function parseCriterion(line: string): Criterion | undefined {
  const match = /^(\d+)\.\s+\[([a-z]+)\]\s+(.*)$/.exec(line.trim());
  if (!match) return undefined;
  const method = match[2] as CriterionMethod;
  if (!CRITERION_METHODS.includes(method)) return undefined;
  return { n: Number(match[1]), method, text: match[3]!.trim() };
}

/** Renders `<n>. [<method>] <text>` on one line. */
export function renderCriterion(criterion: Criterion): string {
  return `${criterion.n}. [${criterion.method}] ${oneLine(criterion.text)}`;
}

/**
 * Renders the task file: frontmatter, then the `## ` sections in order — Description, Plan (only
 * when it has entries), Acceptance, Evidence, Log.
 */
export function renderTask(task: Task): string {
  const frontmatter = stringifyYaml(
    {
      id: task.id,
      title: oneLine(task.title),
      type: task.type,
      status: task.status,
      ...(task.auto === undefined ? {} : { auto: task.auto ? 'yes' : 'no' }),
      ...(task.flow === undefined ? {} : { flow: task.flow }),
      ...(task.sketch === undefined ? {} : { sketch: task.sketch }),
      ...(task.signoff === undefined ? {} : { signoff: task.signoff ? 'yes' : 'no' }),
      ...(task.ideation === undefined ? {} : { ideation: task.ideation ? 'yes' : 'no' }),
      ...(task.unsupervised === undefined ? {} : { unsupervised: task.unsupervised ? 'yes' : 'no' }),
      ...(task.after === undefined || task.after.length === 0 ? {} : { after: task.after }),
      project: task.project,
      source: task.source,
      ...(task.issue === undefined ? {} : { issue: task.issue }),
    },
    { lineWidth: 0 },
  );
  const bodies: Record<SectionName, string> = {
    Description: task.description.trim(),
    Plan: (task.plan ?? []).map((entry) => `- ${oneLine(entry)}`).join('\n'),
    Acceptance: task.acceptance.map(renderCriterion).join('\n'),
    Evidence: task.evidence.trim(),
    Log: task.log.map((entry) => `- ${oneLine(entry)}`).join('\n'),
  };
  const sections = SECTIONS.filter((name) => !OPTIONAL_SECTIONS.includes(name) || bodies[name] !== '').map(
    (name) => `## ${name}\n${bodies[name] ? `${bodies[name]}\n` : ''}`,
  );
  return `---\n${frontmatter}---\n\n${sections.join('\n')}`;
}

/** Parses a task file; throws an error naming what is malformed. */
export function parseTask(text: string): Task {
  const lines = text.replace(/^﻿/, '').replace(/\r\n/g, '\n').split('\n');
  if (lines[0] !== '---') throw new Error('task file: missing frontmatter');
  const end = lines.indexOf('---', 1);
  if (end < 0) throw new Error('task file: unterminated frontmatter');

  const parsed = frontmatterSchema.safeParse(parseYaml(lines.slice(1, end).join('\n')));
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    throw new Error(`task file: frontmatter ${issue.path.join('.')}: ${issue.message}`);
  }
  const { auto, flow, sketch, signoff, ideation, unsupervised, ...fields } = parsed.data;

  // The headings, in order; each section runs to the next heading found. An optional section may be absent.
  const found: { name: SectionName; at: number }[] = [];
  let from = end + 1;
  for (const name of SECTIONS) {
    const at = lines.indexOf(`## ${name}`, from);
    if (at < 0) {
      if (OPTIONAL_SECTIONS.includes(name)) continue;
      throw new Error(`task file ${fields.id}: missing section "## ${name}"`);
    }
    found.push({ name, at });
    from = at + 1;
  }
  const body = (name: SectionName): string => {
    const i = found.findIndex((section) => section.name === name);
    if (i < 0) return '';
    return lines.slice(found[i]!.at + 1, found[i + 1]?.at ?? lines.length).join('\n').trim();
  };
  const nonEmptyLines = (name: SectionName): string[] =>
    body(name).split('\n').map((line) => line.trim()).filter(Boolean);

  const plan = nonEmptyLines('Plan').map((line) => line.replace(/^-\s+/, ''));
  const acceptance = nonEmptyLines('Acceptance').map((line) => {
    const criterion = parseCriterion(line);
    if (!criterion) throw new Error(`task file ${fields.id}: malformed acceptance line "${line}"`);
    return criterion;
  });

  return {
    ...fields,
    ...(auto === undefined ? {} : { auto: auto === 'yes' }),
    ...(flow === undefined ? {} : { flow }),
    ...(sketch === undefined ? {} : { sketch }),
    ...(signoff === undefined ? {} : { signoff: signoff === 'yes' }),
    ...(ideation === undefined ? {} : { ideation: ideation === 'yes' }),
    ...(unsupervised === undefined ? {} : { unsupervised: unsupervised === 'yes' }),
    description: body('Description'),
    ...(plan.length === 0 ? {} : { plan }),
    acceptance,
    evidence: body('Evidence'),
    log: nonEmptyLines('Log').map((line) => line.replace(/^-\s+/, '')),
  };
}

// ---- store ----

async function writeAtomic(file: string, text: string): Promise<void> {
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, text, 'utf8');
  await rename(tmp, file);
}

const idNumber = (id: string): number => Number(/(\d+)$/.exec(id)?.[1] ?? 0);

/**
 * The task store over `<home>/tasks/`. `prefix` is the id prefix (`FAC` →
 * `FAC-1`, `FAC-2`, …); `now` supplies the log timestamps.
 */
export function createTaskStore(home: string, prefix: string, now: () => Date = () => new Date()): TaskStore {
  const dir = join(home, 'tasks');
  const fileOf = (id: string): string => join(dir, `${id}.md`);
  const sequenceFile = join(dir, 'sequence');

  const save = async (task: Task): Promise<Task> => {
    await mkdir(dir, { recursive: true });
    await writeAtomic(fileOf(task.id), renderTask(task));
    return task;
  };

  const read = async (id: string): Promise<Task> => {
    let text: string;
    try {
      text = await readFile(fileOf(id), 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`task not found: ${id}`);
      throw err;
    }
    return parseTask(text);
  };

  const allocate = async (): Promise<number> => {
    await mkdir(dir, { recursive: true });
    let highest = 0;
    try {
      highest = Number.parseInt((await readFile(sequenceFile, 'utf8')).trim(), 10) || 0;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    await writeAtomic(sequenceFile, `${highest + 1}\n`);
    return highest + 1;
  };

  const list = async (): Promise<Task[]> => {
    let names: string[];
    try {
      names = await readdir(dir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
    const ids = names.filter((name) => name.endsWith('.md')).map((name) => name.slice(0, -3));
    const tasks = await Promise.all(ids.map(read));
    return tasks.sort((a, b) => idNumber(a.id) - idNumber(b.id));
  };

  return {
    dir,
    read,
    list,
    async create(input) {
      const n = await allocate();
      return save({
        id: `${prefix}-${n}`,
        title: oneLine(input.title),
        type: input.type,
        status: input.status ?? 'new',
        project: input.project,
        source: input.source,
        ...(input.issue === undefined ? {} : { issue: input.issue }),
        ...(input.flow === undefined ? {} : { flow: input.flow }),
        description: input.description.trim(),
        ...(input.after !== undefined && input.after.length > 0 ? { after: input.after } : {}),
        acceptance: [],
        evidence: '',
        log: [],
      });
    },
    async findBySource(source) {
      return (await list()).find((task) => task.source === source);
    },
    async listByThread(thread) {
      const prefix = `slack:${thread.channel}/${thread.threadTs}/`;
      return (await list()).filter((task) => task.source.startsWith(prefix) && !task.source.slice(prefix.length).includes('/'));
    },
    async update(id, fields) {
      const task = await read(id);
      const defined = Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
      const next: Task = { ...task, ...defined };
      next.title = oneLine(next.title);
      next.description = next.description.trim();
      return save(next);
    },
    async setAcceptance(id, criteria) {
      const task = await read(id);
      const acceptance = criteria.map((c, i) => ({ n: i + 1, method: c.method, text: oneLine(c.text) }));
      return save({ ...task, acceptance });
    },
    async setEvidence(id, evidence) {
      return save({ ...(await read(id)), evidence: evidence.trim() });
    },
    async appendLog(id, text) {
      const task = await read(id);
      const stamp = now().toISOString().replace(/\.\d{3}Z$/, 'Z');
      return save({ ...task, log: [...task.log, `${stamp} ${oneLine(text)}`] });
    },
    async appendPlan(id, text) {
      const task = await read(id);
      const date = now().toISOString().slice(0, 10);
      return save({ ...task, plan: [...(task.plan ?? []), `${date} ${oneLine(text)}`] });
    },
  };
}
