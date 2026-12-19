import { isAbsolute, join, resolve } from 'node:path';
import type { SlotName, WorkDir } from './workdir.js';

/**
 * The content formats of the `spec`, `sketches`, `signoff-plan` and `signoff-sketches` slots
 * (FACTORY_SPEC §4.5, §6). All are Markdown written by the harness: readable as they are by a person
 * and by an agent, and parsed back by the steps that consume them. Paths in a slot are relative to
 * the work directory, forward slashes.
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

// ---- spec ----

/** One file the plan creates or modifies. */
export interface SpecChange {
  path: string;
  intent: string;
}

/** What the `plan` step writes to the `spec` slot. */
export interface SpecDocument {
  /** The task id. */
  id: string;
  round: number;
  summary: string;
  design: string;
  changes: SpecChange[];
  implications: string;
  risks: string;
  alternatives: string;
  testing: string;
}

/** The `## ` sections of the `spec` slot, in order, with the field each holds. */
export const SPEC_SECTIONS = [
  ['Summary', 'summary'],
  ['Design', 'design'],
  ['Changes', 'changes'],
  ['Implications', 'implications'],
  ['Risks', 'risks'],
  ['Alternatives', 'alternatives'],
  ['Testing', 'testing'],
] as const;

/** The `## Changes` lines: `- \`<path>\` — <intent>`. */
export function changeLines(changes: readonly SpecChange[]): string {
  if (changes.length === 0) return '(none)';
  return changes.map((c) => `- \`${flat(c.path)}\` — ${flat(c.intent)}`).join('\n');
}

/**
 * Renders the `spec` slot:
 *
 * ```markdown
 * # Spec — FAC-12
 *
 * - Round: 1
 *
 * ## Summary
 * …
 * ## Design
 * …
 * ## Changes
 * - `src/a.ts` — <intent>
 * ## Implications
 * ## Risks
 * ## Alternatives
 * ## Testing
 * ```
 */
export function renderSpecSlot(doc: SpecDocument): string {
  const out = [`# Spec — ${doc.id}`, '', `- Round: ${doc.round}`];
  for (const [heading, field] of SPEC_SECTIONS) {
    const body = field === 'changes' ? changeLines(doc.changes) : doc[field].trim() || '(none)';
    out.push('', `## ${heading}`, body);
  }
  return `${out.join('\n')}\n`;
}

/**
 * One `## Changes` line read back: `- \`<path>\` — <intent>`, the dash also an en dash, a hyphen or
 * a colon, the bullet also `*`. Undefined when the line has no backquoted path or no intent.
 */
export function parseChangeLine(line: string): SpecChange | undefined {
  const match = /^[-*]\s+`([^`]+)`\s*(?:—|–|-|:)\s*(\S.*)$/.exec(line.trim());
  if (!match || match[1]!.trim() === '') return undefined;
  return { path: match[1]!.trim(), intent: match[2]!.trim() };
}

/** The non-empty lines of a `## Changes` body; none for `(none)` or an empty body. */
export function changeBodyLines(body: string): string[] {
  const text = body.trim();
  if (text === '' || text === '(none)') return [];
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
}

/** The `## Changes` lines read back; a line `parseChangeLine` cannot read is kept whole as the path. */
export function parseChangeLines(body: string): SpecChange[] {
  return changeBodyLines(body).map((line) => parseChangeLine(line) ?? { path: line.replace(/^[-*]\s+/, ''), intent: '' });
}

/**
 * The document of a `spec` slot: each section's text, the changes parsed back. Rendering it with
 * `renderSpecSlot` (same id and round) gives the text of a slot the harness wrote again.
 */
export function specDocumentOf(slot: SpecSlot, id: string, round: number): SpecDocument {
  const text = (heading: string): string => slot.sections.get(heading) ?? '';
  return {
    id,
    round,
    summary: text('Summary'),
    design: text('Design'),
    changes: parseChangeLines(text('Changes')),
    implications: text('Implications'),
    risks: text('Risks'),
    alternatives: text('Alternatives'),
    testing: text('Testing'),
  };
}

/** A `spec` slot read back: its round (absent for an attached document without one) and its `## ` sections by heading. */
export interface SpecSlot {
  round?: number;
  sections: Map<string, string>;
  /** The whole text. */
  text: string;
}

/** Parses a `spec` slot, or any attached Markdown document standing in for it. */
export function parseSpecSlot(text: string): SpecSlot {
  const normalised = text.replace(/\r\n/g, '\n');
  const round = Number(/^- Round: (\d+)\s*$/m.exec(normalised)?.[1]);
  const sections = new Map<string, string>();
  let heading: string | undefined;
  let body: string[] = [];
  const finish = (): void => {
    if (heading !== undefined) sections.set(heading, body.join('\n').trim());
  };
  for (const line of normalised.split('\n')) {
    const match = /^## (.+?)\s*$/.exec(line);
    if (match) {
      finish();
      heading = match[1]!;
      body = [];
    } else if (heading !== undefined) {
      body.push(line);
    }
  }
  finish();
  return { ...(Number.isInteger(round) && round >= 1 ? { round } : {}), sections, text: normalised };
}

/** The `spec` slot of a work directory, parsed; undefined when it is empty. */
export async function readSpecSlot(work: WorkDir): Promise<SpecSlot | undefined> {
  const text = await work.read('spec');
  return text === undefined ? undefined : parseSpecSlot(text);
}

/** The directory of the posted spec copies: `<work>/spec`. */
export function specDir(work: WorkDir): string {
  return join(work.path, 'spec');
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

// ---- signoff-plan, signoff-sketches ----

/** What a sign-off gate asks a person to approve. */
export type SignoffSubject = 'plan' | 'sketches' | 'intent';

/** The decision slot of each sign-off subject. */
export const SIGNOFF_SLOTS = { plan: 'signoff-plan', sketches: 'signoff-sketches', intent: 'signoff-intent' } as const satisfies Record<SignoffSubject, SlotName>;
export type SignoffSlotName = (typeof SIGNOFF_SLOTS)[SignoffSubject];

/** The content of a sign-off slot: a person's approval (FACTORY_SPEC §4.5). */
export interface SignoffRecord {
  subject: SignoffSubject;
  /** The round of the subject approved (the plan round, or the sketch round). */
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
 * Renders a sign-off slot:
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
 * A plan subject has `Subject: plan` and its `Round`, without the option lines; `Picture` is left
 * out for an `md` option.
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

/** Parses a sign-off slot; undefined when the text is not one. */
export function parseSignoffSlot(text: string): SignoffRecord | undefined {
  const normalised = text.replace(/\r\n/g, '\n');
  const quoteAt = normalised.indexOf('\n## Quote\n');
  const head = quoteAt < 0 ? normalised : normalised.slice(0, quoteAt);
  const quote = quoteAt < 0 ? '' : normalised.slice(quoteAt + '\n## Quote\n'.length).trim();
  const fields = new Map<string, string>();
  for (const match of head.matchAll(/^- ([A-Za-z]+): ?(.*)$/gm)) fields.set(match[1]!, match[2]!.trim());
  const subject = fields.get('Subject');
  if (subject !== 'sketches' && subject !== 'plan' && subject !== 'intent') return undefined;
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

/** A sign-off slot of a work directory, parsed; undefined when it is empty or unreadable. */
export async function readSignoffSlot(work: WorkDir, slot: SignoffSlotName): Promise<SignoffRecord | undefined> {
  const text = await work.read(slot);
  return text === undefined ? undefined : parseSignoffSlot(text);
}

/** The `[human]` criterion an approved sketch adds to the task (FACTORY_SPEC §4.5). */
export function approvedSketchCriterion(option: number, round: number): string {
  return `The result matches the approved sketch, option ${option} (round ${round})`;
}

// ---- intent ----

/** The longest intent, in characters: about one A4 page of prose (FAC-39). */
export const MAX_INTENT_CHARS = 3500;

/** The content of the `intent` slot: what to build and why, not how (FAC-39). */
export interface IntentSlot {
  round: number;
  /** `ideation`: written by the ideation step; `request`: a paraphrase or copy of the request by `judge`. */
  source: 'ideation' | 'request';
  body: string;
}

/** Renders the `intent` slot: `# Intent — <id>`, `- Round: k`, `- Source: ideation|request`, then the body. */
export function renderIntentSlot(id: string, slot: IntentSlot): string {
  return [`# Intent — ${flat(id)}`, '', `- Round: ${slot.round}`, `- Source: ${slot.source}`, '', slot.body.trim(), ''].join('\n');
}

/** Parses an `intent` slot; undefined when the text is not one. */
export function parseIntentSlot(text: string): IntentSlot | undefined {
  const match = /^# Intent[^\n]*\n\n- Round: (\d+)\n- Source: (ideation|request)\n\n([\s\S]*)$/.exec(text.replace(/\r\n/g, '\n'));
  if (match === null) return undefined;
  return { round: Number(match[1]), source: match[2] as IntentSlot['source'], body: match[3]!.trim() };
}

/** The `intent` slot of a work directory, parsed; undefined when it is empty or unreadable. */
export async function readIntentSlot(work: WorkDir): Promise<IntentSlot | undefined> {
  const text = await work.read('intent');
  return text === undefined ? undefined : parseIntentSlot(text);
}
