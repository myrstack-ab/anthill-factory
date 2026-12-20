/**
 * Alerts when the update cycle is stuck: a checkout state that keeps every future update out until
 * someone fixes it (WATCH_SPEC.md §6). Pure apart from `notify`; the clock is injected.
 */
import type { ApplyResult, CheckResult, SkipReason } from './updater.js';

/** Skip reasons that block every update until someone acts. */
export const BLOCKING_REASONS: ReadonlySet<SkipReason> = new Set<SkipReason>([
  'git-failed',
  'detached',
  'no-upstream',
  'fetch-failed',
  'diverged',
  'dirty',
]);

/** A failed fetch alerts only after this many in a row: a single one is usually the network. */
export const FETCH_FAILURES_BEFORE_ALERT = 3;

/** While stuck for the same reason, the alert is repeated this often. */
export const STUCK_REMINDER_MS = 24 * 60 * 60 * 1000;

/** What to do about each blocking reason, for the alert. */
const REMEDIES: Record<string, string> = {
  'git-failed': 'the checkout directory may have moved or been removed; restart the watch from the checkout',
  detached: 'check out the deploy branch (main) in the checkout',
  'no-upstream': 'check out the deploy branch (main), tracking its upstream, in the checkout',
  'fetch-failed': 'check the network and the GitHub App credentials',
  diverged: 'push the local commits to the upstream, or reset the checkout to it',
  dirty: 'commit and push, or discard, the changes to tracked files in the checkout',
};

export interface UpdateHealthOptions {
  /** Never rejects (see notify.ts). */
  notify: (text: string) => Promise<void>;
  now: () => number;
  reminderMs?: number;
  fetchFailuresBeforeAlert?: number;
}

export interface UpdateHealth {
  /** Called with every update cycle's result; notifies on entering, staying in and leaving a stuck state. */
  observe(result: CheckResult | ApplyResult): Promise<void>;
}

function since(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/**
 * Tracks whether updates are blocked. Entering a blocking state (or switching to another one)
 * notifies once; staying in it notifies again every `reminderMs`; any cycle that is not blocked
 * (up to date, updated, refused) after an alert notifies that updates resume. A failed apply
 * is notified by the cycle itself and changes nothing here.
 */
export function createUpdateHealth(options: UpdateHealthOptions): UpdateHealth {
  const reminderMs = options.reminderMs ?? STUCK_REMINDER_MS;
  const fetchThreshold = options.fetchFailuresBeforeAlert ?? FETCH_FAILURES_BEFORE_ALERT;
  let stuck: { reason: SkipReason; since: number; alertedAt: number } | undefined;
  let fetchFailures = 0;

  return {
    async observe(result) {
      if (result.kind === 'failed') return;
      const now = options.now();
      const reason = result.kind === 'skip' ? result.reason : undefined;
      fetchFailures = reason === 'fetch-failed' ? fetchFailures + 1 : 0;
      // A fetch failure below the threshold neither alerts nor ends an alert: the state is unknown.
      if (reason === 'fetch-failed' && fetchFailures < fetchThreshold) return;

      if (reason === undefined || !BLOCKING_REASONS.has(reason)) {
        if (stuck !== undefined) {
          const was = stuck;
          stuck = undefined;
          await options.notify(`factory watch: updating again (stuck since ${since(was.since)}: ${was.reason})`);
        }
        return;
      }

      const detail = (result.kind === 'skip' ? result.detail : undefined) ?? reason;
      const remedy = REMEDIES[reason] ?? '';
      if (stuck?.reason !== reason) {
        stuck = { reason, since: now, alertedAt: now };
        await options.notify(`factory watch: not updating — ${detail}. To fix: ${remedy}.`);
        return;
      }
      if (now - stuck.alertedAt >= reminderMs) {
        stuck.alertedAt = now;
        await options.notify(`factory watch: still not updating (since ${since(stuck.since)}) — ${detail}. To fix: ${remedy}.`);
      }
    },
  };
}
