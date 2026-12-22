import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { POST_MESSAGE_URL, createNotifier } from '../../src/watch/notify.js';
import type { FetchFn } from '../../src/watch/notify.js';

interface Post {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

function fakeFetch(answer: () => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>): { fetch: FetchFn; posts: Post[] } {
  const posts: Post[] = [];
  return {
    posts,
    fetch: async (url, init) => {
      posts.push({ url, method: init.method, headers: init.headers, body: JSON.parse(init.body) as Record<string, unknown> });
      return answer();
    },
  };
}

const okAnswer = async (): Promise<{ ok: boolean; status: number; json(): Promise<unknown> }> => ({
  ok: true,
  status: 200,
  json: async () => ({ ok: true }),
});

describe('watch notification (WATCH_SPEC §6)', () => {
  it('posts nothing without a channel or without a token', async () => {
    const f = fakeFetch(okAnswer);
    const logs: string[] = [];
    await createNotifier({ token: 'xoxb-1', fetch: f.fetch, log: (l) => logs.push(l) }).notify('updated');
    await createNotifier({ channel: 'C0CSXFQ7BPG', fetch: f.fetch, log: (l) => logs.push(l) }).notify('updated');
    await createNotifier({ channel: 'C0CSXFQ7BPG', token: '  ', fetch: f.fetch, log: (l) => logs.push(l) }).notify('updated');
    assert.deepEqual(f.posts, []);
    assert.deepEqual(logs, []);
  });

  it('posts chat.postMessage to the channel with the bot token', async () => {
    const f = fakeFetch(okAnswer);
    const logs: string[] = [];
    await createNotifier({ channel: 'C0CSXFQ7BPG', token: 'xoxb-1', fetch: f.fetch, log: (l) => logs.push(l) }).notify(
      'factory watch: updated abc1234 → def5678',
    );
    assert.equal(f.posts.length, 1);
    const post = f.posts[0]!;
    assert.equal(post.url, POST_MESSAGE_URL);
    assert.equal(POST_MESSAGE_URL, 'https://slack.com/api/chat.postMessage');
    assert.equal(post.method, 'POST');
    assert.equal(post.headers['Authorization'], 'Bearer xoxb-1');
    assert.equal(post.body['channel'], 'C0CSXFQ7BPG');
    assert.ok(String(post.body['text']).includes('updated abc1234 → def5678'), String(post.body['text']));
    assert.deepEqual(logs, []);
  });

  it('keeps a link clickable only when it matches a link prefix (FAC-55)', async () => {
    const url = 'https://slack.com/archives/C1/p1700000000000100';
    const f = fakeFetch(okAnswer);
    await createNotifier({ channel: 'C0CSXFQ7BPG', token: 'xoxb-1', fetch: f.fetch, linkPrefixes: ['https://slack.com/archives/'], log: () => {} }).notify(`see ${url}`);
    await createNotifier({ channel: 'C0CSXFQ7BPG', token: 'xoxb-1', fetch: f.fetch, log: () => {} }).notify(`see ${url}`);
    assert.ok(String(f.posts[0]!.body['text']).includes(`<${url}>`), String(f.posts[0]!.body['text']));
    assert.ok(!String(f.posts[1]!.body['text']).includes(`<${url}>`));
  });

  it('a failed post is logged and ignored: HTTP error, ok:false, or a thrown fetch', async () => {
    const logs: string[] = [];
    const answers = [
      async () => ({ ok: false, status: 500, json: async () => ({}) }),
      async () => ({ ok: true, status: 200, json: async () => ({ ok: false, error: 'channel_not_found' }) }),
      async (): Promise<never> => {
        throw new Error('network down');
      },
    ];
    for (const answer of answers) {
      const f = fakeFetch(answer);
      await createNotifier({ channel: 'C1', token: 't', fetch: f.fetch, log: (l) => logs.push(l) }).notify('x');
    }
    assert.equal(logs.length, 3, logs.join('\n'));
    assert.ok(logs[0]!.includes('HTTP 500'));
    assert.ok(logs[1]!.includes('channel_not_found'));
    assert.ok(logs[2]!.includes('network down'));
  });
});
