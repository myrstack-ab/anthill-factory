import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { activeChecks, ACTIVE_FILE, evalRoundStep, failedChecksIn, failedLine, hiddenCommand, readActive, readRound, writeRound } from '../../eval/faults.js';
import { lastAnswerText } from '../../eval/dry-agents.js';
import { answerTs, caseName, tsOf } from '../../eval/harness.js';
import type { HiddenCheck } from '../../eval/scenarios.js';
import { EVAL_DIR, findScenario, rewindsFor, SCENARIOS, WEB_SCENARIOS } from '../../eval/scenarios.js';
import { exec } from '../../src/exec.js';
import type { RunContext } from '../../src/types.js';
import { makeTmpDir, removeTmpDir } from '../tmp.js';

const checks: HiddenCheck[] = [
  { id: 'b1', kind: 'build', round: 1, file: '/c/b1.contract.ts' },
  { id: 't1', kind: 'test', round: 2, file: '/c/t1.test.ts' },
  { id: 't2', kind: 'test', round: 3, file: '/c/t2.test.ts' },
];

describe('eval faults', () => {
  let dir: string;
  before(async () => {
    dir = await makeTmpDir('eval-faults');
  });
  after(async () => {
    await removeTmpDir(dir);
  });

  it('activates the checks whose round is at most the current round', () => {
    assert.deepEqual(activeChecks(checks, 0), []);
    assert.deepEqual(activeChecks(checks, 1).map((c) => c.id), ['b1']);
    assert.deepEqual(activeChecks(checks, 2).map((c) => c.id), ['b1', 't1']);
    assert.deepEqual(activeChecks(checks, 9).map((c) => c.id), ['b1', 't1', 't2']);
  });

  it('starts at round 0 with no active checks; eval-round increments and always continues', async () => {
    const caseDir = join(dir, 'case');
    assert.equal(await readRound(caseDir), 0);
    assert.deepEqual(await readActive(caseDir), []);
    await writeRound(caseDir, checks, 0);
    assert.deepEqual(await readActive(caseDir), []);
    const step = evalRoundStep(caseDir, checks);
    assert.equal(step.name, 'eval-round');
    assert.deepEqual(await step.run({} as RunContext), { kind: 'continue' });
    assert.equal(await readRound(caseDir), 1);
    assert.deepEqual((await readActive(caseDir)).map((c) => c.id), ['b1']);
    await step.run({} as RunContext);
    assert.equal((await readFile(join(caseDir, 'round'), 'utf8')).trim(), '2');
    assert.deepEqual(JSON.parse(await readFile(join(caseDir, ACTIVE_FILE), 'utf8')).map((c: HiddenCheck) => c.id), ['b1', 't1']);
  });

  it('eval-round continues even when it cannot write', async () => {
    const step = evalRoundStep(join(dir, 'missing', '\0bad'), checks);
    const original = console.error;
    console.error = () => {};
    try {
      assert.deepEqual(await step.run({} as RunContext), { kind: 'continue' });
    } finally {
      console.error = original;
    }
  });

  it('finds failed check ids in findings, once each, in order', () => {
    const text = `gate test failed: …\n${failedLine('t2')}\nHIDDEN-CHECK t1 passed\n${failedLine('b1')}\n${failedLine('t2')}`;
    assert.deepEqual(failedChecksIn(text), ['t2', 'b1']);
    assert.deepEqual(failedChecksIn('gate test failed: 1 test failed'), []);
  });

  it('builds the hidden command with forward-slash quoted paths', () => {
    const command = hiddenCommand('test', 'C:\\out\\case');
    assert.match(command, /^node ".*tsx\/dist\/cli\.mjs" ".*eval\/hidden\.ts" test "C:\/out\/case"$/);
  });
});

describe('eval scenarios and harness helpers', () => {
  it('has the scenarios of the spec with rewinds = faults + 2', () => {
    assert.deepEqual(SCENARIOS.map((s) => s.id), ['os-clean', 'os-test-1', 'os-test-3', 'os-build-1', 'os-mixed', 'sd-approve', 'sd-revise-1', 'sd-revise-2', 'sd-revise-1-test-2']);
    assert.equal(rewindsFor(findScenario('os-test-3')!), 5);
    assert.deepEqual(findScenario('os-mixed')!.checks.map((c) => [c.id, c.kind, c.round]), [['b1', 'build', 1], ['t1', 'test', 2]]);
    for (const s of SCENARIOS) if (s.flow === 'solution') assert.match(s.answers.at(-1)!, /^Approved/);
  });

  it('keeps the web-accept scenario out of SCENARIOS but finds it by id, on the pages fixture', () => {
    const web = findScenario('web-accept')!;
    assert.equal(web.fixture, 'pages');
    assert.ok(!SCENARIOS.some((s) => s.id === 'web-accept'));
    assert.ok(WEB_SCENARIOS.includes(web));
    assert.ok(existsSync(join(EVAL_DIR, 'fixtures', 'pages', 'src', 'server.ts')));
  });

  it('the pages fixture passes its own tests', async () => {
    const result = await exec('node --test "test/**/*.test.ts"', { cwd: join(EVAL_DIR, 'fixtures', 'pages'), timeoutMs: 60_000 });
    assert.equal(result.exitCode, 0, result.output);
  });

  it('names cases and orders answer ts after the post', () => {
    assert.equal(caseName('os-clean', 'warm', '1h', 2), 'os-clean-warm-1h-2');
    assert.equal(tsOf(1_700_000_000_123), '1700000000.123000');
    // The clock is behind the post: the answer goes 1 µs after it.
    assert.equal(answerTs('1700000000.999999', 1_700_000_000_000), '1700000001.000000');
    // The clock is ahead: the answer takes the clock.
    assert.equal(answerTs('1700000000.000001', 1_700_000_005_000), '1700000005.000000');
    assert.equal(answerTs(undefined, 1_700_000_005_000), '1700000005.000000');
  });

  it('dry sign-off reads the last message text of the prompt', () => {
    const prompt = 'x <messages>[{"ts": "1", "text": "Not yet: \\"quoted\\""}, {"ts": "2", "text": "Approved, go ahead."}]</messages>';
    assert.equal(lastAnswerText(prompt), 'Approved, go ahead.');
    assert.equal(lastAnswerText('[{"text": "Not yet: \\"q\\""}]'), 'Not yet: "q"');
    assert.equal(lastAnswerText('nothing'), '');
  });
});
