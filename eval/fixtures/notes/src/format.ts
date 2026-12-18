import type { Note } from './types.ts';

/** The widest a title column gets in a table; longer titles are cut with `…`. */
export const TITLE_WIDTH = 40;

/** `text` cut to `width` characters, the last one `…` when it was cut. */
export function truncate(text: string, width: number): string {
  if (width <= 0) return '';
  if (text.length <= width) return text;
  return width === 1 ? '…' : `${text.slice(0, width - 1)}…`;
}

/** `text` padded with spaces on the right to `width` characters. */
export function padRight(text: string, width: number): string {
  return text.length >= width ? text : text + ' '.repeat(width - text.length);
}

/** An ISO timestamp as `YYYY-MM-DD HH:MM` (UTC). */
export function shortDate(isoTime: string): string {
  const date = new Date(isoTime);
  if (Number.isNaN(date.getTime())) return isoTime;
  return date.toISOString().slice(0, 16).replace('T', ' ');
}

/** How long ago `isoTime` was, relative to `now` (epoch ms): `just now`, `5m ago`, `3h ago`, `2d ago`. */
export function relativeAge(isoTime: string, now: number): string {
  const ms = now - Date.parse(isoTime);
  if (Number.isNaN(ms) || ms < 60_000) return 'just now';
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

/** Tags as `#a #b`, or an empty string. */
export function formatTags(tags: readonly string[]): string {
  return tags.map((tag) => `#${tag}`).join(' ');
}

/**
 * A table of notes, one line per note, with a header line: id, created date, title (cut to
 * `TITLE_WIDTH`) and tags. An empty list is the line `No notes.`
 */
export function formatTable(notes: readonly Note[]): string {
  if (notes.length === 0) return 'No notes.';
  const idWidth = Math.max(2, ...notes.map((note) => note.id.length));
  const titleWidth = Math.min(TITLE_WIDTH, Math.max(5, ...notes.map((note) => note.title.length)));
  const header = [padRight('ID', idWidth), padRight('CREATED', 16), padRight('TITLE', titleWidth), 'TAGS'].join('  ');
  const rows = notes.map((note) =>
    [padRight(note.id, idWidth), shortDate(note.created), padRight(truncate(note.title, titleWidth), titleWidth), formatTags(note.tags)]
      .join('  ')
      .trimEnd(),
  );
  return [header.trimEnd(), ...rows].join('\n');
}

/** One note in full: title line, metadata lines, a blank line and the body (when there is one). */
export function formatNote(note: Note, now: number = Date.now()): string {
  const lines = [
    `${note.title} (${note.id})`,
    `created ${shortDate(note.created)} (${relativeAge(note.created, now)})`,
  ];
  if (note.updated !== note.created) lines.push(`updated ${shortDate(note.updated)} (${relativeAge(note.updated, now)})`);
  if (note.tags.length > 0) lines.push(`tags    ${formatTags(note.tags)}`);
  if (note.body.trim() !== '') lines.push('', note.body.trimEnd());
  return lines.join('\n');
}

/** The tag summary: `#tag  <count>` per line, or `No tags.` */
export function formatTagCounts(counts: readonly { tag: string; count: number }[]): string {
  if (counts.length === 0) return 'No tags.';
  const width = Math.max(...counts.map((c) => c.tag.length)) + 1;
  return counts.map((c) => `${padRight(`#${c.tag}`, width)}  ${c.count}`).join('\n');
}
