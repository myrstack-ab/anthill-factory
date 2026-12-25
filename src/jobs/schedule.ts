/**
 * Schedules of scheduled jobs (FAC-71, spec §17): the shortcuts `hourly`, `daily`, `weekly` (and
 * `@hourly`, `@daily`, `@weekly`) or a standard 5-field cron expression. All times are UTC.
 */

export interface Schedule {
  minutes: ReadonlySet<number>;
  hours: ReadonlySet<number>;
  /** Days of the month 1-31. */
  days: ReadonlySet<number>;
  /** Months 1-12. */
  months: ReadonlySet<number>;
  /** Days of the week 0-6, 0 is Sunday. */
  weekdays: ReadonlySet<number>;
  /** The day-of-month field was not `*`. */
  daysRestricted: boolean;
  /** The day-of-week field was not `*`. */
  weekdaysRestricted: boolean;
}

const SHORTCUTS: Record<string, string> = {
  hourly: '0 * * * *',
  daily: '0 0 * * *',
  weekly: '0 0 * * 0',
  '@hourly': '0 * * * *',
  '@daily': '0 0 * * *',
  '@weekly': '0 0 * * 0',
};

/** How far `parseSchedule` looks for a first run before it calls a schedule impossible. */
const HORIZON_YEARS = 5;

const NUMBER = /^\d+$/;

function parseField(text: string, name: string, min: number, max: number): Set<number> {
  const values = new Set<number>();
  if (text === '') throw new Error(`empty ${name} field`);
  for (const part of text.split(',')) {
    if (part === '') throw new Error(`empty item in the ${name} field`);
    const [range, step, extra] = part.split('/');
    if (extra !== undefined) throw new Error(`bad step in the ${name} field: ${part}`);
    let stepValue = 1;
    if (step !== undefined) {
      if (!NUMBER.test(step) || Number(step) < 1) throw new Error(`bad step in the ${name} field: ${part}`);
      stepValue = Number(step);
    }
    let from: number;
    let to: number;
    if (range === '*') {
      from = min;
      to = max;
    } else {
      const bounds = (range ?? '').split('-');
      if (bounds.length > 2 || bounds.some((b) => !NUMBER.test(b))) throw new Error(`bad value in the ${name} field: ${part}`);
      from = Number(bounds[0]);
      to = bounds.length === 2 ? Number(bounds[1]) : step !== undefined ? max : from;
      if (from < min || to > max) throw new Error(`${name} value out of range ${min}-${max}: ${part}`);
      if (from > to) throw new Error(`descending range in the ${name} field: ${part}`);
    }
    for (let v = from; v <= to; v += stepValue) values.add(v);
  }
  return values;
}

/** Parses a shortcut or a 5-field cron expression; throws an `Error` with the reason. */
export function parseSchedule(text: string): Schedule {
  const trimmed = text.trim();
  if (trimmed === '') throw new Error('the schedule is empty');
  const expression = SHORTCUTS[trimmed.toLowerCase()] ?? trimmed;
  const fields = expression.split(/\s+/);
  if (fields.length !== 5) throw new Error(`expected hourly, daily, weekly or 5 cron fields, got ${fields.length} field(s): ${trimmed}`);
  const [minute, hour, day, month, weekday] = fields as [string, string, string, string, string];
  const weekdays = parseField(weekday, 'day-of-week', 0, 7);
  if (weekdays.delete(7)) weekdays.add(0);
  const schedule: Schedule = {
    minutes: parseField(minute, 'minute', 0, 59),
    hours: parseField(hour, 'hour', 0, 23),
    days: parseField(day, 'day-of-month', 1, 31),
    months: parseField(month, 'month', 1, 12),
    weekdays,
    daysRestricted: day !== '*',
    weekdaysRestricted: weekday !== '*',
  };
  // A schedule that never fires (0 0 30 2 *) is a mistake.
  if (firstRun(schedule, new Date(Date.UTC(2024, 0, 1)), HORIZON_YEARS) === undefined) throw new Error(`the schedule never fires: ${trimmed}`);
  return schedule;
}

function dayMatches(schedule: Schedule, date: Date): boolean {
  const inMonth = schedule.days.has(date.getUTCDate());
  const inWeek = schedule.weekdays.has(date.getUTCDay());
  if (schedule.daysRestricted && schedule.weekdaysRestricted) return inMonth || inWeek;
  return inMonth && inWeek;
}

function firstRun(schedule: Schedule, after: Date, years: number): Date | undefined {
  const limit = Date.UTC(after.getUTCFullYear() + years, after.getUTCMonth(), after.getUTCDate());
  const t = new Date(after.getTime());
  t.setUTCSeconds(0, 0);
  t.setUTCMinutes(t.getUTCMinutes() + 1);
  while (t.getTime() <= limit) {
    if (!schedule.months.has(t.getUTCMonth() + 1)) {
      t.setUTCMonth(t.getUTCMonth() + 1, 1);
      t.setUTCHours(0, 0, 0, 0);
    } else if (!dayMatches(schedule, t)) {
      t.setUTCDate(t.getUTCDate() + 1);
      t.setUTCHours(0, 0, 0, 0);
    } else if (!schedule.hours.has(t.getUTCHours())) {
      t.setUTCHours(t.getUTCHours() + 1, 0, 0, 0);
    } else if (!schedule.minutes.has(t.getUTCMinutes())) {
      t.setUTCMinutes(t.getUTCMinutes() + 1, 0, 0);
    } else {
      return t;
    }
  }
  return undefined;
}

/** The first matching minute strictly after `after` (UTC). */
export function nextRun(schedule: Schedule, after: Date): Date {
  const next = firstRun(schedule, after, HORIZON_YEARS);
  if (next === undefined) throw new Error('the schedule has no run within 5 years');
  return next;
}
