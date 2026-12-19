import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { worktreePath } from '../../src/git/workspace.js';
import { chromiumAvailable } from '../../src/render/render.js';
import { checkSketchOutput, createPreviewTool, createSketchStep, optionCount, SKETCH_EXTENSIONS } from '../../src/steps/sketch.js';
import type { SketchArtifact } from '../../src/steps/sketch.js';
import type { ProjectConfig } from '../../src/config.js';
import type { SketchPlan, StepResult } from '../../src/types.js';
import { parseSketchesSlot, readSketchesSlot, renderSketchesSlot, roundDir } from '../../src/work/slots.js';
import { createWorkDir } from '../../src/work/workdir.js';
import {
  dataBlocks,
  factoryConfig,
  fakeProject,
  hasPlaceholder,
  logTexts,
  makeFixture,
  newRun,
  normPath,
  okResult,
  scriptedAgents,
} from '../fixture.js';
import type { AgentScript, AnyAgentRequest, AnyAgentResult, Fixture, ScriptedAgents, TaskRunContext } from '../fixture.js';

// FACTORY_SPEC §4.5 "sketch". Most options here are `md`, which needs no browser; the html/svg
// cases need headless Chromium and are skipped without it.

const CHROMIUM = await chromiumAvailable();
const NEEDS_CHROMIUM = CHROMIUM ? false : 'headless Chromium is not available (npx playwright install chromium)';

let fx: Fixture;

before(async () => {
  fx = await makeFixture('sketch');
});

after(async () => {
  await fx.cleanup();
});

interface OptionSpec {
  n: number;
  file: string;
  title?: string;
  summary?: string;
  viewport?: { width: number; height: number };
}

/** A fake `sketch` agent: writes `files` (name → content) into its cwd and answers with `options`. */
function sketching(files: Record<string, string>, options: OptionSpec[]): AgentScript {
  return async (req: AnyAgentRequest): Promise<AnyAgentResult> => {
    if (req.cwd === undefined) throw new Error('fake sketch: no cwd');
    for (const [name, content] of Object.entries(files)) {
      const target = join(req.cwd, name);
      await mkdir(join(target, '..'), { recursive: true });
      await writeFile(target, content, 'utf8');
    }
    return okResult({
      options: options.map((o) => ({
        n: o.n,
        file: o.file,
        title: o.title ?? `Option ${o.n} title`,
        summary: o.summary ?? `Option ${o.n} summary`,
        ...(o.viewport !== undefined ? { viewport: o.viewport } : {}),
      })),
    });
  };
}

/** Two `md` options, valid for `options`. */
const TWO_MD = sketching({ '1.md': '# Option one\nMD-ONE-MARKER\n', '2.md': '# Option two\n' }, [
  { n: 1, file: '1.md', title: 'Button below', summary: 'A button under the text.' },
  { n: 2, file: '2.md', title: 'Button beside', summary: 'A button next to the text.' },
]);

/** One `md` option, valid for `single`. */
const ONE_MD = sketching({ '1.md': '# The design\n' }, [{ n: 1, file: '1.md', title: 'The design', summary: 'As asked.' }]);

interface SketchRun {
  ctx: TaskRunContext;
  agents: ScriptedAgents;
  result: StepResult;
}

interface RunOptions {
  sketch?: SketchPlan;
  project?: ProjectConfig;
  findings?: { from: string; text: string };
  /** Runs before the step: fill slots, plant files. */
  prepare?: (ctx: TaskRunContext) => Promise<void>;
  /** Start another run of this task. */
  taskId?: string;
}

async function runSketch(scripts: AgentScript[], options: RunOptions = {}): Promise<SketchRun> {
  const project = options.project ?? fakeProject();
  const ctx = await newRun(fx, { project, ...(options.taskId !== undefined ? { taskId: options.taskId } : {}) });
  if (options.taskId === undefined && options.sketch !== undefined) {
    ctx.task = await fx.tasks.update(ctx.task.id, { sketch: options.sketch, signoff: true });
  }
  ctx.work = createWorkDir(fx.home, ctx.task.id);
  ctx.factory = factoryConfig(fx);
  if (options.findings !== undefined) ctx.findings = options.findings;
  const agents = scriptedAgents();
  if (scripts.length > 0) agents.queue('sketch', ...scripts);
  ctx.agents = agents;
  await options.prepare?.(ctx);
  const result = await createSketchStep({ remote: fx.origin }).run(ctx);
  return { ctx, agents, result };
}

describe('sketch — when it runs (FACTORY_SPEC §4.5)', () => {
  for (const sketch of [undefined, 'none'] as const) {
    it(`sketch ${sketch ?? 'undecided'}: continues at once, no agent call, no work directory needed`, async () => {
      const ctx = await newRun(fx);
      if (sketch !== undefined) ctx.task = await fx.tasks.update(ctx.task.id, { sketch });
      const agents = scriptedAgents();
      ctx.agents = agents;
      const result = await createSketchStep({ remote: fx.origin }).run(ctx);
      assert.deepEqual(result, { kind: 'continue' });
      assert.equal(agents.calls.length, 0);
    });
  }

  it('a filled sketches slot and no findings: continues at once', async () => {
    const run = await runSketch([], {
      sketch: 'options',
      prepare: async (ctx) => {
        await ctx.work!.write('sketches', renderSketchesSlot({ round: 1, plan: 'options', options: [{ n: 1, title: 't', summary: 's', source: 'sketches/round-1/1.md' }] }));
      },
    });
    assert.deepEqual(run.result, { kind: 'continue' });
    assert.equal(run.agents.calls.length, 0);
  });

  for (const from of ['review', 'plan-sign-off']) {
    it(`a filled sketches slot and findings from ${from} (not sketch-sign-off): continues at once`, async () => {
      const run = await runSketch([], {
        sketch: 'options',
        findings: { from, text: 'not this one' },
        prepare: async (ctx) => {
          await ctx.work!.write('sketches', renderSketchesSlot({ round: 1, plan: 'options', options: [{ n: 1, title: 't', summary: 's', source: 'sketches/round-1/1.md' }] }));
        },
      });
      assert.deepEqual(run.result, { kind: 'continue' });
      assert.equal(run.agents.calls.length, 0);
    });
  }
});

describe('sketch — round 1 with md options (FACTORY_SPEC §4.5)', () => {
  let run: SketchRun;

  before(async () => {
    run = await runSketch([TWO_MD], {
      sketch: 'options',
      prepare: async (ctx) => {
        // A stale file in the round directory is removed before the agent runs.
        await mkdir(roundDir(ctx.work!, 1), { recursive: true });
        await writeFile(join(roundDir(ctx.work!, 1), 'stale.txt'), 'old', 'utf8');
        await ctx.work!.write('context', 'CONTEXT-SLOT-MARKER-77aa');
        await ctx.work!.write('brief', '## Overview\nBRIEF-SKETCH-MARKER-3e1d\n');
        await ctx.work!.write('spec', '# Spec\n\n## Summary\nSPEC-SLOT-MARKER-5f20\n');
      },
    });
  });

  it('continues', () => {
    assert.deepEqual(run.result, { kind: 'continue' });
  });

  it('asks the sketch agent with files access, cwd the emptied round directory, the clone as read root, the preview tool and the default model', () => {
    assert.equal(run.agents.calls.length, 1);
    const req = run.agents.calls[0]!;
    assert.equal(req.step, 'sketch');
    assert.equal(req.access, 'files');
    assert.equal(normPath(req.cwd ?? ''), normPath(roundDir(run.ctx.work!, 1)));
    assert.deepEqual((req.readRoots ?? []).map(normPath), [normPath(worktreePath(fx.home, run.ctx.task.id, 'base'))]);
    assert.deepEqual((req.tools ?? []).map((t) => t.name), ['preview']);
    assert.equal(req.readers, undefined, 'no reader agents (SURVEY_SPEC.md §4.2)');
    assert.equal(req.model, 'sonnet', 'models.sketch is not configured: the default applies');
    assert.equal(existsSync(join(roundDir(run.ctx.work!, 1), 'stale.txt')), false);
  });

  it('the prompt is fully rendered and carries the task, plan, criteria, context, the options rule and the round directory', () => {
    const req = run.agents.calls[0]!;
    assert.equal(hasPlaceholder(req.system), false);
    assert.equal(hasPlaceholder(req.prompt), false);
    assert.equal(dataBlocks(req.prompt, 'task').length, 1);
    assert.equal(dataBlocks(req.prompt, 'criteria').length, 1);
    assert.match(dataBlocks(req.prompt, 'plan')[0] ?? '', /sketch: options/);
    assert.equal(dataBlocks(req.prompt, 'context')[0], 'CONTEXT-SLOT-MARKER-77aa');
    assert.equal(dataBlocks(req.prompt, 'brief')[0], '## Overview\nBRIEF-SKETCH-MARKER-3e1d', 'the brief (SURVEY_SPEC.md §4.2)');
    assert.ok(req.prompt.includes(roundDir(run.ctx.work!, 1)));
    assert.match(req.prompt, /2 to 4 options/);
    assert.match(req.prompt, /This is the first round/);
  });

  it('the prompt carries the spec slot as a data block under "## Spec" (FACTORY_SPEC §4.5: the mock-ups follow the plan)', () => {
    const req = run.agents.calls[0]!;
    const blocks = dataBlocks(req.prompt, 'spec');
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0], '# Spec\n\n## Summary\nSPEC-SLOT-MARKER-5f20');
    assert.ok(req.prompt.indexOf('## Spec') < req.prompt.indexOf('SPEC-SLOT-MARKER-5f20'));
  });

  it('writes the sketches slot: round 1, plan options, each option with its source and Picture: none', async () => {
    const text = (await run.ctx.work!.read('sketches')) ?? '';
    assert.equal(
      text,
      [
        '# Sketches',
        '',
        '- Round: 1',
        '- Plan: options',
        '',
        '## Option 1: Button below',
        '- Summary: A button under the text.',
        '- Source: sketches/round-1/1.md',
        '- Picture: none',
        '',
        '## Option 2: Button beside',
        '- Summary: A button next to the text.',
        '- Source: sketches/round-1/2.md',
        '- Picture: none',
        '',
      ].join('\n'),
    );
  });

  it('logs "sketch: round 1, 2 options" and writes the sketch artifact', async () => {
    assert.ok(logTexts(await fx.tasks.read(run.ctx.task.id)).includes('sketch: round 1, 2 options'));
    const artifact = await run.ctx.run.read<SketchArtifact>('sketch');
    assert.equal(artifact.round, 1);
    assert.equal(artifact.attempts, 1);
    assert.deepEqual(artifact.options.map((o) => o.source), ['sketches/round-1/1.md', 'sketches/round-1/2.md']);
  });

  it('single: one option, logged "1 option"', async () => {
    const single = await runSketch([ONE_MD], { sketch: 'single' });
    assert.deepEqual(single.result, { kind: 'continue' });
    assert.match(single.agents.calls[0]?.prompt ?? '', /exactly ONE option/);
    assert.ok(logTexts(await fx.tasks.read(single.ctx.task.id)).includes('sketch: round 1, 1 option'));
    assert.equal((await readSketchesSlot(single.ctx.work!))?.plan, 'single');
  });
});

describe('checkSketchOutput — the harness checks (FACTORY_SPEC §4.5)', () => {
  let dir: string;
  before(async () => {
    dir = join(fx.root, 'check-round');
    await mkdir(dir, { recursive: true });
    for (const name of ['1.md', '2.html', '3.svg', '4.md', '5.md', 'x.txt']) await writeFile(join(dir, name), 'x', 'utf8');
    await writeFile(join(fx.root, 'outside.md'), 'x', 'utf8');
  });

  const opt = (n: number, file: string) => ({ n, file, title: 't', summary: 's' });

  it('optionCount: single 1, options 2 to 4; the extensions are html, svg, md', () => {
    assert.deepEqual(optionCount('single'), [1, 1]);
    assert.deepEqual(optionCount('options'), [2, 4]);
    assert.deepEqual([...SKETCH_EXTENSIONS], ['.html', '.svg', '.md']);
  });

  it('accepts valid options, sorted by number, with absolute paths', async () => {
    const check = await checkSketchOutput({ options: [opt(2, '2.html'), opt(1, '1.md'), opt(3, '3.svg')] }, 'options', dir);
    assert.ok(check.ok, JSON.stringify(check));
    assert.deepEqual(check.options.map((o) => o.n), [1, 2, 3]);
    assert.equal(normPath(check.options[0]!.file), normPath(join(dir, '1.md')));
  });

  const counts: { plan: 'single' | 'options'; n: number }[] = [
    { plan: 'single', n: 2 },
    { plan: 'options', n: 1 },
    { plan: 'options', n: 5 },
  ];
  for (const { plan, n } of counts) {
    it(`${plan} with ${n} option(s) fails the count`, async () => {
      const files = ['1.md', '2.html', '3.svg', '4.md', '5.md'];
      const check = await checkSketchOutput({ options: files.slice(0, n).map((f, i) => opt(i + 1, f)) }, plan, dir);
      assert.equal(check.ok, false);
      assert.ok(!check.ok && check.problems.some((p) => p.includes(`not ${n}`)), JSON.stringify(check));
    });
  }

  it('numbers must be 1..count without gaps or repeats', async () => {
    const gap = await checkSketchOutput({ options: [opt(1, '1.md'), opt(3, '3.svg')] }, 'options', dir);
    assert.ok(!gap.ok && gap.problems.some((p) => p.includes('1, 3')));
    const repeat = await checkSketchOutput({ options: [opt(1, '1.md'), opt(1, '4.md')] }, 'options', dir);
    assert.equal(repeat.ok, false);
  });

  it('a file outside the round directory, of another format, or missing fails', async () => {
    const outside = await checkSketchOutput({ options: [opt(1, '1.md'), opt(2, '../outside.md')] }, 'options', dir);
    assert.ok(!outside.ok && outside.problems.some((p) => p.includes('not inside the round directory')));
    const txt = await checkSketchOutput({ options: [opt(1, '1.md'), opt(2, 'x.txt')] }, 'options', dir);
    assert.ok(!txt.ok && txt.problems.some((p) => p.includes('not an .html, .svg or .md file')));
    const missing = await checkSketchOutput({ options: [opt(1, '1.md'), opt(2, 'nope.md')] }, 'options', dir);
    assert.ok(!missing.ok && missing.problems.some((p) => p.includes('does not exist')));
  });
});

describe('sketch — a failed check is retried once, then aborts (FACTORY_SPEC §4.5)', () => {
  const MISSING = sketching({ '1.md': 'x' }, [{ n: 1, file: '1.md' }, { n: 2, file: 'missing.md' }]);
  const OUTSIDE = sketching({ '1.md': 'x' }, [{ n: 1, file: '1.md' }, { n: 2, file: '../../outside.md' }]);

  it('a missing file, then a valid answer: continues after 2 calls; the second prompt lists the problems', async () => {
    const run = await runSketch([MISSING, TWO_MD], { sketch: 'options' });
    assert.deepEqual(run.result, { kind: 'continue' });
    assert.equal(run.agents.calls.length, 2);
    assert.doesNotMatch(run.agents.calls[0]!.prompt, /failed the factory's checks/);
    assert.match(run.agents.calls[1]!.prompt, /failed the factory's checks[\s\S]*missing\.md does not exist/);
    assert.equal((await run.ctx.run.read<SketchArtifact>('sketch')).attempts, 2);
  });

  it('a file outside the round directory twice: aborts "sketch output failed the checks twice" with the problems as detail', async () => {
    const run = await runSketch([OUTSIDE, OUTSIDE], { sketch: 'options' });
    assert.equal(run.result.kind, 'abort');
    assert.ok(run.result.kind === 'abort');
    assert.equal(run.result.reason, 'sketch output failed the checks twice');
    assert.match(run.result.detail ?? '', /not inside the round directory/);
    assert.equal(await run.ctx.work!.filled('sketches'), false);
  });

  it('the wrong count for single twice aborts', async () => {
    const run = await runSketch([TWO_MD, TWO_MD], { sketch: 'single' });
    assert.ok(run.result.kind === 'abort' && run.result.reason === 'sketch output failed the checks twice');
  });

  it('an agent abort is an abort carrying its reason', async () => {
    const run = await runSketch([{ kind: 'abort', reason: 'nothing visible changes' }], { sketch: 'options' });
    assert.ok(run.result.kind === 'abort' && run.result.reason.includes('nothing visible changes'));
  });
});

describe('sketch — a revision round (FACTORY_SPEC §4.5)', () => {
  let run: SketchRun;
  let round1: string;

  before(async () => {
    const first = await runSketch([TWO_MD], { sketch: 'options' });
    round1 = roundDir(first.ctx.work!, 1);
    run = await runSketch([TWO_MD], { taskId: first.ctx.task.id, findings: { from: 'sketch-sign-off', text: 'Make the button bigger. FEEDBACK-MARKER-3c' } });
  });

  it('writes round 2 into its own directory, keeping round 1', async () => {
    assert.deepEqual(run.result, { kind: 'continue' });
    const slot = await readSketchesSlot(run.ctx.work!);
    assert.equal(slot?.round, 2);
    assert.deepEqual(slot?.options.map((o) => o.source), ['sketches/round-2/1.md', 'sketches/round-2/2.md']);
    assert.equal(existsSync(join(round1, '1.md')), true);
    assert.ok(logTexts(await fx.tasks.read(run.ctx.task.id)).includes('sketch: round 2, 2 options'));
  });

  it('the agent works in round-2 and may read the clone and round-1', () => {
    const req = run.agents.calls[0]!;
    assert.equal(normPath(req.cwd ?? ''), normPath(roundDir(run.ctx.work!, 2)));
    assert.deepEqual((req.readRoots ?? []).map(normPath), [normPath(worktreePath(fx.home, run.ctx.task.id, 'base')), normPath(round1)]);
  });

  it('the prompt carries the previous round\'s slot and the feedback as data blocks', () => {
    const req = run.agents.calls[0]!;
    assert.equal(dataBlocks(req.prompt, 'spec').length, 0, 'no spec slot: no spec block');
    assert.equal(hasPlaceholder(req.prompt), false);
    assert.deepEqual(dataBlocks(req.prompt, 'feedback'), ['Make the button bigger. FEEDBACK-MARKER-3c']);
    const previous = dataBlocks(req.prompt, 'sketches')[0] ?? '';
    assert.equal(parseSketchesSlot(previous)?.round, 1);
    assert.match(req.prompt, /This is a revision/);
  });

  it('a round beyond limits.revision-rounds aborts "no sign-off after <n> sketch rounds" without an agent call', async () => {
    const project = fakeProject({ limits: { ...fakeProject().limits, revisionRounds: 2 } });
    const beyond = await runSketch([], { taskId: run.ctx.task.id, project, findings: { from: 'sketch-sign-off', text: 'Again.' } });
    assert.deepEqual(beyond.result, { kind: 'abort', reason: 'no sign-off after 2 sketch rounds' });
    assert.equal(beyond.agents.calls.length, 0);
  });
});

describe('sketch — html and svg options are rendered to png (FACTORY_SPEC §4.5)', { skip: NEEDS_CHROMIUM }, () => {
  it('writes <n>.png next to each html/svg source and names it in the slot; an md option has none', async () => {
    const html = '<!doctype html><html><body style="margin:0"><div style="width:300px;height:200px;background:#c33"></div></body></html>';
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"><rect width="120" height="80" fill="#36c"/></svg>';
    const run = await runSketch(
      [
        sketching({ '1.html': html, '2.svg': svg, '3.md': '# text' }, [
          { n: 1, file: '1.html', viewport: { width: 400, height: 300 } },
          { n: 2, file: '2.svg' },
          { n: 3, file: '3.md' },
        ]),
      ],
      { sketch: 'options' },
    );
    assert.deepEqual(run.result, { kind: 'continue' });
    const dir = roundDir(run.ctx.work!, 1);
    for (const png of ['1.png', '2.png']) {
      const data = await readFile(join(dir, png));
      assert.equal(data.subarray(1, 4).toString('ascii'), 'PNG', png);
    }
    assert.equal(existsSync(join(dir, '3.png')), false);
    const slot = await readSketchesSlot(run.ctx.work!);
    assert.deepEqual(slot?.options.map((o) => o.picture), ['sketches/round-1/1.png', 'sketches/round-1/2.png', undefined]);
    // The viewport the option asked for is the page width of the picture.
    assert.equal((await readFile(join(dir, '1.png'))).readUInt32BE(16), 400);
  });

  it('the preview tool renders an html file of the round directory and returns a png image', async () => {
    const dir = join(fx.root, 'preview-ok');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'a.html'), '<p>hi</p>', 'utf8');
    const result = (await createPreviewTool(dir).handler({ file: 'a.html', width: 200, height: 100 }, {})) as {
      content: { type: string; mimeType?: string; data?: string }[];
      isError?: boolean;
    };
    assert.notEqual(result.isError, true);
    assert.equal(result.content[0]?.type, 'image');
    assert.equal(result.content[0]?.mimeType, 'image/png');
    assert.ok((result.content[0]?.data ?? '').length > 0);
  });
});

describe('sketch — a failed render aborts (FACTORY_SPEC §4.5)', { skip: CHROMIUM ? 'Chromium is available: the render does not fail' : false }, () => {
  it('without Chromium an html option aborts "render failed: <file>"', async () => {
    const run = await runSketch(
      [sketching({ '1.html': '<p>a</p>', '2.md': 'b' }, [{ n: 1, file: '1.html' }, { n: 2, file: '2.md' }])],
      { sketch: 'options' },
    );
    assert.equal(run.result.kind, 'abort');
    assert.ok(run.result.kind === 'abort' && run.result.reason === 'render failed: sketches/round-1/1.html', JSON.stringify(run.result));
    assert.equal(await run.ctx.work!.filled('sketches'), false);
  });
});

describe('preview tool — refusals (FACTORY_SPEC §4.5)', () => {
  type ToolResult = { content: { type: string; text?: string }[]; isError?: boolean };
  let dir: string;
  before(async () => {
    dir = join(fx.root, 'preview-refusals');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'a.md'), 'x', 'utf8');
    await writeFile(join(fx.root, 'outside.html'), 'x', 'utf8');
  });

  it('is named preview', () => {
    assert.equal(createPreviewTool(dir).name, 'preview');
  });

  for (const [label, file, pattern] of [
    ['a file outside the round directory', '../outside.html', /not inside the round directory/],
    ['an md file', 'a.md', /only \.html and \.svg/],
    ['a missing file', 'nope.html', /does not exist/],
  ] as const) {
    it(`${label} is an error result`, async () => {
      const result = (await createPreviewTool(dir).handler({ file }, {})) as ToolResult;
      assert.equal(result.isError, true);
      assert.match(result.content[0]?.text ?? '', pattern);
    });
  }
});
