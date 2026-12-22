import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/server.ts';

const app = createApp();
let base = '';
before(async () => {
  await new Promise<void>((r) => app.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
});
after(() => new Promise((r) => app.close(r)));

describe('server', () => {
  it('serves the page with every bookmark', async () => {
    const html = await (await fetch(`${base}/`)).text();
    assert.match(html, /<h1>Bookmarks<\/h1>/);
    assert.match(html, /MDN Web Docs/);
  });
  it('serves the list as JSON', async () => {
    const list = (await (await fetch(`${base}/api/bookmarks`)).json()) as unknown[];
    assert.equal(list.length, 4);
  });
  it('answers 404 elsewhere', async () => {
    assert.equal((await fetch(`${base}/nope`)).status, 404);
  });
});
