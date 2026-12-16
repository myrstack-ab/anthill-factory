import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { chromiumAvailable, DEFAULT_VIEWPORT, isRenderable, RenderError, renderToPng } from '../../src/render/render.js';
import { makeTmpDir, removeTmpDir } from '../tmp.js';

// Every render here starts headless Chromium. Without it (`npx playwright install chromium` not
// run, or Linux system libraries missing) the rendering suites are skipped.
const CHROMIUM = await chromiumAvailable();
const SKIP = CHROMIUM ? false : 'headless Chromium is not available (npx playwright install chromium)';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Width and height from a PNG's IHDR chunk; fails the test when the bytes are not a PNG. */
async function pngSize(file: string): Promise<{ width: number; height: number; bytes: number }> {
  const data = await readFile(file);
  assert.ok(data.length > 24, `${file} is too short to be a PNG (${data.length} bytes)`);
  assert.deepEqual(data.subarray(0, 8), PNG_SIGNATURE, `${file} does not start with the PNG signature`);
  assert.equal(data.subarray(12, 16).toString('ascii'), 'IHDR');
  return { width: data.readUInt32BE(16), height: data.readUInt32BE(20), bytes: data.length };
}

let dir: string;

before(async () => {
  dir = await makeTmpDir('render');
});

after(async () => {
  await removeTmpDir(dir);
});

describe('isRenderable — the files the renderer accepts (spec §8)', () => {
  it('html, htm and svg in any letter case; nothing else', () => {
    for (const file of ['a.html', 'a.htm', 'a.svg', 'A.HTML', 'dir/b.Svg']) assert.equal(isRenderable(file), true, file);
    for (const file of ['a.md', 'a.png', 'a', 'a.html.txt', 'svg']) assert.equal(isRenderable(file), false, file);
  });
});

describe('renderToPng — refusals that need no browser (spec §8)', () => {
  it('a file of another type is a RenderError naming the file', async () => {
    const file = join(dir, 'notes.md');
    await writeFile(file, '# notes', 'utf8');
    await assert.rejects(renderToPng(file, join(dir, 'notes.png')), (err: unknown) => {
      assert.ok(err instanceof RenderError);
      assert.equal(err.file, file);
      assert.ok(err.message.includes(file), err.message);
      return true;
    });
  });
});

describe('renderToPng — html and svg to PNG (spec §8)', { skip: SKIP }, () => {
  it('an html file renders to a non-empty PNG of the requested viewport width', async () => {
    const file = join(dir, 'page.html');
    await writeFile(file, '<!doctype html><html><body style="margin:0;background:#c33"><h1>Projects</h1><p>No projects yet.</p></body></html>', 'utf8');
    const out = join(dir, 'page.png');
    await renderToPng(file, out, { width: 640, height: 480 });
    const size = await pngSize(out);
    assert.equal(size.width, 640);
    assert.ok(size.height >= 480, `full-page height ${size.height} is below the viewport height`);
    assert.ok(size.bytes > 100);
  });

  it('an svg file renders to a non-empty PNG of the requested viewport width', async () => {
    const file = join(dir, 'flow.svg');
    await writeFile(
      file,
      '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="200"><rect width="300" height="200" fill="#36c"/><text x="20" y="100">flow</text></svg>',
      'utf8',
    );
    const out = join(dir, 'flow.png');
    await renderToPng(file, out, { width: 800, height: 600 });
    const size = await pngSize(out);
    assert.equal(size.width, 800);
    assert.ok(size.height >= 600);
  });

  it('without a viewport the default 1280x800 is used', async () => {
    assert.deepEqual(DEFAULT_VIEWPORT, { width: 1280, height: 800 });
    const file = join(dir, 'default.html');
    await writeFile(file, '<!doctype html><p>default</p>', 'utf8');
    const out = join(dir, 'default.png');
    await renderToPng(file, out);
    const size = await pngSize(out);
    assert.equal(size.width, 1280);
    assert.ok(size.height >= 800);
  });

  it('a page taller than the viewport is captured whole (full page)', async () => {
    const file = join(dir, 'tall.html');
    await writeFile(file, '<!doctype html><body style="margin:0"><div style="height:2000px;background:#3a3"></div></body>', 'utf8');
    const out = join(dir, 'tall.png');
    await renderToPng(file, out, { width: 400, height: 300 });
    const size = await pngSize(out);
    assert.equal(size.width, 400);
    assert.ok(size.height >= 2000, `height ${size.height}`);
  });

  it('the output directory is created', async () => {
    const file = join(dir, 'nested.html');
    await writeFile(file, '<!doctype html><p>nested</p>', 'utf8');
    const out = join(dir, 'round-1', 'pictures', '1.png');
    await renderToPng(file, out, { width: 320, height: 240 });
    assert.equal((await pngSize(out)).width, 320);
  });
});

describe('renderToPng — remote requests are blocked (spec §4, §8)', { skip: SKIP }, () => {
  let server: Server;
  let hits: string[];
  let base: string;

  before(async () => {
    hits = [];
    server = createServer((req, res) => {
      hits.push(req.url ?? '');
      res.writeHead(200, { 'content-type': 'text/plain', 'access-control-allow-origin': '*' });
      res.end('ok');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('an image, a stylesheet, a script and a fetch to a live local server never reach it; the page still renders', async () => {
    const file = join(dir, 'remote.html');
    await writeFile(
      file,
      [
        '<!doctype html><html><head>',
        `<link rel="stylesheet" href="${base}/style.css">`,
        `<script src="${base}/script.js"></script>`,
        '</head><body>',
        `<img src="${base}/x.png" width="50" height="50">`,
        '<p>remote content</p>',
        `<script>fetch('${base}/fetch').catch(() => {});</script>`,
        '</body></html>',
      ].join('\n'),
      'utf8',
    );
    const out = join(dir, 'remote.png');
    await renderToPng(file, out, { width: 600, height: 400 });
    assert.equal((await pngSize(out)).width, 600);
    assert.deepEqual(hits, [], 'the render reached the server');

    // The server answers a request that is not blocked: the zero above is the renderer's doing.
    const res = await fetch(`${base}/probe`);
    assert.equal(await res.text(), 'ok');
    assert.deepEqual(hits, ['/probe']);
  });
});

describe('renderToPng — failures are RenderErrors naming the file (spec §8)', { skip: SKIP }, () => {
  it('a missing file', async () => {
    const file = join(dir, 'absent.html');
    await assert.rejects(renderToPng(file, join(dir, 'absent.png')), (err: unknown) => {
      assert.ok(err instanceof RenderError, String(err));
      assert.equal(err.file, file);
      assert.ok(err.message.includes(file), err.message);
      return true;
    });
  });

  it('a render over the time limit', async () => {
    const file = join(dir, 'slow.html');
    await writeFile(file, '<!doctype html><p>slow</p>', 'utf8');
    await assert.rejects(renderToPng(file, join(dir, 'slow.png'), DEFAULT_VIEWPORT, { timeoutMs: 1 }), (err: unknown) => {
      assert.ok(err instanceof RenderError, String(err));
      assert.equal(err.file, file);
      assert.ok(err.message.includes(file), err.message);
      assert.match(err.message, /took longer than/);
      return true;
    });
  });
});
