/** On-disk state of scheduled job runs (FAC-71, spec §17): `<home>/jobs/runs/<runId>/`. */
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';

export const jobRunStateSchema = z.object({
  runId: z.string(),
  project: z.string(),
  job: z.string(),
  status: z.enum(['running', 'halted', 'failed', 'done']),
  thread: z.object({ channel: z.string(), threadTs: z.string() }),
  branch: z.string(),
  worktree: z.string(),
  baseSha: z.string(),
  sessionId: z.string(),
  tokenBudget: z.number(),
  tokensUsed: z.number(),
  prs: z.array(z.object({ url: z.string(), number: z.number().nullable() })),
  tasks: z.array(z.string()),
  report: z.string().optional(),
  failure: z.string().optional(),
  startedAt: z.string(),
  endedAt: z.string().optional(),
});
export type JobRunState = z.infer<typeof jobRunStateSchema>;

export const resumeOrderSchema = z.object({ tokenBudget: z.number().int().positive(), requestedBy: z.string(), at: z.string() });
export type ResumeOrder = z.infer<typeof resumeOrderSchema>;

export const jobRunsDir = (home: string): string => join(home, 'jobs', 'runs');
export const jobRunDir = (home: string, runId: string): string => join(jobRunsDir(home), runId);

/** `<project>.<job>.<YYYYMMDDTHHmm>` in UTC. */
export function runIdOf(project: string, job: string, now: Date): string {
  const stamp = now.toISOString().slice(0, 16).replace(/[-:]/g, '');
  return `${project}.${job}.${stamp}`;
}

export async function writeRunState(home: string, state: JobRunState): Promise<void> {
  const dir = jobRunDir(home, state.runId);
  await mkdir(dir, { recursive: true });
  const tmp = join(dir, 'run.json.tmp');
  await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  await rename(tmp, join(dir, 'run.json'));
}

export async function readRunState(home: string, runId: string): Promise<JobRunState | undefined> {
  try {
    return jobRunStateSchema.parse(JSON.parse(await readFile(join(jobRunDir(home, runId), 'run.json'), 'utf8')));
  } catch {
    return undefined;
  }
}

export async function listRunStates(home: string): Promise<JobRunState[]> {
  let names: string[];
  try {
    names = await readdir(jobRunsDir(home));
  } catch {
    return [];
  }
  const states: JobRunState[] = [];
  for (const name of names.sort()) {
    const state = await readRunState(home, name);
    if (state !== undefined) states.push(state);
  }
  return states;
}

export async function writeResumeOrder(home: string, runId: string, order: ResumeOrder): Promise<void> {
  await writeFile(join(jobRunDir(home, runId), 'resume.json'), `${JSON.stringify(order, null, 2)}\n`, 'utf8');
}

/** The halted runs that have a resume order, with the order; each order file is deleted as it is read. */
export async function takeResumeOrders(home: string): Promise<{ state: JobRunState; order: ResumeOrder }[]> {
  const taken: { state: JobRunState; order: ResumeOrder }[] = [];
  for (const state of await listRunStates(home)) {
    const file = join(jobRunDir(home, state.runId), 'resume.json');
    let order: ResumeOrder;
    try {
      order = resumeOrderSchema.parse(JSON.parse(await readFile(file, 'utf8')));
    } catch {
      continue;
    }
    await rm(file, { force: true });
    if (state.status === 'halted') taken.push({ state, order });
  }
  return taken;
}
