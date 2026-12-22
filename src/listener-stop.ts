/** The listener's drain / stop sequence, with the "factory offline" post (FAC-37). */
import type { Dispatcher, TaskJob } from './dispatch/dispatcher.js';
import type { IssuePoller } from './intake/github-issues.js';
import type { ListenerMessage, SlackListener } from './channel/slack.js';

export interface ListenerStopDeps {
  listener: Pick<SlackListener, 'stop' | 'drain' | 'disconnect'> & { queue: Pick<SlackListener['queue'], 'pending' | 'idle'> };
  pollers: readonly Pick<IssuePoller, 'stop'>[];
  dispatcher: Pick<Dispatcher, 'drain' | 'idle'>;
  /** Interactive sessions: waited for and saved once the listener stopped taking messages. */
  sessions?: { suspend(): Promise<void> };
  /** The overseer (FAC-47): waited for after the dispatcher is idle, since the last failures reach it then. */
  overseer?: { idle(): Promise<void> };
  deferTask(job: TaskJob): Promise<void>;
  deferredTasksFile: string;
  out(line: string): void;
  sendToParent(message: ListenerMessage): Promise<void>;
  announceOffline(): Promise<void>;
}

/**
 * `signal`: stop, let queued mentions run. `drain`: final stop under the watch, queued work deferred.
 * `restart`: a self-update drain, same steps but no offline message. Offline follows the in-flight work.
 * A drain keeps the Slack connection open until every task run has ended (WATCH_SPEC.md §2), so a
 * mention posted meanwhile is deferred instead of lost.
 */
export async function stopListener(reason: 'signal' | 'drain' | 'restart', deps: ListenerStopDeps): Promise<void> {
  const { listener, pollers, dispatcher, out } = deps;
  const offline = async (): Promise<void> => {
    try {
      await deps.announceOffline();
    } catch (err) {
      out(`presence: offline message failed — ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  if (reason === 'signal') {
    out(`stopping${listener.queue.pending > 0 ? ` — ${listener.queue.pending} mention(s) still running or queued` : ''}`);
    for (const poller of pollers) await poller.stop();
    await listener.stop();
    await listener.queue.idle();
    await deps.sessions?.suspend();
    await dispatcher.idle();
    await deps.overseer?.idle();
    await offline();
    return;
  }
  out(
    `draining${listener.queue.pending > 0 ? ` — the run in flight finishes, queued mentions are deferred (${listener.queue.pending} running or queued)` : ''}`,
  );
  for (const poller of pollers) await poller.stop();
  await listener.drain();
  await deps.sessions?.suspend();
  const deferred = dispatcher.drain();
  for (const job of deferred) await deps.deferTask(job);
  if (deferred.length > 0) out(`deferred ${deferred.length} queued task(s) → ${deps.deferredTasksFile}`);
  await dispatcher.idle();
  await deps.overseer?.idle();
  await listener.disconnect();
  if (reason === 'drain') await offline();
  out('drained');
  await deps.sendToParent({ type: 'drained' });
}
