import type { PrReviewGitHub } from '../../src/pr-review/gate.js';
import type { PullRequestChanges } from '../../src/git/github.js';

export const DOCS = [{ path: 'README.md' }];

export function fakeReview(files = DOCS, overrides: Partial<PullRequestChanges> = {}, approve = { exitCode: 0, output: '', timedOut: false }) {
  const calls: string[] = [];
  const gh: PrReviewGitHub = {
    async read() {
      calls.push('read');
      return { number: 7, url: 'https://github.com/o/r/pull/7', state: 'OPEN', draft: false, headSha: 'abc', changedFiles: files.length, body: '## Acceptance test\n\nVerdict: pass\n', files, ...overrides };
    },
    async approve() {
      calls.push('approve');
      return approve;
    },
    async merge(_r, _n, sha) {
      calls.push(`merge ${sha}`);
      return { exitCode: 0, output: '', timedOut: false };
    },
  };
  return { gh, calls };
}
