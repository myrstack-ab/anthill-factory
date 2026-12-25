import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ConfigError } from '../../src/config.js';
import { loadProjectJobs, parseJobFile } from '../../src/jobs/job.js';
import { makeTmpDir, removeTmpDir } from '../tmp.js';

const FILE = '/x/projects/fake/jobs/bench.md';
const valid = (front = ''): string =>
  `---\nschedule: daily\ntools: [read, edit]\noutcomes:\n  open_pr: optional\n  report: mandatory\ntoken-budget: 1000\n${front}---\nRun the benchmark.\n`;

function rejected(text: string, key: string): void {
  assert.throws(
    () => parseJobFile(text, FILE, 'fake'),
    (err: unknown) => err instanceof ConfigError && err.file === FILE && err.key === key && err.message.includes(FILE),
  );
}

describe('job files (FAC-71, spec §17)', () => {
  it('a valid file gives a definition with the body as instruction and access from the tools', () => {
    const job = parseJobFile(valid('model: opus\n'), FILE, 'fake');
    assert.equal(job.name, 'bench');
    assert.equal(job.project, 'fake');
    assert.equal(job.access, 'files');
    assert.equal(job.tokenBudget, 1000);
    assert.equal(job.model, 'opus');
    assert.equal(job.instruction, 'Run the benchmark.');
    assert.deepEqual(job.outcomes, { open_pr: 'optional', report: 'mandatory' });
    assert.equal(job.scheduleText, 'daily');
  });

  it('tools default to read; shell gives write; an empty list gives none', () => {
    const text = (tools: string): string => `---\nschedule: hourly\n${tools}outcomes:\n  report: optional\ntoken-budget: 5\n---\nDo it.`;
    assert.equal(parseJobFile(text(''), FILE, 'fake').access, 'read');
    assert.equal(parseJobFile(text('tools: [shell]\n'), FILE, 'fake').access, 'write');
    assert.equal(parseJobFile(text('tools: []\n'), FILE, 'fake').access, 'none');
  });

  it('rejects invalid files, naming the file and the key', () => {
    rejected(valid().replace('schedule: daily', 'schedule: every day'), 'schedule');
    rejected(valid().replace('schedule: daily\n', ''), 'schedule');
    rejected(valid().replace('[read, edit]', '[read, network]'), 'tools.1');
    rejected(valid().replace('report: mandatory', 'report: required'), 'outcomes.report');
    rejected(valid().replace('report: mandatory', 'email: optional'), 'outcomes.email');
    rejected(valid().replace('token-budget: 1000', 'token-budget: 0'), 'token-budget');
    rejected(valid('extra: 1\n'), 'extra');
    rejected(valid().replace('Run the benchmark.', '  '), '(body)');
    rejected('Just text, no frontmatter.', '(frontmatter)');
    rejected(valid().replace(/outcomes:\n {2}open_pr: optional\n {2}report: mandatory\n/, 'outcomes: {}\n'), 'outcomes');
  });
});

describe('loadProjectJobs (FAC-71)', () => {
  let root: string;
  before(async () => {
    root = await makeTmpDir('jobs');
  });
  after(() => removeTmpDir(root));

  it('a missing directory gives nothing; a bad file is reported and the others still load', async () => {
    const factoryFile = join(root, 'factory.yml');
    assert.deepEqual(await loadProjectJobs(factoryFile, 'fake'), { jobs: [], errors: [] });
    const dir = join(root, 'projects', 'fake', 'jobs');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'a.md'), valid());
    await writeFile(join(dir, 'b.md'), valid().replace('daily', 'never-ish'));
    await writeFile(join(dir, 'c.md'), valid());
    await writeFile(join(dir, 'notes.txt'), 'ignored');
    const loaded = await loadProjectJobs(factoryFile, 'fake');
    assert.deepEqual(loaded.jobs.map((j) => j.name), ['a', 'c']);
    assert.equal(loaded.errors.length, 1);
    assert.equal(loaded.errors[0]!.file, join(dir, 'b.md'));
    assert.equal(loaded.errors[0]!.key, 'schedule');
  });
});
