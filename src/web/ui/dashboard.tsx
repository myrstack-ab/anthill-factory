import type { Overview, TaskOverview } from '../api.js';

function ago(iso: string | undefined, now: number): string {
  const t = Date.parse(iso ?? '');
  if (Number.isNaN(t)) return '';
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}

export const LABELS: Record<TaskOverview['state'], string> = {
  running: 'Running',
  queued: 'Not started',
  waiting: 'Waiting',
  blocked: 'Blocked',
  refused: 'Refused',
  crashed: 'Crashed',
  'dry-run': 'Dry run',
  inconsistent: 'Inconsistent',
  unreadable: 'Unreadable',
  'pr-open': 'PR opened: review and merge if still open',
  done: 'Done',
  discarded: 'Discarded',
};

export function StatusBadge({ state }: { state: TaskOverview['state'] }) {
  return <span className="tag">{LABELS[state]}</span>;
}

const taskHref = (id: string): string => `#/tasks/${encodeURIComponent(id)}`;

function Links({ task }: { task: TaskOverview }) {
  return (
    <>
      {task.threadUrl !== undefined && (
        <a href={task.threadUrl} rel="noreferrer">Slack thread</a>
      )}
      {task.prUrl !== undefined && (
        <>
          {' '}
          <a href={task.prUrl} rel="noreferrer">PR</a>
        </>
      )}
    </>
  );
}

function where(task: TaskOverview, now: number): string {
  const step = task.step === undefined ? '' : `${task.state === 'running' ? 'around' : 'stopped at'} ${task.step}`;
  return [step, ago(task.updatedAt, now)].filter(Boolean).join(' · ');
}

export function TaskItem({ task, now }: { task: TaskOverview; now: number }) {
  if (task.attention !== undefined) {
    return (
      <div
        className={`card ${task.state === 'waiting' ? 'amber' : ''}`}
        data-task={task.id}
        data-state={task.state}
        data-attention=""
      >
        <StatusBadge state={task.state} />
        <h4>
          <a className="task-link" href={taskHref(task.id)}>
            <span className="id">{task.id}</span> {task.title}
          </a>
        </h4>
        <span className="m">Needs action · {where(task, now)}</span>
        <div className="row">
          <b>Why</b>
          {task.attention.reason}
        </div>
        <div className="row">
          <b>What to do</b>
          <div className="todo">{task.attention.action}</div>
        </div>
        <div className="row">
          <Links task={task} />
        </div>
      </div>
    );
  }
  const dot = task.state === 'running' ? '' : task.state === 'queued' ? 'q' : task.state === 'discarded' ? 'x' : 'g';
  return (
    <li data-task={task.id} data-state={task.state}>
      <i className={`dot ${dot}`} />
      <a className="task-link" href={taskHref(task.id)}>
        <span className="id">{task.id}</span>
      </a>
      <span className="t">
        <a className="task-link" href={taskHref(task.id)}>{task.title}</a>
      </span>
      <span className="m">
        {LABELS[task.state]}
        {where(task, now) !== '' && ` · ${task.state === 'queued' ? where(task, now).replace(' ago', '') : where(task, now)}`}
        {(task.threadUrl !== undefined || task.prUrl !== undefined) && ' · '}
        <Links task={task} />
      </span>
    </li>
  );
}

export function Dashboard({ overview }: { overview: Overview }) {
  const now = Date.parse(overview.generatedAt) || Date.now();
  const flagged = overview.ongoing.filter((t) => t.attention !== undefined);
  const rest = overview.ongoing.filter((t) => t.attention === undefined);
  const count = (n: number): string => `${n} task${n === 1 ? '' : 's'}`;
  return (
    <>
      <header>
        <h1>Anthill factory</h1>
        <small>
          {flagged.length} need action · Data from {new Date(now).toLocaleTimeString()} · refreshes every 15 s
        </small>
      </header>
      <main>
        <section aria-label="Ongoing">
          <h2>
            Ongoing <span>{count(overview.ongoing.length)} · {flagged.length} need action</span>
          </h2>
          {overview.ongoing.length === 0 && <p className="empty">No ongoing tasks.</p>}
          {flagged.length > 0 && (
            <>
              <div className="banner">Needs action ({flagged.length})</div>
              <div className="cards">
                {flagged.map((t) => (
                  <TaskItem key={t.id} task={t} now={now} />
                ))}
              </div>
            </>
          )}
          {rest.length > 0 && (
            <>
              <h3>Running and queued ({rest.length})</h3>
              <ul>
                {rest.map((t) => (
                  <TaskItem key={t.id} task={t} now={now} />
                ))}
              </ul>
            </>
          )}
        </section>
        <section aria-label="Completed">
          <h2>
            Completed <span>{count(overview.completed.length)}</span>
          </h2>
          {overview.completed.length === 0 ? (
            <p className="empty">No completed tasks.</p>
          ) : (
            <ul>
              {overview.completed.map((t) => (
                <TaskItem key={t.id} task={t} now={now} />
              ))}
            </ul>
          )}
        </section>
      </main>
    </>
  );
}
