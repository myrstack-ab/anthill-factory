// The hidden-check runner (EVAL_SPEC.md B5): `node <tsx> eval/hidden.ts <test|build> <case dir>`.
// Runs the case's active checks of that kind (`<case>/active.json`) against the current working
// directory, prints their output and one `HIDDEN-CHECK <id> FAILED` line per failed check, and
// exits 1 when one failed. No active check of the kind: exits 0 silently.
import { join } from 'node:path';
import { readActive, runChecks } from './faults.js';

async function main(argv: string[]): Promise<number> {
  const [kind, caseDir] = argv;
  if ((kind !== 'test' && kind !== 'build') || caseDir === undefined) {
    console.error('usage: hidden.ts <test|build> <case dir>');
    return 2;
  }
  const active = (await readActive(caseDir)).filter((c) => c.kind === kind);
  if (active.length === 0) return 0;
  const { runs, text } = await runChecks(active, process.cwd(), join(caseDir, 'contract'));
  console.log(text);
  return runs.every((r) => r.passed) ? 0 : 1;
}

process.exitCode = await main(process.argv.slice(2));
