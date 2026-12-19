export type Route = { page: 'overview' } | { page: 'task'; id: string };

/** `#/tasks/<id>` gives a task route; anything else the overview. */
export function parseRoute(hash: string): Route {
  const m = /^#\/tasks\/([^/]+)\/?$/.exec(hash);
  if (m !== null) {
    try {
      return { page: 'task', id: decodeURIComponent(m[1]!) };
    } catch {
      return { page: 'overview' };
    }
  }
  return { page: 'overview' };
}
