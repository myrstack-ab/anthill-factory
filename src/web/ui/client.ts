import type { Overview } from '../api.js';

/** `GET <base>/overview`; throws on a network error, a timeout or a non-2xx answer. */
export async function fetchOverview(base: string, fetchFn: typeof fetch = fetch): Promise<Overview> {
  const response = await fetchFn(`${base.replace(/\/+$/, '')}/overview`, { signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`overview: HTTP ${response.status}`);
  return (await response.json()) as Overview;
}
