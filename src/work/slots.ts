import { isAbsolute, join, resolve } from 'node:path';
import type { WorkDir } from './workdir.js';

/**
 * The content formats of the `sketches` and `signoff` slots (ROUTE_SPEC §3–§5). Both are Markdown
 * written by the harness: readable as they are by a person and by an agent, and parsed back by
 * the steps that consume them. Paths in a slot are relative to the work directory, forward slashes.
 */

/** The directory of a sketch round: `<work>/sketches/round-<k>`. */
export function roundDir(work: WorkDir, round: number): string {
  return join(work.path, 'sketches', `round-${round}`);
}

/** A path as written in a slot: relative to the work directory, forward slashes. */
export function slotPath(work: WorkDir, file: string): string {
  const base = work.path.replace(/\\/g, '/').replace(/\/+$/, '');
  const full = file.replace(/\\/g, '/');
  return full.startsWith(`${base}/`) ? full.slice(base.length + 1) : full;
}

/** The absolute path of a path written in a slot. */
export function slotFile(work: WorkDir, path: string): string {
  return isAbsolute(path) ? path : resolve(work.path, path);
}

// ---- sketches ----

/** One option of a sketch round. */
export interface SketchOption {
  n: number;
  title: string;
  summary: string;
  /** The option's source file, relative to the work directory (`sketches/round-<k>/<n>.<ext>`). */
  source: string;
  /** The rendered picture (`sketches/round-<k>/<n>.png`); absent for an `md` option. */
  picture?: string;
}

/** The content of the `sketches` slot. */
export interface SketchesSlot {
  round: number;
  /** The plan field the round was made for. */
  plan: 'single' | 'options';
  options: SketchOption[];
}

function flat(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * Renders the `sketches` slot:
 *
 * ```markdown
 * # Sketches
 *
 * - Round: 2
 * - Plan: options
 *
 * ## Option 1: <title>
 * - Summary: <summary>
 * - Source: sketches/round-2/1.html
 * - Picture: sketches/round-2/1.png
 * ```
 *
 * An `md` option has `- Picture: none` (it is posted as text).
 */
export function renderSketchesSlot(slot: SketchesSlot): string {
  const out = ['# Sketches', '', `- Round: ${slot.round}`, `- Plan: ${slot.plan}`];
  for (const option of slot.options) {
    out.push(
      '',
      `## Option ${option.n}: ${flat(option.title)}`,
      `- Summary: ${flat(option.summary)}`,
      `- Source: ${option.source}`,
      `- Picture: ${option.picture ?? 'none'}`,
    );
  }
  return `${out.join('\n')}\n`;
}

/** Parses the `sketches` slot; undefined when the text is not one. */
export function parseSketchesSlot(text: string): SketchesSlot | undefined {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const round = Number(/^- Round: (\d+)\s*$/m.exec(text)?.[1]);
  const plan = /^- Plan: (single|options)\s*$/m.exec(text)?.[1] as SketchesSlot['plan'] | undefined;
  if (!Number.isInteger(round) || round < 1 || plan === undefined) return undefined;
  const options: SketchOption[] = [];
  let current: Partial<SketchOption> | undefined;
  const finish = (): void => {
    if (current?.n !== undefined && current.source !== undefined) {
      options.push({
        n: current.n,
        title: current.title ?? '',
        summary: current.summary ?? '',
        source: current.source,
        ...(current.picture !== undefined ? { picture: current.picture } : {}),
      });
    }
  };
  for (const line of lines) {
    const heading = /^## Option (\d+): ?(.*)$/.exec(line);
    if (heading) {
      finish();
      current = { n: Number(heading[1]), title: heading[2]!.trim() };
      continue;
    }
    if (current === undefined) continue;
    const field = /^- (Summary|Source|Picture): ?(.*)$/.exec(line);
    if (!field) continue;
    const value = field[2]!.trim();
    if (field[1] === 'Summary') current.summary = value;
    else if (field[1] === 'Source') current.source = value;
    else if (value !== '' && value !== 'none') current.picture = value;
  }
  finish();
  return { round, plan, options };
}

/** The `sketches` slot of a work directory, parsed; undefined when it is empty or unreadable. */
export async function readSketchesSlot(work: WorkDir): Promise<SketchesSlot | undefined> {
  const text = await work.read('sketches');
  return text === undefined ? undefined : parseSketchesSlot(text);
}

// ---- signoff ----

/** The content of the `signoff` slot: a person's approval (ROUTE_SPEC §5). */
export interface SignoffRecord {
  subject: 'sketches' | 'plan';
  /** The sketch round approved; sketches only. */
  round?: number;
  /** The chosen option; sketches only. */
  option?: number;
  /** The chosen option's title; sketches only. */
  title?: string;
  /** The chosen option's source file, relative to the work directory; sketches only. */
  source?: string;
  /** The chosen option's picture, relative to the work directory; sketches with a picture only. */
  picture?: string;
  /** The Slack user id of the person who approved. */
  by: string;
  /** When they approved, ISO 8601 (from the ts of their message). */
  when: string;
  /** Link to their message. */
  link: string;
  /** Their message, quoted. */
  quote: string;
}

/**
 * Renders the `signoff` slot:
 *
 * ```markdown
 * # Sign-off
 *
 * - Subject: sketches
 * - Round: 2
 * - Option: 1
 * - Title: <title>
 * - Source: sketches/round-2/1.html
 * - Picture: sketches/round-2/1.png
 * - By: U0123ABCD
 * - When: 2026-12-16T10:02:11Z
 * - Link: https://slack.com/archives/C…/p…
 *
 * ## Quote
 * <the message>
 * ```
 *
 * The sketch lines are left out for a plan subject, `Picture` for an `md` option.
 */
export function renderSignoffSlot(record: SignoffRecord): string {
  const out = ['# Sign-off', '', `- Subject: ${record.subject}`];
  if (record.round !== undefined) out.push(`- Round: ${record.round}`);
  if (record.option !== undefined) out.push(`- Option: ${record.option}`);
  if (record.title !== undefined) out.push(`- Title: ${flat(record.title)}`);
  if (record.source !== undefined) out.push(`- Source: ${record.source}`);
  if (record.picture !== undefined) out.push(`- Picture: ${record.picture}`);
  out.push(`- By: ${flat(record.by)}`, `- When: ${record.when}`, `- Link: ${record.link}`, '', '## Quote', record.quote.trim(), '');
  return out.join('\n');
}

/** Parses the `signoff` slot; undefined when the text is not one. */
export function parseSignoffSlot(text: string): SignoffRecord | undefined {
  const normalised = text.replace(/\r\n/g, '\n');
  const quoteAt = normalised.indexOf('\n## Quote\n');
  const head = quoteAt < 0 ? normalised : normalised.slice(0, quoteAt);
  const quote = quoteAt < 0 ? '' : normalised.slice(quoteAt + '\n## Quote\n'.length).trim();
  const fields = new Map<string, string>();
  for (const match of head.matchAll(/^- ([A-Za-z]+): ?(.*)$/gm)) fields.set(match[1]!, match[2]!.trim());
  const subject = fields.get('Subject');
  if (subject !== 'sketches' && subject !== 'plan') return undefined;
  const number = (key: string): number | undefined => {
    const value = Number(fields.get(key));
    return fields.has(key) && Number.isInteger(value) ? value : undefined;
  };
  const round = number('Round');
  const option = number('Option');
  const title = fields.get('Title');
  const source = fields.get('Source');
  const picture = fields.get('Picture');
  return {
    subject,
    ...(round !== undefined ? { round } : {}),
    ...(option !== undefined ? { option } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(source !== undefined ? { source } : {}),
    ...(picture !== undefined ? { picture } : {}),
    by: fields.get('By') ?? '',
    when: fields.get('When') ?? '',
    link: fields.get('Link') ?? '',
    quote,
  };
}

/** The `signoff` slot of a work directory, parsed; undefined when it is empty or unreadable. */
export async function readSignoffSlot(work: WorkDir): Promise<SignoffRecord | undefined> {
  const text = await work.read('signoff');
  return text === undefined ? undefined : parseSignoffSlot(text);
}

/** The `[human]` criterion an approved sketch adds to the task (ROUTE_SPEC §5). */
export function approvedSketchCriterion(option: number, round: number): string {
  return `The result matches the approved sketch, option ${option} (round ${round})`;
}
