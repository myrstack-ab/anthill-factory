import { NotesError } from './types.ts';

/** The longest tag accepted. */
export const MAX_TAG_LENGTH = 32;

/**
 * Normalises a tag: trimmed, lower case, a leading `#` dropped. Throws a `NotesError` for an
 * empty tag, one longer than `MAX_TAG_LENGTH`, or one with characters other than letters, digits,
 * `-` and `_`.
 */
export function normaliseTag(raw: string): string {
  const tag = raw.trim().replace(/^#/, '').toLowerCase();
  if (tag === '') throw new NotesError('invalid', 'a tag cannot be empty');
  if (tag.length > MAX_TAG_LENGTH) throw new NotesError('invalid', `tag "${tag}" is longer than ${MAX_TAG_LENGTH} characters`);
  if (!/^[a-z0-9_-]+$/.test(tag)) throw new NotesError('invalid', `tag "${tag}" may hold only letters, digits, - and _`);
  return tag;
}

/** Splits a comma-separated tag list (`a, b,#c`) into normalised tags, duplicates removed, order kept. */
export function parseTagList(text: string): string[] {
  const tags: string[] = [];
  for (const part of text.split(',')) {
    if (part.trim() === '') continue;
    const tag = normaliseTag(part);
    if (!tags.includes(tag)) tags.push(tag);
  }
  return tags;
}

/** `tags` with `added` appended and `removed` taken out; duplicates removed, order kept. */
export function mergeTags(tags: readonly string[], added: readonly string[], removed: readonly string[] = []): string[] {
  const out: string[] = [];
  for (const tag of [...tags, ...added]) {
    if (!removed.includes(tag) && !out.includes(tag)) out.push(tag);
  }
  return out;
}
