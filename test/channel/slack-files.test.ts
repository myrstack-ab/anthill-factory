import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import type { ChannelFile, ThreadRef } from '../../src/channel/channel.js';
import { clockTs, createSlackChannel, DEFAULT_SHARE_LOOKUP, neutraliseSlackText, REPLIES_PAGE_SIZE } from '../../src/channel/slack.js';
import type { ShareLookup, SlackWebApi } from '../../src/channel/slack.js';

// The Web API client is always the fake below: no test opens a connection or calls Slack.

const THREAD: ThreadRef = { channel: 'C0123ABCD', threadTs: '1734251000.001200' };

/** Fast share lookups so the retry loop takes milliseconds. */
const FAST: ShareLookup = { attempts: 4, intervalMs: 1 };

interface FakeMessage {
  ts?: string;
  user?: string;
  bot_id?: string;
  text?: string;
  files?: { id?: string }[];
}

interface UploadCall {
  channel_id?: string;
  thread_ts?: string;
  initial_comment?: string;
  file_uploads?: { file: string; filename: string; title: string }[];
}

interface FakeSlackOptions {
  /** What `files.uploadV2` answers. Default one completion reporting file `F1`. */
  uploadResult?: unknown;
  /**
   * The thread as Slack pages it at scan `scan` (0-based; a scan is a run of
   * `conversations.replies` calls starting without a cursor). Default: no files anywhere.
   */
  threadAt?: (scan: number) => FakeMessage[][];
  /** The ts `chat.postMessage` answers; default none. */
  postTs?: string;
}

interface FakeSlack {
  client: SlackWebApi;
  uploads: UploadCall[];
  /** Every `conversations.replies` call, in order. */
  replies: { channel: string; ts: string; limit?: number; cursor?: string }[];
  /** How many scans (calls without a cursor) were made. */
  scans(): number;
  posted: { channel: string; thread_ts?: string; text?: string }[];
}

/** `files.uploadV2`'s result for the given file ids: one `completeUploadExternal` response. */
function uploaded(...ids: string[]): unknown {
  return { ok: true, files: [{ ok: true, files: ids.map((id) => ({ id, title: id })) }] };
}

function fakeSlack(options: FakeSlackOptions = {}): FakeSlack {
  const uploads: UploadCall[] = [];
  const replies: FakeSlack['replies'] = [];
  const posted: FakeSlack['posted'] = [];
  const threadAt = options.threadAt ?? (() => [[]]);
  let scan = -1;

  const client = {
    auth: {
      async test() {
        return { ok: true, user_id: 'U0FACTORY', bot_id: 'B0FACTORY' };
      },
    },
    conversations: {
      async replies(args: { channel: string; ts: string; limit?: number; cursor?: string }) {
        replies.push({ ...args });
        if (args.cursor === undefined) scan += 1;
        const pages = threadAt(scan);
        const index = args.cursor === undefined ? 0 : Number(args.cursor.slice('cursor-'.length));
        const next = index + 1 < pages.length ? `cursor-${index + 1}` : '';
        return { ok: true, messages: pages[index] ?? [], has_more: next !== '', response_metadata: { next_cursor: next } };
      },
    },
    chat: {
      async postMessage(args: { channel: string; thread_ts?: string; text?: string }) {
        posted.push({ ...args });
        return options.postTs === undefined ? { ok: true } : { ok: true, ts: options.postTs };
      },
    },
    reactions: {
      async add() {
        return { ok: true };
      },
      async remove() {
        return { ok: true };
      },
    },
    files: {
      async uploadV2(args: UploadCall) {
        uploads.push(structuredClone(args));
        return options.uploadResult ?? uploaded('F1');
      },
    },
  };

  return { client: client as unknown as SlackWebApi, uploads, replies, scans: () => scan + 1, posted };
}

const FILES: ChannelFile[] = [
  { path: '/work/FAC-1/sketch/round-1/1.png', title: 'Option 1: Empty state with button' },
  { path: '/work/FAC-1/sketch/round-1/2.png', title: 'Option 2: Illustration' },
];

const HUMAN: FakeMessage = { ts: '1734251000.001200', user: 'U1', text: 'Add a call to action.' };
const SHARE: FakeMessage = { ts: '1734251100.000100', bot_id: 'B0FACTORY', text: 'sketches', files: [{ id: 'F1' }] };

/** A Slack ts as an integer count of microseconds, for exact ordering. */
function micros(ts: string): bigint {
  assert.match(ts, /^\d+\.\d{6}$/);
  return BigInt(ts.replace('.', ''));
}

describe('Slack channel — post resolves with the message ts (spec §8)', () => {
  it('the ts chat.postMessage returns', async () => {
    const slack = fakeSlack({ postTs: '1734251200.000300' });
    assert.deepEqual(await createSlackChannel(slack.client).post(THREAD, 'hello'), { ts: '1734251200.000300' });
  });

  it('the local clock taken before the call, as a Slack ts, when Slack returns none', async () => {
    const slack = fakeSlack();
    const before = clockTs();
    const { ts } = await createSlackChannel(slack.client).post(THREAD, 'hello');
    const after = clockTs();
    assert.ok(micros(ts) >= micros(before) && micros(ts) <= micros(after), `${before} <= ${ts} <= ${after}`);
  });
});

describe('clockTs — the local clock as a Slack ts', () => {
  it('seconds, a dot and six digits of microseconds', () => {
    assert.equal(clockTs(1734251000123), '1734251000.123000');
    assert.equal(clockTs(1734251000005), '1734251000.005000');
    assert.equal(clockTs(1734251000000), '1734251000.000000');
  });
});

describe('Slack channel — postFiles uploads the files into the thread (spec §8)', () => {
  it('calls files.uploadV2 with the channel, the thread, the neutralised text as the initial comment and every file', async () => {
    const slack = fakeSlack({ threadAt: () => [[HUMAN, SHARE]] });
    await createSlackChannel(slack.client, { shareLookup: FAST }).postFiles(THREAD, 'FAC-1: sketches <!channel> R&D', FILES);
    assert.equal(slack.uploads.length, 1);
    assert.deepEqual(slack.uploads[0], {
      channel_id: THREAD.channel,
      thread_ts: THREAD.threadTs,
      initial_comment: 'FAC-1: sketches &lt;!channel&gt; R&amp;D',
      file_uploads: [
        { file: '/work/FAC-1/sketch/round-1/1.png', filename: '1.png', title: 'Option 1: Empty state with button' },
        { file: '/work/FAC-1/sketch/round-1/2.png', filename: '2.png', title: 'Option 2: Illustration' },
      ],
    });
    assert.equal(slack.posted.length, 0, 'text and files go as one message, not a separate post');
  });

  it('a link of a configured prefix stays clickable in the initial comment', async () => {
    const prefix = 'https://github.com/owner/fake/pull/';
    const text = 'FAC-1: see https://github.com/owner/fake/pull/34';
    const slack = fakeSlack({ threadAt: () => [[SHARE]] });
    await createSlackChannel(slack.client, { linkPrefixes: [prefix], shareLookup: FAST }).postFiles(THREAD, text, FILES);
    assert.equal(slack.uploads[0]?.initial_comment, neutraliseSlackText(text, [prefix]));
    assert.ok(slack.uploads[0]?.initial_comment?.includes('<https://github.com/owner/fake/pull/34>'));
  });

  it('without files it is post: chat.postMessage, no upload', async () => {
    const slack = fakeSlack({ postTs: '1734251200.000300' });
    const result = await createSlackChannel(slack.client, { shareLookup: FAST }).postFiles(THREAD, 'no pictures', []);
    assert.deepEqual(result, { ts: '1734251200.000300' });
    assert.equal(slack.uploads.length, 0);
    assert.equal(slack.posted.length, 1);
    assert.equal(slack.posted[0]?.text, 'no pictures');
  });

  it('the mentions of the options stay live in the initial comment (FACTORY_SPEC §4.5 sign-off)', async () => {
    const slack = fakeSlack({ threadAt: () => [[HUMAN, SHARE]] });
    await createSlackChannel(slack.client, { shareLookup: FAST }).postFiles(THREAD, '<@U0REQ1> FAC-1: sketches <@U0OTHER>', FILES, { mentions: ['U0REQ1'] });
    assert.equal(slack.uploads[0]?.initial_comment, '<@U0REQ1> FAC-1: sketches &lt;@U0OTHER&gt;');
  });

  it('without files, the mentions stay live in the plain post', async () => {
    const slack = fakeSlack({ postTs: '1734251200.000300' });
    await createSlackChannel(slack.client, { shareLookup: FAST }).postFiles(THREAD, '<@U0REQ1> plan', [], { mentions: ['U0REQ1'] });
    assert.equal(slack.posted[0]?.text, '<@U0REQ1> plan');
  });

  it('the default share lookup is ten scans one second apart', () => {
    assert.deepEqual(DEFAULT_SHARE_LOOKUP, { attempts: 10, intervalMs: 1000 });
  });
});

describe('Slack channel — postFiles resolves with the ts of the message the upload became (spec §8)', () => {
  it('the thread message whose files include an uploaded id, found on the first scan', async () => {
    const slack = fakeSlack({ threadAt: () => [[HUMAN, SHARE]] });
    const result = await createSlackChannel(slack.client, { shareLookup: FAST }).postFiles(THREAD, 'sketches', FILES);
    assert.deepEqual(result, { ts: SHARE.ts });
    assert.equal(slack.scans(), 1);
    for (const call of slack.replies) {
      assert.equal(call.channel, THREAD.channel);
      assert.equal(call.ts, THREAD.threadTs);
      assert.equal(call.limit, REPLIES_PAGE_SIZE);
    }
  });

  it('matches any of the uploaded ids, by any author, and ignores messages carrying other files', async () => {
    const other: FakeMessage = { ts: '1734251300.000000', user: 'U2', files: [{ id: 'F9' }] };
    const byPerson: FakeMessage = { ts: '1734251150.000000', user: 'U1', files: [{ id: 'F9' }, { id: 'F2' }] };
    const slack = fakeSlack({ uploadResult: uploaded('F1', 'F2'), threadAt: () => [[HUMAN, byPerson, other]] });
    const result = await createSlackChannel(slack.client, { shareLookup: FAST }).postFiles(THREAD, 'sketches', FILES);
    assert.deepEqual(result, { ts: byPerson.ts });
  });

  it('ids from every completion of the upload result count', async () => {
    const result = { ok: true, files: [{ ok: true, files: [{ id: 'F1' }] }, { ok: true, files: [{ id: 'F2' }] }] };
    const share: FakeMessage = { ts: '1734251400.000000', bot_id: 'B0FACTORY', files: [{ id: 'F2' }] };
    const slack = fakeSlack({ uploadResult: result, threadAt: () => [[HUMAN, share]] });
    assert.deepEqual(await createSlackChannel(slack.client, { shareLookup: FAST }).postFiles(THREAD, 's', FILES), { ts: share.ts });
  });

  it('the newest matching message wins, across every page of the thread', async () => {
    const older: FakeMessage = { ts: '1734251100.000100', bot_id: 'B0FACTORY', files: [{ id: 'F1' }] };
    const newer: FakeMessage = { ts: '1734251500.000900', bot_id: 'B0FACTORY', files: [{ id: 'F1' }] };
    const slack = fakeSlack({ threadAt: () => [[HUMAN, newer], [older], [{ ts: '1734251600.000000', user: 'U2', text: 'later' }]] });
    const result = await createSlackChannel(slack.client, { shareLookup: FAST }).postFiles(THREAD, 'sketches', FILES);
    assert.deepEqual(result, { ts: newer.ts });
    assert.deepEqual(slack.replies.map((call) => call.cursor), [undefined, 'cursor-1', 'cursor-2']);
  });

  it('a share Slack makes later is found by a later scan', async () => {
    const slack = fakeSlack({ threadAt: (scan) => (scan < 2 ? [[HUMAN]] : [[HUMAN, SHARE]]) });
    const result = await createSlackChannel(slack.client, { shareLookup: FAST }).postFiles(THREAD, 'sketches', FILES);
    assert.deepEqual(result, { ts: SHARE.ts });
    assert.equal(slack.scans(), 3);
  });

  it('the scans wait the configured interval between them', async () => {
    const slack = fakeSlack({ threadAt: (scan) => (scan < 2 ? [[HUMAN]] : [[HUMAN, SHARE]]) });
    const started = Date.now();
    await createSlackChannel(slack.client, { shareLookup: { attempts: 3, intervalMs: 40 } }).postFiles(THREAD, 's', FILES);
    // Two waits of 40 ms between three scans; timers may fire a millisecond early.
    assert.ok(Date.now() - started >= 78, `took ${Date.now() - started} ms`);
    assert.equal(slack.scans(), 3);
  });

  it('when no scan finds the share: every attempt is made, then the clock taken before the upload is the ts', async () => {
    const slack = fakeSlack({ threadAt: () => [[HUMAN]] });
    const before = clockTs();
    const { ts } = await createSlackChannel(slack.client, { shareLookup: FAST }).postFiles(THREAD, 'sketches', FILES);
    const after = clockTs();
    assert.equal(slack.scans(), FAST.attempts);
    assert.ok(micros(ts) >= micros(before) && micros(ts) <= micros(after), `${before} <= ${ts} <= ${after}`);
  });

  it('an upload result without file ids falls back to the clock without reading the thread', async () => {
    for (const result of [{ ok: true }, { ok: true, files: [] }, { ok: true, files: [{ ok: true, files: [{ title: 'no id' }] }] }]) {
      const slack = fakeSlack({ uploadResult: result, threadAt: () => [[SHARE]] });
      const before = clockTs();
      const { ts } = await createSlackChannel(slack.client, { shareLookup: FAST }).postFiles(THREAD, 'sketches', FILES);
      const after = clockTs();
      assert.equal(slack.replies.length, 0, JSON.stringify(result));
      assert.ok(micros(ts) >= micros(before) && micros(ts) <= micros(after), `${before} <= ${ts} <= ${after}`);
    }
  });

  it('a failing upload rejects', async () => {
    const slack = fakeSlack();
    (slack.client.files as unknown as { uploadV2: () => Promise<never> }).uploadV2 = async () => {
      throw new Error('missing_scope UPLOAD-FAILURE-MARKER');
    };
    await assert.rejects(createSlackChannel(slack.client, { shareLookup: FAST }).postFiles(THREAD, 's', FILES), /UPLOAD-FAILURE-MARKER/);
  });
});

describe('feedback files (FAC-16)', () => {
  const withFiles: FakeMessage = {
    ts: '1734251000.001200', user: 'U1', text: 'x',
    files: [{ id: 'F9', name: 'a.png', mimetype: 'image/png', size: 3, url_private: 'https://p', url_private_download: 'https://d' } as never],
  };

  it('readThread maps files only when asked', async () => {
    const slack = fakeSlack({ threadAt: () => [[withFiles]] });
    const channel = createSlackChannel(slack.client);
    const [plain] = await channel.readThread(THREAD);
    assert.equal(plain?.files, undefined);
    const [with_] = await channel.readThread(THREAD, { includeFiles: true });
    assert.deepEqual(with_?.files, [{ id: 'F9', name: 'a.png', mimetype: 'image/png', size: 3, url: 'https://d' }]);
  });

  it('downloadFile uses the stubbed download and rejects without a url', async () => {
    const urls: string[] = [];
    const channel = createSlackChannel(fakeSlack().client, { download: async (u) => (urls.push(u), new Uint8Array([7])) });
    assert.deepEqual(await channel.downloadFile!({ id: 'F', name: 'n', url: 'https://d' }), new Uint8Array([7]));
    assert.deepEqual(urls, ['https://d']);
    await assert.rejects(channel.downloadFile!({ id: 'F', name: 'n' }), /no download url/);
  });
});
