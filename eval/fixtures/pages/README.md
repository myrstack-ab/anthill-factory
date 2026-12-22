# pages

A tiny web app: a page listing bookmarks, and a JSON endpoint with the same list.

    PORT=3000 node src/server.ts

- `GET /` — the page: a heading and a list of bookmarks (title linking to the URL).
- `GET /api/bookmarks` — the bookmarks as a JSON array of `{ title, url }`.
