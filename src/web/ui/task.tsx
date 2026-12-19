import { useEffect, useState } from 'react';
import type { RunDetail, TaskDetail } from '../api.js';
import { StatusBadge } from './dashboard.js';

const TABS = ['runs', 'log', 'description', 'evidence'] as const;
type Tab = (typeof TABS)[number];

const NONE = <p className="empty">None yet</p>;

function dur(ms: number | undefined): string {
  if (ms === undefined) return '';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  return `${Math.floor(s / 60)} m ${String(s % 60).padStart(2, '0')} s`;
}

function Back() {
  return (
    <p>
      <a className="back" href="#/">← Overview</a>
    </p>
  );
}

function Run({ run }: { run: RunDetail }) {
  const facts = [
    run.branch,
    run.costUsd === undefined ? undefined : `$${run.costUsd.toFixed(2)}`,
    run.durationMs === undefined ? undefined : dur(run.durationMs),
  ].filter((f): f is string => f !== undefined);
  return (
    <div className="run" data-run={run.run} data-state={run.state}>
      <h3>
        Run {run.run} · {run.state}
        {facts.map((f) => ` · ${f}`).join('')}
        {run.prUrl !== undefined && (
          <>
            {' · '}
            <a href={run.prUrl} rel="noreferrer">PR</a>
          </>
        )}
      </h3>
      {run.reason !== undefined && (
        <p className="m">
          {run.step === undefined ? '' : `${run.step}: `}
          {run.reason}
          {run.detail === undefined ? '' : ` (${run.detail})`}
        </p>
      )}
      {run.state === 'unreadable' && <p className="m">The run data cannot be read.</p>}
      {run.timeline.length === 0 ? (
        run.state === 'unreadable' ? null : NONE
      ) : (
        <table className="timeline">
          <thead>
            <tr><th>Step</th><th>Result</th><th>Reason</th><th>Start</th><th>Duration</th></tr>
          </thead>
          <tbody>
            {run.timeline.map((e, i) => (
              <tr key={i}>
                <td>{e.step}</td>
                <td>{e.result}</td>
                <td>{e.reason ?? ''}</td>
                <td>{e.startedAt}</td>
                <td>{dur(e.ms)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {run.artifacts.length > 0 && (
        <p className="m">
          Artifacts: {run.artifacts.map((a) => <span key={a} className="tagf">{a}</span>)}
        </p>
      )}
    </div>
  );
}

export function TaskDetailView({ detail, now: _now }: { detail: TaskDetail; now?: number }) {
  const [tab, setTab] = useState<Tab>('runs');
  const { summary, task, runs } = detail;
  const labels: Record<Tab, string> = {
    runs: `Runs (${runs.length})`,
    log: `Log (${task?.log.length ?? 0})`,
    description: 'Description & plan',
    evidence: 'Evidence',
  };
  const fields: [string, string | undefined][] =
    task === undefined
      ? []
      : [
          ['Type', task.type],
          ['Status', task.status],
          ['Project', task.project],
          ['Flow', task.flow],
          ['Sketch', task.sketch],
          ['Signoff', task.signoff === undefined ? undefined : task.signoff ? 'yes' : 'no'],
          ['Ideation', task.ideation === undefined ? undefined : task.ideation ? 'yes' : 'no'],
          ['Unsupervised', task.unsupervised === undefined ? undefined : task.unsupervised ? 'yes' : 'no'],
          ['Auto', task.auto === undefined ? undefined : task.auto ? 'yes' : 'no'],
          ['After', task.after === undefined || task.after.length === 0 ? undefined : task.after.join(', ')],
          ['Issue', task.issue],
        ];
  return (
    <main className="detail" data-task={summary.id} data-state={summary.state}>
      <Back />
      <h1 className="title">
        <span className="id">{summary.id}</span> {task?.title ?? summary.title} <StatusBadge state={summary.state} />
      </h1>
      <div className="cols">
        <aside className="side">
          {summary.attention !== undefined && (
            <div className="card">
              <div className="row"><b>Why</b>{summary.attention.reason}</div>
              <div className="row"><b>What to do</b>{summary.attention.action}</div>
            </div>
          )}
          {(summary.threadUrl !== undefined || summary.prUrl !== undefined) && (
            <>
              <h3>Links</h3>
              {summary.threadUrl !== undefined && <a href={summary.threadUrl} rel="noreferrer">Slack thread</a>}
              <br />
              {summary.prUrl !== undefined && <a href={summary.prUrl} rel="noreferrer">Pull request</a>}
            </>
          )}
          {task === undefined ? (
            <p className="empty">The task file cannot be read</p>
          ) : (
            <>
              <h3>Fields</h3>
              <dl className="fields">
                {fields
                  .filter(([, v]) => v !== undefined && v !== '')
                  .map(([k, v]) => (
                    <FieldRow key={k} k={k} v={v!} />
                  ))}
              </dl>
              <h3>Acceptance</h3>
              {task.acceptance.length === 0 ? (
                NONE
              ) : (
                <p style={{ margin: 0 }}>
                  {task.acceptance.map((c) => (
                    <span key={c.n}>
                      {c.n}. [{c.method}] {c.text}
                      <br />
                    </span>
                  ))}
                </p>
              )}
            </>
          )}
        </aside>
        <section aria-label="Details">
          <div className="tabs">
            {TABS.map((t) => (
              <button key={t} type="button" className={t === tab ? 'on' : ''} aria-pressed={t === tab} onClick={() => setTab(t)}>
                {labels[t]}
              </button>
            ))}
          </div>
          <div data-tab="runs" hidden={tab !== 'runs'}>
            {runs.length === 0 ? NONE : runs.map((r) => <Run key={r.run} run={r} />)}
          </div>
          <div data-tab="log" hidden={tab !== 'log'}>
            {task === undefined || task.log.length === 0 ? (
              NONE
            ) : (
              <ul>
                {task.log.map((e, i) => (
                  <li key={i}>
                    <span className="m">{e.at ?? ''}</span>
                    <span className="t">{e.text}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div data-tab="description" hidden={tab !== 'description'}>
            <h3>Description</h3>
            {task === undefined || task.description.trim() === '' ? NONE : <pre>{task.description}</pre>}
            <h3>Plan</h3>
            {task === undefined || task.plan.length === 0 ? (
              NONE
            ) : (
              <ul>{task.plan.map((p, i) => <li key={i}>{p}</li>)}</ul>
            )}
          </div>
          <div data-tab="evidence" hidden={tab !== 'evidence'}>
            {task === undefined || task.evidence.trim() === '' ? NONE : <pre>{task.evidence}</pre>}
          </div>
        </section>
      </div>
    </main>
  );
}

function FieldRow({ k, v }: { k: string; v: string }) {
  return (
    <>
      <dt>{k}</dt>
      <dd>{v}</dd>
    </>
  );
}

export function TaskPage({
  id,
  load,
  intervalMs = 15_000,
}: {
  id: string;
  load: () => Promise<TaskDetail | undefined>;
  intervalMs?: number;
}) {
  const [detail, setDetail] = useState<TaskDetail | undefined>();
  const [missing, setMissing] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = (): void => {
      load().then(
        (data) => {
          if (stopped) return;
          setMissing(data === undefined);
          setDetail(data);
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
          Cannot refresh{detail === undefined ? '' : `, data from ${new Date(detail.generatedAt).toLocaleTimeString()}`}
        </div>
      )}
      {missing ? (
        <main className="detail">
          <Back />
          <p className="empty">Task {id} not found</p>
        </main>
      ) : detail === undefined ? (
        failed ? <main className="detail"><Back /></main> : <p className="empty">Loading…</p>
      ) : (
        <TaskDetailView detail={detail} now={Date.now()} />
      )}
    </>
  );
}
