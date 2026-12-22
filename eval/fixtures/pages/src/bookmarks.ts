export interface Bookmark {
  title: string;
  url: string;
}

export const BOOKMARKS: readonly Bookmark[] = [
  { title: 'Node.js documentation', url: 'https://nodejs.org/docs' },
  { title: 'MDN Web Docs', url: 'https://developer.mozilla.org' },
  { title: 'TypeScript handbook', url: 'https://www.typescriptlang.org/docs' },
  { title: 'Node release schedule', url: 'https://nodejs.org/en/about/previous-releases' },
];

export function listBookmarks(): Bookmark[] {
  return [...BOOKMARKS];
}
