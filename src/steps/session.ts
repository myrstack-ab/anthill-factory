import { randomUUID } from 'node:crypto';
import { basename, resolve } from 'node:path';
import { dataBlock } from '../agents/prompt.js';
import { DEFAULT_CACHE_TTL, sessionStrategyOf, WARM_MINUTES, warmMinutesOf } from '../config.js';
import type { SessionStrategy } from '../config.js';
import type { RunContext } from '../types.js';
import { readSession, sessionRecord, writeSession } from '../work/sessions.js';
import type { SessionRecord, SessionStep } from '../work/sessions.js';

// How `plan` and `implement` get their context on a loop-back call (EVAL_SPEC.md A1, A4–A6).

/** At most this many entries (reads, then searches) in a notes block. */
export const NOTES_MAX_ENTRIES = 200;

/** What a call of `plan` or `implement` sends under the session strategy. */
export interface StepSession {
  /** The request's `session`; undefined for none. */
  session?: { id: string; resume: boolean };
  /** True when the call resumes the previous session with the step's follow-up prompt. */
  followup: boolean;
  /** The `{{notes}}` value of the step's prompt. */
  notes: string;
  /** A line for the task log, when the call fell back from `warm` to a new session. */
  log?: string;
}

/** The `<k>` of a record: `round <k>` for `plan`, `attempt <k>` for `implement` and `judge`. */
function callLabel(step: SessionStep, record: SessionRecord): string {
  return step === 'plan' ? `round ${record.round ?? 1}` : `attempt ${record.attempt ?? 1}`;
}

/**
 * The entries of a notes block: the call's reads and searches, then, under the line `Read by reader
 * agents:`, its readers' (SURVEY_SPEC.md §2.3); at most `NOTES_MAX_ENTRIES` entries in all, the rest
 * counted in a last line.
 */
export function notesEntries(record: Pick<SessionRecord, 'reads' | 'searches' | 'delegated'>): string[] {
  const own = [...record.reads, ...record.searches];
  const delegated = record.delegated === undefined ? [] : [...record.delegated.reads, ...record.delegated.searches];
  const keptOwn = own.slice(0, NOTES_MAX_ENTRIES);
  const keptDelegated = delegated.slice(0, NOTES_MAX_ENTRIES - keptOwn.length);
  const kept = [...keptOwn, ...(keptDelegated.length > 0 ? ['Read by reader agents:', ...keptDelegated] : [])];
  const left = own.length + delegated.length - keptOwn.length - keptDelegated.length;
  if (left > 0) kept.push(`… and ${left} more`);
  return kept;
}

/**
 * The notes block (EVAL_SPEC.md A6): the files the previous call read and the searches it ran, its
 * readers' under their own line (`notesEntries`), with the instruction to re-read only what the
 * findings or feedback touch.
 */
export function notesText(step: SessionStep, record: SessionRecord): string {
  const kept = notesEntries(record);
  if (step === 'judge') {
    // Read by `survey`: the judge's reads are a starting point, not a call of its own to continue.
    return [
      'The `judge` step examined these files and searches while it judged this task.',
      'Start from them; they are not a survey of what the change touches.',
      dataBlock('judge-reads', kept.length > 0 ? kept.join('\n') : '(none)'),
    ].join('\n');
  }
  return [
    `Your previous call (${step}, ${callLabel(step, record)}) already examined these files and searches.`,
    'Re-read one only when the findings or feedback concern it, or you need an exact detail you',
    'cannot reconstruct; do not survey the code again.',
    dataBlock('previous-reads', kept.length > 0 ? kept.join('\n') : '(none)'),
  ].join('\n');
}

/** What `chooseSession` decides from. */
export interface SessionChoice {
  strategy: SessionStrategy;
  step: SessionStep;
  /** The call carries findings or feedback. */
  loopBack: boolean;
  /** The step's session record. */
  record: SessionRecord | undefined;
  /** Whether the record may be resumed: `resumable`, same cwd, and for `implement` the same run. */
  usable: boolean;
  /** The current time; `auto` compares it with the record's `at`. Default now. */
  now?: Date;
  /** `auto`: the longest gap in minutes after which the session is resumed. Default that of `DEFAULT_CACHE_TTL`. */
  warmMinutes?: number;
  /** A new session id. Default a random UUID. */
  newId?: () => string;
}

/**
 * The session of one call under a strategy (EVAL_SPEC.md A1).
 *
 * - `cold`: no session, `None.` notes.
 * - `notes`: no session; a loop-back with a record gets the notes block.
 * - `warm`: a loop-back with a usable record resumes it with the follow-up prompt; every other
 *   call starts a new named session with the full prompt, so a later loop-back can resume it. A
 *   loop-back without a usable record logs `<step>: warm session unavailable, started cold`.
 * - `auto`: every call runs in a named session. A loop-back resumes a usable record that ended
 *   less than `warmMinutes` ago; otherwise it starts a new session with the full prompt and the
 *   notes block (when there is a record), logging `<step>: previous session idle <n> min, started
 *   fresh with notes` for a record past the window, or `<step>: warm session unavailable, started
 *   fresh with notes` when there is no usable record.
 */
export function chooseSession(choice: SessionChoice): StepSession {
  const { strategy, step, loopBack, record, usable } = choice;
  const none = 'None.';
  const fresh = (): { id: string; resume: false } => ({ id: (choice.newId ?? randomUUID)(), resume: false });
  switch (strategy) {
    case 'cold':
      return { followup: false, notes: none };
    case 'notes':
      return { followup: false, notes: loopBack && record !== undefined ? notesText(step, record) : none };
    case 'warm':
      if (loopBack && record !== undefined && usable) return { session: { id: record.id, resume: true }, followup: true, notes: none };
      return { session: fresh(), followup: false, notes: none, ...(loopBack ? { log: `${step}: warm session unavailable, started cold` } : {}) };
    case 'auto': {
      if (!loopBack) return { session: fresh(), followup: false, notes: none };
      const notes = record !== undefined ? notesText(step, record) : none;
      if (record === undefined || !usable) {
        return { session: fresh(), followup: false, notes, log: `${step}: warm session unavailable, started fresh with notes` };
      }
      const idleMinutes = Math.max(0, ((choice.now ?? new Date()).getTime() - Date.parse(record.at)) / 60_000);
      if (idleMinutes < (choice.warmMinutes ?? WARM_MINUTES[DEFAULT_CACHE_TTL].default)) return { session: { id: record.id, resume: true }, followup: true, notes: none };
      return { session: fresh(), followup: false, notes, log: `${step}: previous session idle ${Math.floor(idleMinutes)} min, started fresh with notes` };
    }
  }
}

/** True when two paths name the same place. */
export function samePath(a: string, b: string): boolean {
  return resolve(a) === resolve(b);
}

/** The run's number: the run directory's `n`, or its directory name. */
export function runNumber(ctx: RunContext): number {
  const n = (ctx.run as { n?: unknown }).n;
  return typeof n === 'number' ? n : Number(basename(ctx.run.path));
}

/**
 * The session of a `plan` or `implement` call in this run: reads the step's record and applies
 * the factory's strategy at time `now`. `usable` decides, besides `resumable`, whether the record
 * may be resumed. Appends the strategy's log line to the task log.
 */
export async function stepSession(
  ctx: RunContext,
  step: SessionStep,
  loopBack: boolean,
  usable: (record: SessionRecord) => boolean,
  now: Date = new Date(),
): Promise<StepSession> {
  const record = ctx.work === undefined ? undefined : await readSession(ctx.work, step);
  const chosen = chooseSession({
    strategy: sessionStrategyOf(ctx.factory),
    step,
    loopBack,
    record,
    usable: record !== undefined && record.resumable === true && usable(record),
    now,
    warmMinutes: warmMinutesOf(ctx.factory),
  });
  if (chosen.log !== undefined && ctx.task !== undefined) ctx.task = await ctx.tasks.appendLog(ctx.task.id, chosen.log);
  return chosen;
}

/**
 * Writes the step's session record after an `ok` call; nothing without a work directory or a
 * reported session id. The record is `resumable` when the call ran in a named session and the SDK
 * reported that session's id (a schema retry that fell back to an unnamed session reports another).
 */
export async function recordSession(
  ctx: RunContext,
  step: SessionStep,
  call: Parameters<typeof sessionRecord>[0],
  where: { cwd: string; round?: number; attempt?: number; session: StepSession['session'] },
  at: Date = new Date(),
): Promise<void> {
  if (ctx.work === undefined) return;
  const { session, ...rest } = where;
  const resumable = session !== undefined && call.sessionId === session.id;
  const record = sessionRecord(call, { ...rest, run: runNumber(ctx), resumable }, at);
  if (record !== undefined) await writeSession(ctx.work, step, record);
}
