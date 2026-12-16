import { useEffect, useState } from 'react';
import type { Overview } from '../api.js';
import { Dashboard } from './dashboard.js';

export function App({ load, intervalMs = 15_000 }: { load: () => Promise<Overview>; intervalMs?: number }) {
  const [overview, setOverview] = useState<Overview | undefined>();
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = (): void => {
      load().then(
        (data) => {
          if (stopped) return;
          setOverview(data);
          setFailed(false);
        },
        () => {
          if (!stopped) setFailed(true);
        },
      ).then(() => {
        if (!stopped) timer = setTimeout(tick, intervalMs);
      });
    };
    tick();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [load, intervalMs]);

  return (
    <>
      {failed && (
        <div className="error" role="alert">
          Cannot refresh{overview === undefined ? '' : `, data from ${new Date(overview.generatedAt).toLocaleTimeString()}`}
        </div>
      )}
      {overview === undefined ? (failed ? null : <p className="empty">Loading…</p>) : <Dashboard overview={overview} />}
    </>
  );
}
