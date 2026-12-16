import { mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, isAbsolute, join, relative, resolve } from 'node:path';
import { tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { sketchRoundsOf } from '../config.js';
import { callAgent, criteriaBlock, dataBlock, projectVars, taskBlock } from '../agents/prompt.js';
import { RenderError, renderToPng } from '../render/render.js';
import type { Viewport } from '../render/render.js';
import type { RunContext, SdkTool, Step, StepResult, Task } from '../types.js';
import { readSketchesSlot, renderSketchesSlot, roundDir, slotFile, slotPath } from '../work/slots.js';
import type { SketchOption, SketchesSlot } from '../work/slots.js';
import type { WorkDir } from '../work/workdir.js';
import { cloneAtBase } from './judge.js';

export const sketchSchema = z.object({
  options: z.array(
    z.object({
      // Plain numbers: an integer type adds numeric bounds to the JSON Schema sent to the SDK.
      n: z.number(),
      file: z.string(),
      title: z.string(),
      summary: z.string(),
      viewport: z.object({ width: z.number(), height: z.number() }).optional(),
    }),
  ),
});
export type SketchOutput = z.infer<typeof sketchSchema>;

/** The formats a sketch option may have (ROUTE_SPEC §4): `html` and `svg` are rendered, `md` is posted as text. */
export const SKETCH_EXTENSIONS = ['.html', '.svg', '.md'] as const;

/** The `sketch` artifact: the round written and what it cost. */
export interface SketchArtifact {
  round: number;
  options: SketchOption[];
  /** Agent calls made: 1, or 2 when the first answer failed the harness checks. */
  attempts: number;
  costUsd: number;
}

export interface SketchOptions {
  /** Clone source used when the factory has no clone of the project yet. Default `git@github.com:<repo>.git`. */
  remote?: string;
}

/** True when `file` is `dir` or inside it. */
function inside(dir: string, file: string): boolean {
  const rel = relative(dir, file);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

async function isFile(file: string): Promise<boolean> {
  try {
    return (await stat(file)).isFile();
  } catch {
    return false;
  }
}

/** The number of options a plan field asks for: `[min, max]`. */
export function optionCount(plan: 'single' | 'options'): [number, number] {
  return plan === 'single' ? [1, 1] : [2, 4];
}

/** A checked option of the agent's answer: its source file resolved inside the round directory. */
export interface CheckedOption {
  n: number;
  file: string;
  title: string;
  summary: string;
  viewport?: Viewport;
}

/**
 * The harness checks of a `sketch` answer (ROUTE_SPEC §4): the option count matches the plan
 * field, the options are numbered 1, 2, … in order, and every file exists inside the round
 * directory with an extension of `SKETCH_EXTENSIONS`. Returns the problems (one line each), or
 * the options sorted by number with absolute file paths.
 */
export async function checkSketchOutput(
  output: SketchOutput,
  plan: 'single' | 'options',
  dir: string,
): Promise<{ ok: true; options: CheckedOption[] } | { ok: false; problems: string[] }> {
  const problems: string[] = [];
  const [min, max] = optionCount(plan);
  const count = output.options.length;
  if (count < min || count > max) {
    problems.push(
      plan === 'single'
        ? `the plan is \`single\`: return exactly 1 option, not ${count}`
        : `the plan is \`options\`: return 2 to 4 options, not ${count}`,
    );
  }
  const sorted = [...output.options].sort((a, b) => a.n - b.n);
  const numbers = sorted.map((o) => o.n);
  if (numbers.some((n, i) => n !== i + 1)) {
    problems.push(`number the options 1, 2, … without gaps or repeats (got ${numbers.join(', ') || 'none'})`);
  }
  const checked: CheckedOption[] = [];
  for (const option of sorted) {
    const file = resolve(dir, option.file);
    const ext = extname(file).toLowerCase();
    if (!inside(dir, file) || file === dir) {
      problems.push(`option ${option.n}: ${option.file} is not inside the round directory ${dir}`);
    } else if (!(SKETCH_EXTENSIONS as readonly string[]).includes(ext)) {
      problems.push(`option ${option.n}: ${option.file} is not an .html, .svg or .md file`);
    } else if (!(await isFile(file))) {
      problems.push(`option ${option.n}: ${option.file} does not exist`);
    }
    checked.push({
      n: option.n,
      file,
      title: option.title,
      summary: option.summary,
      ...(option.viewport !== undefined ? { viewport: option.viewport } : {}),
    });
  }
  return problems.length > 0 ? { ok: false, problems } : { ok: true, options: checked };
}

/**
 * The in-process `preview` tool (ROUTE_SPEC §4): renders an `html` or `svg` file of the round
 * directory to PNG and returns the picture, so the agent can look at its mock-up. A file outside
 * the round directory, of another format, or a failed render is an error result.
 */
export function createPreviewTool(dir: string): SdkTool {
  return tool(
    'preview',
    'Renders an .html or .svg file of your round directory the way the factory will post it (headless Chromium, full page, network blocked) and returns the picture.',
    {
      file: z.string().describe('The file to render: a path relative to the round directory, or absolute inside it.'),
      width: z.number().optional().describe('Viewport width in pixels; default 1280.'),
      height: z.number().optional().describe('Viewport height in pixels; default 800.'),
    },
    async (args) => {
      const error = (text: string) => ({ content: [{ type: 'text' as const, text }], isError: true });
      const file = resolve(dir, args.file);
      if (!inside(dir, file)) return error(`${args.file} is not inside the round directory ${dir}`);
      const ext = extname(file).toLowerCase();
      if (ext !== '.html' && ext !== '.svg') return error(`${args.file}: only .html and .svg files are rendered`);
      if (!(await isFile(file))) return error(`${args.file} does not exist`);
      const viewport: Viewport = { width: args.width ?? 1280, height: args.height ?? 800 };
      const temp = await mkdtemp(join(tmpdir(), 'factory-preview-'));
      try {
        const out = join(temp, 'preview.png');
        await renderToPng(file, out, viewport);
        const data = (await readFile(out)).toString('base64');
        return { content: [{ type: 'image' as const, data, mimeType: 'image/png' }] };
      } catch (err) {
        return error(err instanceof Error ? err.message : String(err));
      } finally {
        await rm(temp, { recursive: true, force: true });
      }
    },
  );
}

/** The abort reason when a task needs more sketch rounds than `limits.sketch-rounds` (ROUTE_SPEC §5). */
export function noSignoffReason(rounds: number): string {
  return `no sign-off after ${rounds} sketch rounds`;
}

/** True when a task's plan asks for sketches. */
export function wantsSketches(task: Pick<Task, 'sketch'>): task is { sketch: 'single' | 'options' } {
  return task.sketch === 'single' || task.sketch === 'options';
}

function planText(task: Task): string {
  const lines = [`sketch: ${task.sketch ?? 'undecided'}`];
  for (const entry of task.plan ?? []) lines.push(`- ${entry}`);
  return lines.join('\n');
}

/** The rule on the number of options the prompt states. */
export function optionsRule(plan: 'single' | 'options'): string {
  return plan === 'single'
    ? 'The plan is `single`: make exactly ONE option, the design the request settles. The answer will be go or no-go.'
    : 'The plan is `options`: make 2 to 4 options that differ in a way that matters to the requester (layout, flow, wording), not in trivia. The answer will pick one.';
}

/** The `previous` placeholder: the earlier round and the person's feedback on a revision round. */
async function previousText(work: WorkDir, previous: SketchesSlot | undefined, feedback: string | undefined): Promise<string> {
  if (previous === undefined || feedback === undefined) return 'None. This is the first round.';
  const slot = (await work.read('sketches')) ?? '';
  return [
    `This is a revision. Round ${previous.round} was posted to the thread and the person answered with what to change. Its files are in ${roundDir(work, previous.round)} (paths in the slot are relative to ${work.path}); you may read them.`,
    '',
    `Round ${previous.round}:`,
    dataBlock('sketches', slot.trim()),
    '',
    'The feedback:',
    dataBlock('feedback', feedback),
    '',
    'Make the new round answer the feedback; keep what it did not ask to change.',
  ].join('\n');
}

/**
 * The `sketch` step (ROUTE_SPEC §4). Runs when the task's `sketch` is `single` or `options` and
 * either the `sketches` slot is empty or the run carries findings from `sign-off` (a revision
 * round); otherwise `continue` at once. An agent with `files` access writes the round's options
 * into `<work>/sketches/round-<k>/` (cwd), reading the project clone (fetched and checked out at
 * `origin/<base>`) and, on a revision, the previous round. The harness checks the answer
 * (`checkSketchOutput`); a failed check calls the agent once more with the problems, a second
 * failure aborts. It renders every `html`/`svg` option to `<n>.png`, writes the `sketches` slot
 * and the `sketch` artifact.
 */
export function createSketchStep(options: SketchOptions = {}): Step {
  return {
    name: 'sketch',
    async run(ctx: RunContext): Promise<StepResult> {
      if (!ctx.task) throw new Error('sketch: no task in the run context');
      if (!ctx.work) throw new Error('sketch: no work directory in the run context');
      const task = await ctx.tasks.read(ctx.task.id);
      ctx.task = task;
      const work = ctx.work;
      if (!wantsSketches(task)) return { kind: 'continue' };

      const feedback = ctx.findings?.from === 'sign-off' ? ctx.findings.text : undefined;
      const previous = await readSketchesSlot(work);
      if (previous !== undefined && feedback === undefined) return { kind: 'continue' };

      const round = previous === undefined ? 1 : previous.round + 1;
      const limit = sketchRoundsOf(ctx.project);
      if (round > limit) return { kind: 'abort', reason: noSignoffReason(limit) };
      const dir = roundDir(work, round);
      await rm(dir, { recursive: true, force: true });
      await mkdir(dir, { recursive: true });

      const clone = await cloneAtBase(ctx, options.remote);
      const context = await work.read('context');
      const readRoots = [clone];
      if (previous !== undefined) readRoots.push(roundDir(work, previous.round));

      const baseVars = {
        ...projectVars(ctx.project),
        task: taskBlock(task),
        plan: dataBlock('plan', planText(task)),
        criteria: criteriaBlock(task),
        context: context === undefined ? 'None.' : dataBlock('context', context.trim()),
        previous: await previousText(work, previous, feedback),
        optionsRule: optionsRule(task.sketch),
        roundDir: dir,
        clone,
      };

      let costUsd = 0;
      let problems: string[] = [];
      let checked: CheckedOption[] | undefined;
      let attempts = 0;
      for (attempts = 1; attempts <= 2; attempts += 1) {
        const called = await callAgent(ctx, {
          step: 'sketch',
          access: 'files',
          cwd: dir,
          readRoots,
          tools: [createPreviewTool(dir)],
          schema: sketchSchema,
          vars: {
            ...baseVars,
            problems:
              problems.length === 0
                ? 'None.'
                : `Your previous answer failed the factory's checks. Fix these and answer again:\n${problems.map((p) => `- ${p}`).join('\n')}`,
          },
        });
        if (!called.ok) return called.result;
        costUsd += called.costUsd;
        const check = await checkSketchOutput(called.output, task.sketch, dir);
        if (check.ok) {
          checked = check.options;
          break;
        }
        problems = check.problems;
      }
      if (checked === undefined) {
        return { kind: 'abort', reason: 'sketch output failed the checks twice', detail: problems.join('\n') };
      }

      const written: SketchOption[] = [];
      for (const option of checked) {
        const ext = extname(option.file).toLowerCase();
        let picture: string | undefined;
        if (ext === '.html' || ext === '.svg') {
          const out = join(dir, `${option.n}.png`);
          try {
            await renderToPng(option.file, out, option.viewport);
          } catch (err) {
            const name = slotPath(work, option.file);
            if (err instanceof RenderError) return { kind: 'abort', reason: `render failed: ${name}`, detail: err.message };
            throw err;
          }
          picture = slotPath(work, out);
        }
        written.push({
          n: option.n,
          title: option.title.replace(/\s+/g, ' ').trim(),
          summary: option.summary.replace(/\s+/g, ' ').trim(),
          source: slotPath(work, option.file),
          ...(picture !== undefined ? { picture } : {}),
        });
      }

      await work.write('sketches', renderSketchesSlot({ round, plan: task.sketch, options: written }));
      ctx.task = await ctx.tasks.appendLog(
        task.id,
        `sketch: round ${round}, ${written.length} option${written.length === 1 ? '' : 's'}`,
      );
      const artifact: SketchArtifact = { round, options: written, attempts: Math.min(attempts, 2), costUsd };
      await ctx.run.write('sketch', artifact);
      return { kind: 'continue' };
    },
  };
}

/** `sketch` cloning from the project's GitHub repository. */
export const sketchStep: Step = createSketchStep();

/** The absolute paths of a sketch option's files. */
export function optionFiles(work: WorkDir, option: SketchOption): { source: string; picture?: string } {
  return {
    source: slotFile(work, option.source),
    ...(option.picture !== undefined ? { picture: slotFile(work, option.picture) } : {}),
  };
}
