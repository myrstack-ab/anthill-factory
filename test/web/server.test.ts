import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { openRunDir } from '../../src/runs/rundir.js';
import { createTaskStore } from '../../src/tasks/store.js';
import type { ApiError, Overview, TaskDetail } from '../../src/web/api.js';
import { buildUi } from '../../src/web/bundle.js';
import { createWebServer, main } from '../../src/web/server.js';
import { makeTmpDir, removeTmpDir } from '../tmp.js';

let root: string;
before(async () => {
  root = await makeTmpDir('web-server');
});
after(async () => {
  await removeTmpDir(root);
});

const factory = () => ({ home: root, taskPrefix: 'T' });

describe('web server', () => {
  it('GET /hello answers 200 with a hello-world body, without a port', async () => {
    const app = createWebServer({ factory: factory() });
    try {
      const response = await app.inject({ method: 'GET', url: '/hello' });
      assert.equal(response.statusCode, 200);
      assert.deepEqual(response.json(), { message: 'hello world' });
    } finally {
      await app.close();
    }
  });

  it('an unknown path is 404; without ui, / is 404 and the API works', async () => {
    const app = createWebServer({ factory: factory() });
    try {
      assert.equal((await app.inject({ method: 'GET', url: '/nope' })).statusCode, 404);
      assert.equal((await app.inject({ method: 'GET', url: '/' })).statusCode, 404);
      assert.equal((await app.inject({ method: 'GET', url: '/api/v1/overview' })).statusCode, 200);
    } finally {
      await app.close();
    }
  });

  it('GET /api/v1/overview returns both lists, with security headers, and writes nothing', async () => {
    const store = createTaskStore(root, 'T');
    const a = await store.create({ title: 'Ongoing one', type: 'bug', project: 'p', source: 'cli', description: 'd' });
    const b = await store.create({ title: 'Finished', type: 'bug', project: 'p', source: 'cli', description: 'd' });
    await store.update(b.id, { status: 'done' });
    const before = await readdir(root, { recursive: true });
    const app = createWebServer({ factory: factory() });
    try {
      const response = await app.inject({ method: 'GET', url: '/api/v1/overview' });
      assert.equal(response.statusCode, 200);
      assert.equal(response.headers['cache-control'], 'no-store');
      assert.equal(response.headers['x-content-type-options'], 'nosniff');
      assert.equal(response.headers['access-control-allow-origin'], undefined);
      const overview = response.json() as Overview;
      assert.deepEqual(overview.ongoing.map((t) => t.id), [a.id]);
      assert.deepEqual(overview.completed.map((t) => t.id), [b.id]);
      assert.equal((await app.inject({ method: 'POST', url: '/api/v1/overview' })).statusCode, 404);
      assert.equal((await app.inject({ method: 'GET', url: `/tasks/${a.id}` })).statusCode, 404);
    } finally {
      await app.close();
    }
    assert.deepEqual(await readdir(root, { recursive: true }), before);
  });

  it('GET /api/v1/tasks/:id returns fields, statuses, log and runs, and writes nothing', async () => {
    const store = createTaskStore(root, 'T');
    const t = await store.create({ title: 'Detail me', type: 'feature', project: 'p', source: 'cli', description: 'the description' });
    await store.setAcceptance(t.id, [{ method: 'test', text: 'works' }]);
    await store.setEvidence(t.id, 'https://github.com/o/r/pull/1 — ok');
    await store.update(t.id, { status: 'validation' });
    await store.appendLog(t.id, 'something happened');
    const dir = await openRunDir(join(root, 'runs', t.id, '1'));
    await dir.write('process', { pid: 2 ** 22 + 12345 });
    await dir.write('ending', { kind: 'stopped', step: 'gates', reason: 'failed' });
    await dir.write('pr', { url: 'https://github.com/o/r/pull/1' });
    await dir.appendTimeline({ step: 'survey', result: { kind: 'continue' }, startedAt: '2026-12-16T10:00:00.000Z', ms: 10 });
    await dir.appendTimeline({ step: 'gates', result: { kind: 'stop', reason: 'failed' }, startedAt: '2026-12-16T10:00:01.000Z', ms: 20 });
    const before = await readdir(root, { recursive: true });
    const app = createWebServer({ factory: factory() });
    try {
      const response = await app.inject({ method: 'GET', url: `/api/v1/tasks/${t.id}` });
      assert.equal(response.statusCode, 200);
      assert.equal(response.headers['cache-control'], 'no-store');
      assert.equal(response.headers['x-content-type-options'], 'nosniff');
      const d = response.json() as TaskDetail;
      assert.equal(d.task?.id, t.id);
      assert.equal(d.task?.title, 'Detail me');
      assert.equal(d.task?.type, 'feature');
      assert.equal(d.task?.description, 'the description');
      assert.deepEqual(d.task?.acceptance, [{ n: 1, method: 'test', text: 'works' }]);
      assert.equal(d.summary.prUrl, 'https://github.com/o/r/pull/1');
      assert.equal(d.task?.log[0]?.text, 'something happened');
      assert.ok(d.task?.log[0]?.at);
      assert.equal(d.runs[0]?.state, 'stopped');
      assert.equal(d.runs[0]?.step, 'gates');
      assert.equal(d.runs[0]?.prUrl, 'https://github.com/o/r/pull/1');
      assert.equal(d.runs[0]?.timeline.length, 2);
      assert.deepEqual(d.runs[0]?.artifacts, ['ending', 'pr', 'process']);
    } finally {
      await app.close();
    }
    assert.deepEqual(await readdir(root, { recursive: true }), before);
  });

  it('an unknown, malformed or traversing id is 404 with an ApiError body', async () => {
    await writeFile(join(root, 'x.md'), 'x');
    const app = createWebServer({ factory: factory() });
    try {
      for (const id of ['T-999', 'nope', '..%2Fx', '..%2F..%2Fetc%2Fpasswd']) {
        const response = await app.inject({ method: 'GET', url: `/api/v1/tasks/${id}` });
        assert.equal(response.statusCode, 404, id);
        assert.deepEqual(response.json() as ApiError, { error: 'task not found' });
      }
    } finally {
      await app.close();
    }
  });

  it('an unreadable runs directory gives a 500 without internal details', async () => {
    const t = await createTaskStore(root, 'T').create({ title: 'Broken runs', type: 'bug', project: 'p', source: 'cli', description: 'd' });
    await mkdir(join(root, 'runs'), { recursive: true });
    await writeFile(join(root, 'runs', t.id), 'not a directory');
    const app = createWebServer({ factory: factory() });
    const log = console.error;
    console.error = () => undefined;
    try {
      const response = await app.inject({ method: 'GET', url: `/api/v1/tasks/${t.id}` });
      assert.equal(response.statusCode, 500);
      assert.deepEqual(response.json() as ApiError, { error: 'cannot read the task' });
    } finally {
      console.error = log;
      await app.close();
    }
  });

  it('serves the UI files with their types and the page policy', async () => {
    const ui = await buildUi();
    const app = createWebServer({ factory: factory(), ui });
    try {
      const page = await app.inject({ method: 'GET', url: '/' });
      assert.match(String(page.headers['content-type']), /^text\/html/);
      assert.match(String(page.headers['content-security-policy']), /script-src 'self'.*frame-ancestors 'none'/);
      assert.equal(page.headers['x-content-type-options'], 'nosniff');
      assert.match(page.body, /<div id="root">/);
      const js = await app.inject({ method: 'GET', url: '/app.js' });
      assert.match(String(js.headers['content-type']), /javascript/);
      assert.ok(js.body.length > 1000);
      const css = await app.inject({ method: 'GET', url: '/app.css' });
      assert.match(String(css.headers['content-type']), /^text\/css/);
      assert.match(css.body, /\.banner/);
    } finally {
      await app.close();
    }
  });

  it('an unreadable tasks directory gives a 500 without internal details', async () => {
    const bad = await makeTmpDir('web-bad');
    await writeFile(join(bad, 'tasks'), 'a file, not a directory', 'utf8');
    const app = createWebServer({ factory: { home: bad, taskPrefix: 'T' } });
    const quiet = console.error;
    console.error = () => {};
    try {
      const response = await app.inject({ method: 'GET', url: '/api/v1/overview' });
      assert.equal(response.statusCode, 500);
      assert.deepEqual(response.json(), { error: 'cannot read the overview' });
    } finally {
      console.error = quiet;
      await app.close();
      await removeTmpDir(bad);
    }
  });

  it('main returns 2 for a missing config and for an unknown argument', async () => {
    const quiet = console.error;
    console.error = () => {};
    try {
      assert.equal(await main(['--config', join(root, 'missing.yml')]), 2);
      assert.equal(await main(['--bogus']), 2);
    } finally {
      console.error = quiet;
    }
  });
});
