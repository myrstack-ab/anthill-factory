import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import type { Overview, TaskOverview } from '../../src/web/api.js';
import { buildUi } from '../../src/web/bundle.js';
import { fetchOverview } from '../../src/web/ui/client.js';
import { Dashboard } from '../../src/web/ui/dashboard.js';

const t = (o: Partial<TaskOverview> & { id: string; state: TaskOverview['state'] }): TaskOverview => ({ title: `Title ${o.id}`, ...o });
const overview: Overview = {
  generatedAt: '2026-12-16T12:00:00.000Z',
  ongoing: [
    t({ id: 'T-1', state: 'blocked', step: 'gates', attention: { reason: 'npm test failed: 3 failing in <b>x</b>', action: 'fix the cause, then mention the bot: "try T-1 again"' }, threadUrl: 'https://slack.com/archives/C1/p1' }),
    t({ id: 'T-2', state: 'refused', attention: { reason: 'Size limit exceeded', action: 'mention the bot: "force T-2"' } }),
    t({ id: 'T-3', state: 'running', step: 'implement' }),
    t({ id: 'T-4', state: 'queued' }),
  ],
  completed: [t({ id: 'T-5', state: 'pr-open', prUrl: 'https://github.com/o/r/pull/1' }), t({ id: 'T-6', state: 'done' })],
};

const section = (html: string, name: string): string => {
  const m = new RegExp(`<section aria-label="${name}">(.*?)</section>`, 's').exec(html);
  assert.ok(m, `section ${name}`);
  return m[1]!;
};

describe('Dashboard', () => {
  const html = renderToStaticMarkup(createElement(Dashboard, { overview }));

  it('puts each task in the right section', () => {
    const ongoing = section(html, 'Ongoing');
    const completed = section(html, 'Completed');
    for (const id of ['T-1', 'T-2', 'T-3', 'T-4']) assert.ok(ongoing.includes(`data-task="${id}"`) && !completed.includes(`data-task="${id}"`));
    for (const id of ['T-5', 'T-6']) assert.ok(completed.includes(`data-task="${id}"`) && !ongoing.includes(`data-task="${id}"`));
  });

  it('flags stuck tasks with the full reason and the action, and escapes HTML', () => {
    const ongoing = section(html, 'Ongoing');
    assert.equal(ongoing.match(/data-attention/g)?.length, 2);
    assert.match(ongoing, /Needs action/);
    assert.match(ongoing, /npm test failed: 3 failing in &lt;b&gt;x&lt;\/b&gt;/);
    assert.match(ongoing, /try T-1 again/);
    assert.match(ongoing, /force T-2/);
    assert.ok(!html.includes('<b>x</b>'));
  });

  it('shows pr-open with the neutral label and no flag; has no form or button', () => {
    const completed = section(html, 'Completed');
    assert.match(completed, /PR opened: review and merge if still open/);
    assert.ok(!completed.includes('data-attention'));
    assert.ok(!/<(form|button|input)/.test(html));
    assert.match(html, /rel="noreferrer"/);
  });

  it('shows empty states', () => {
    const empty = renderToStaticMarkup(createElement(Dashboard, { overview: { generatedAt: overview.generatedAt, ongoing: [], completed: [] } }));
    assert.match(empty, /No ongoing tasks/);
    assert.match(empty, /No completed tasks/);
  });
});

describe('fetchOverview', () => {
  it('calls <base>/overview and parses the answer', async () => {
    let url = '';
    const fake = (async (input: unknown) => {
      url = String(input);
      return new Response(JSON.stringify(overview), { status: 200 });
    }) as typeof fetch;
    assert.deepEqual(await fetchOverview('api/v1', fake), overview);
    assert.equal(url, 'api/v1/overview');
  });

  it('rejects on a 500 and on a network error', async () => {
    await assert.rejects(fetchOverview('api/v1', (async () => new Response('{}', { status: 500 })) as typeof fetch));
    await assert.rejects(fetchOverview('api/v1', (async () => { throw new TypeError('network'); }) as typeof fetch));
  });
});

describe('buildUi', () => {
  it('bundles a page, a script and a stylesheet', async () => {
    const ui = await buildUi();
    assert.match(ui.html, /<div id="root">/);
    assert.match(ui.html, /name="factory-api" content="api\/v1"/);
    assert.ok(ui.js.length > 1000);
    assert.match(ui.css, /\.card/);
  });
});
