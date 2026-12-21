import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { addIssueLabel, commentOnIssue, ensureSubmittedLabel, getIssue, listLabelledIssues, SUBMITTED_LABEL } from '../../src/git/issues.js';

function recorder(output = '[]', exitCode = 0) {
  const commands: string[] = [];
  const run = async (command: string) => {
    commands.push(command);
    return { exitCode, output } as never;
  };
  return { commands, run };
}

describe('getIssue (FAC-11)', () => {
  it('views one issue with its state and normalises it', async () => {
    const r = recorder(JSON.stringify({ number: 7, title: 'T', body: null, url: 'https://github.com/o/r/issues/7', labels: [{ name: 'docs' }], state: 'CLOSED' }));
    const issue = await getIssue('o/r', 7, r.run);
    assert.deepEqual(issue, { number: 7, title: 'T', body: '', url: 'https://github.com/o/r/issues/7', labels: ['docs'], state: 'closed' });
    assert.match(r.commands[0]!, /^gh issue view 7 --repo \S+ --json number,title,body,url,labels,state$/);
  });

  it('throws when the command fails', async () => {
    await assert.rejects(() => getIssue('o/r', 7, recorder('boom', 1).run), /gh issue view failed/);
  });
});

describe('GitHub issue helpers (FAC-35)', () => {
  it('lists open issues with the label and parses them', async () => {
    const r = recorder(JSON.stringify([{ number: 3, title: 'T', body: null, url: 'https://github.com/o/r/issues/3', labels: [{ name: 'READY' }, { name: 'bug' }] }]));
    const issues = await listLabelledIssues('o/r', 'READY', r.run);
    assert.deepEqual(issues, [{ number: 3, title: 'T', body: '', url: 'https://github.com/o/r/issues/3', labels: ['READY', 'bug'] }]);
    assert.match(r.commands[0]!, /^gh issue list --repo \S+ --state open --label \S+ --limit 100 --json [\w,]+$/);
    assert.ok(r.commands[0]!.includes('o/r') && r.commands[0]!.includes('READY'));
  });

  it('throws when the command fails', async () => {
    await assert.rejects(() => listLabelledIssues('o/r', 'READY', recorder('boom', 1).run), /gh issue list failed/);
  });

  it('builds the label and comment commands', async () => {
    const r = recorder();
    await ensureSubmittedLabel('o/r', r.run);
    await addIssueLabel('o/r', 4, SUBMITTED_LABEL, r.run);
    await commentOnIssue('o/r', 4, "it's done", r.run);
    assert.match(r.commands[0]!, /^gh label create SUBMITTED_TO_FACTORY --repo \S+ --force --description /);
    assert.match(r.commands[1]!, /^gh issue edit 4 --repo \S+ --add-label \S+$/);
    assert.match(r.commands[2]!, /^gh issue comment 4 --repo \S+ --body /);
  });
});
