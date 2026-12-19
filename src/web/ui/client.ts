import type { Overview, TaskDetail } from '../api.js';

/** `GET <base>/overview`; throws on a network error, a timeout or a non-2xx answer. */
export async function fetchOverview(base: string, fetchFn: typeof fetch = fetch): Promise<Overview> {
  const response = await fetchFn(`${base.replace(/\/+$/, '')}/overview`, { signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`overview: HTTP ${response.status}`);
  return (await response.json()) as Overview;
}

/** `GET <base>/tasks/<id>`; undefined on 404, throws on a network error, a timeout or any other non-2xx answer. */
export async function fetchTask(base: string, id: string, fetchFn: typeof fetch = fetch): Promise<TaskDetail | undefined> {
  const response = await fetchFn(`${base.replace(/\/+$/, '')}/tasks/${encodeURIComponent(id)}`, { signal: AbortSignal.timeout(10_000) });
  if (response.status === 404) return undefined;
  if (!response.ok) throw new Error(`task: HTTP ${response.status}`);
  return (await response.json()) as TaskDetail;
}
