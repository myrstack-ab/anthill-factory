/**
 * The internal in-process message bus (FAC-47): components publish events on named topics and
 * subscribe to them. A handler that throws never reaches the publisher.
 */
import type { ThreadRef } from './channel/channel.js';
import { isHarnessError } from './pipeline/task.js';
import type { RunEnding, TaskStatus } from './types.js';

/** Why a job stopped without being delivered. */
export type FailureCause = 'exception' | 'agent-abort' | 'aborted' | 'stopped';

/** A task run that ended `stopped` or `aborted`: it was not delivered. */
export interface JobFailedEvent {
  taskId: string;
  project: string;
  thread: ThreadRef;
  ending: RunEnding;
  status: TaskStatus;
  runDir: string | undefined;
  harnessError: boolean;
  exitErrors: string[];
  cause: FailureCause;
  /** ISO time of the event. */
  at: string;
}

export interface BusEvents {
  'job.failed': JobFailedEvent;
}

export interface Bus<E> {
  /** Calls every handler of the topic at once. Never throws. */
  publish<K extends keyof E>(topic: K, event: E[K]): void;
  /** Returns the function that removes the subscription. */
  subscribe<K extends keyof E>(topic: K, handler: (event: E[K]) => void | Promise<void>): () => void;
}

export type FactoryBus = Bus<BusEvents>;

/** A bus. A handler that throws, or returns a rejected promise, is logged and the others still run. */
export function createBus<E>(options: { log: (line: string) => void }): Bus<E> {
  const handlers = new Map<keyof E, Set<(event: never) => void | Promise<void>>>();
  const failed = (topic: keyof E, err: unknown): void => {
    try {
      options.log(`bus ${String(topic)}: handler failed — ${err instanceof Error ? err.message : String(err)}`);
    } catch {
      // Logging is the last resort.
    }
  };
  return {
    publish(topic, event) {
      for (const handler of [...(handlers.get(topic) ?? [])]) {
        try {
          const returned = (handler as (e: E[typeof topic]) => void | Promise<void>)(event);
          if (returned !== undefined && typeof (returned as Promise<void>).catch === 'function') {
            (returned as Promise<void>).catch((err: unknown) => failed(topic, err));
          }
        } catch (err) {
          failed(topic, err);
        }
      }
    },
    subscribe(topic, handler) {
      const set = handlers.get(topic) ?? new Set();
      set.add(handler as (event: never) => void | Promise<void>);
      handlers.set(topic, set);
      return () => {
        set.delete(handler as (event: never) => void | Promise<void>);
      };
    },
  };
}

/** The agent's give-up reason carries this (`callAgent`). */
const GAVE_UP = ' gave up:';

/**
 * The failure cause of an ending, undefined for `completed` and `suspended`, which are not failures.
 * Every `stopped` and every `aborted` ending is "not delivered".
 */
export function failureCause(ending: RunEnding): FailureCause | undefined {
  switch (ending.kind) {
    case 'completed':
    case 'suspended':
      return undefined;
    case 'stopped':
      return ending.status === 'waiting' ? undefined : 'stopped';
    case 'aborted':
      if (isHarnessError(ending)) return 'exception';
      return ending.reason.includes(GAVE_UP) ? 'agent-abort' : 'aborted';
  }
}
