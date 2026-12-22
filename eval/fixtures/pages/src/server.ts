import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { pathToFileURL } from 'node:url';
import { listBookmarks } from './bookmarks.ts';
import type { Bookmark } from './bookmarks.ts';

const escapeHtml = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function renderPage(items: Bookmark[]): string {
  const rows = items.map((b) => `    <li><a href="${escapeHtml(b.url)}">${escapeHtml(b.title)}</a></li>`).join('\n');
  return `<!doctype html>\n<html><head><meta charset="utf-8"><title>Bookmarks</title></head>\n<body>\n  <h1>Bookmarks</h1>\n  <ul id="list">\n${rows}\n  </ul>\n</body></html>\n`;
}

export function createApp(): Server {
  return createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(renderPage(listBookmarks()));
    } else if (req.method === 'GET' && url.pathname === '/api/bookmarks') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(listBookmarks()));
    } else {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found\n');
    }
  });
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT ?? 3000);
  createApp().listen(port, '127.0.0.1', () => console.log(`listening on http://127.0.0.1:${port}`));
}
