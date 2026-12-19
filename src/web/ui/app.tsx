import { useEffect, useState } from 'react';
import type { Overview, TaskDetail } from '../api.js';
import { parseRoute } from './route.js';
import type { Route } from './route.js';
import { TaskPage } from './task.js';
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

/** Hash router: the overview, or `#/tasks/<id>`. */
export function Root({ load, loadTask }: { load: () => Promise<Overview>; loadTask: (id: string) => Promise<TaskDetail | undefined> }) {
  const [route, setRoute] = useState<Route>(() => parseRoute(location.hash));
  useEffect(() => {
    const onChange = (): void => setRoute(parseRoute(location.hash));
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);
  if (route.page === 'task') {
    const id = route.id;
    return <TaskPage key={id} id={id} load={() => loadTask(id)} />;
  }
  return <App load={load} />;
}
