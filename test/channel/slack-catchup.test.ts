import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  CATCH_UP_MAX_MS,
  CATCH_UP_OVERLAP_MS,
  JOURNAL_SEEN_LIMIT,
  catchUpMissed,
  catchUpSince,
  missedMessages,
  openSlackJournal,
  tsFromMs,
} from '../../src/channel/slack-catchup.js';
import type { HistoryApi, HistoryMessage } from '../../src/channel/slack-catchup.js';
import { compileTriggers, createMentionIntake, createMentionQueue } from '../../src/channel/slack.js';
import { makeTmpDir, removeTmpDir } from '../tmp.js';

const CH = 'C1';
const BOT = 'UBOT';
const HOUR = 60 * 60_000;
const NOW = Date.UTC(2026, 11, 21, 12, 0, 0);
const ts = (ms: number): string => tsFromMs(ms);

/** A fake history: top-level messages and thread replies keyed by parent ts; records the calls. */
function fakeHistory(top: HistoryMessage[], replies: Record<string, HistoryMessage[]> = {}, pageSize = 1000) {
  const calls: string[] = [];
  const page = (all: HistoryMessage[], oldest: string, cursor: string | undefined) => {
    const items = all.filter((m) => Number(m.ts) >= Number(oldest));
    const start = cursor === undefined ? 0 : Number(cursor);
    const slice = items.slice(start, start + pageSize);
    const more = start + pageSize < items.length;
    return { messages: slice, has_more: more, response_metadata: { next_cursor: more ? String(start + pageSize) : '' } };
  };
  const client: HistoryApi = {
    conversations: {
      async history(args) {
        calls.push(`history ${args.channel}`);
        if (args.channel === 'CBROKEN') throw new Error('not_in_channel');
        // Slack returns the newest first.
        return page([...top].reverse(), args.oldest, args.cursor);
      },
      async replies(args) {
        calls.push(`replies ${args.ts}`);
        const parent = top.find((m) => m.ts === args.ts)!;
        return page([parent, ...(replies[args.ts] ?? [])], args.oldest, args.cursor);
      },
    },
  };
  return { client, calls };
}

describe('slack catch-up — the journal', () => {
  it('a first start has no connection time; touch and remember persist across opens', async () => {
    const dir = await makeTmpDir('journal');
    try {
      const file = join(dir, 'slack-intake.json');
      let now = 1000;
      const first = await openSlackJournal(file, { now: () => now, log: () => undefined });
      assert.equal(first.lastConnectedAt, undefined);
      assert.deepEqual(first.seen, []);
      first.remember('C1/1.1');
      now = 5000;
      first.touch();
      await first.flush();
      const second = await openSlackJournal(file, { now: () => now, log: () => undefined });
      assert.equal(second.lastConnectedAt, 5000);
      assert.deepEqual(second.seen, ['C1/1.1']);
    } finally {
      await removeTmpDir(dir);
    }
  });

  it(`keeps the newest ${JOURNAL_SEEN_LIMIT} keys`, async () => {
    const dir = await makeTmpDir('journal');
    try {
      const file = join(dir, 'slack-intake.json');
      const journal = await openSlackJournal(file, { now: () => 0, log: () => undefined });
      for (let i = 0; i < JOURNAL_SEEN_LIMIT + 5; i += 1) journal.remember(`C1/${i}`);
      await journal.flush();
      const saved = JSON.parse(await readFile(file, 'utf8')) as { seen: string[] };
      assert.equal(saved.seen.length, JOURNAL_SEEN_LIMIT);
      assert.equal(saved.seen[0], 'C1/5');
    } finally {
      await removeTmpDir(dir);
    }
  });

  it('an unreadable journal is logged and treated as a first start', async () => {
    const dir = await makeTmpDir('journal');
    try {
      const file = join(dir, 'slack-intake.json');
      await writeFile(file, '{not json');
      const lines: string[] = [];
      const journal = await openSlackJournal(file, { now: () => 0, log: (l) => void lines.push(l) });
      assert.equal(journal.lastConnectedAt, undefined);
      assert.equal(lines.length, 1);
    } finally {
      await removeTmpDir(dir);
    }
  });
});

describe('slack catch-up — reading history', () => {
  const since = NOW - HOUR;

  it('finds top-level messages and replies in older threads posted after `since`, oldest first, each once', async () => {
    const oldParent = { ts: ts(NOW - 48 * HOUR), user: 'U1', text: 'old thread', reply_count: 2, latest_reply: ts(NOW - 10 * 60_000) };
    const quietParent = { ts: ts(NOW - 47 * HOUR), user: 'U1', text: 'quiet thread', reply_count: 1, latest_reply: ts(NOW - 46 * HOUR) };
    const before = { ts: ts(NOW - 2 * HOUR), user: 'U1', text: 'before the gap' };
    const top = { ts: ts(NOW - 30 * 60_000), user: 'U2', text: 'new top-level' };
    const broadcast = { ts: ts(NOW - 10 * 60_000), thread_ts: oldParent.ts, subtype: 'thread_broadcast', user: 'U3', text: 'reply, also sent to the channel' };
    const { client, calls } = fakeHistory([oldParent, quietParent, before, top, broadcast], {
      [oldParent.ts]: [{ ts: ts(NOW - 20 * HOUR), thread_ts: oldParent.ts, user: 'U2', text: 'old reply' }, { ...broadcast }],
    });
    const found = await missedMessages(client, CH, since, () => undefined);
    assert.deepEqual(found.map((m) => m.text), ['new top-level', 'reply, also sent to the channel']);
    assert.deepEqual(calls, [`history ${CH}`, `replies ${oldParent.ts}`], 'only the thread with a reply after `since` is read');
    assert.equal(found[1]!.thread_ts, oldParent.ts);
  });

  it('reads every page', async () => {
    const top = Array.from({ length: 5 }, (_, i) => ({ ts: ts(NOW - (50 - i) * 60_000), user: 'U1', text: `m${i}` }));
    const { client, calls } = fakeHistory(top, {}, 2);
    const found = await missedMessages(client, CH, since, () => undefined);
    assert.equal(found.length, 5);
    assert.equal(calls.length, 3);
  });

  it('starts just before the last connection, and never more than a day back', () => {
    assert.deepEqual(catchUpSince(NOW - HOUR, NOW), { since: NOW - HOUR - CATCH_UP_OVERLAP_MS, clipped: false });
    assert.deepEqual(catchUpSince(NOW - 3 * CATCH_UP_MAX_MS, NOW), { since: NOW - CATCH_UP_MAX_MS, clipped: true });
  });
});

describe('slack catch-up — taking missed messages in', () => {
  function rig(seen: string[] = [], triggers = compileTriggers([], {})) {
    const received: string[] = [];
    const ran: string[] = [];
    const remembered: string[] = [];
    const queue = createMentionQueue(() => undefined);
    const intake = createMentionIntake({
      channels: [CH],
      queue,
      log: () => undefined,
      triggers,
      selfUserId: () => BOT,
      seen,
      onRemember: (key) => void remembered.push(key),
      handlers: {
        onReceived: async (m) => void received.push(m.messageTs),
        onMention: async (m) => void ran.push(`${m.messageTs}${m.workflow === undefined ? '' : ` ${m.workflow}`}`),
      },
    });
    return { intake, queue, received, ran, remembered };
  }

  const lastConnectedAt = NOW - HOUR;
  const at = (minutesAgo: number): string => ts(NOW - minutesAgo * 60_000);

  it('a missed mention is acknowledged and run; bots, edits, the bot itself and seen messages are not', async () => {
    const r = rig([`${CH}/${at(40)}`]);
    const { client } = fakeHistory([
      { ts: at(50), user: 'U1', text: `<@${BOT}> please fix the build` },
      { ts: at(40), user: 'U1', text: `<@${BOT}> already taken in` },
      { ts: at(35), user: 'U1', text: 'no mention here' },
      { ts: at(30), bot_id: 'B1', text: `<@${BOT}> from a bot` },
      { ts: at(25), user: BOT, text: `<@${BOT}> my own post` },
      { ts: at(20), user: 'U1', subtype: 'message_changed', text: `<@${BOT}> edit` },
    ]);
    const lines: string[] = [];
    const taken = await catchUpMissed({ client, intake: r.intake, channels: [CH], lastConnectedAt, now: NOW, log: (l) => void lines.push(l) });
    await r.queue.idle();
    assert.equal(taken, 1);
    assert.deepEqual(r.received, [at(50)]);
    assert.deepEqual(r.ran, [at(50)]);
    assert.deepEqual(r.remembered, [`${CH}/${at(50)}`]);
    assert.equal(lines.filter((l) => l.includes('caught up')).length, 1);
  });

  it('a live event Slack delivers after the catch-up is not run twice', async () => {
    const r = rig();
    const { client } = fakeHistory([{ ts: at(5), user: 'U1', text: `<@${BOT}> hi` }]);
    await catchUpMissed({ client, intake: r.intake, channels: [CH], lastConnectedAt, now: NOW, log: () => undefined });
    await r.intake.receive({ channel: CH, ts: at(5), user: 'U1', text: `<@${BOT}> hi` });
    await r.queue.idle();
    assert.deepEqual(r.ran, [at(5)]);
  });

  it('a missed top-level message matching a trigger rule starts its workflow', async () => {
    const triggers = compileTriggers([{ project: 'p', match: '^\\[Error report\\]', workflow: 'debug' }], { [CH]: 'p' });
    const r = rig([], triggers);
    const { client } = fakeHistory([{ ts: at(10), user: 'U1', text: '[Error report] disk full' }]);
    await catchUpMissed({ client, intake: r.intake, channels: [CH], lastConnectedAt, now: NOW, log: () => undefined });
    await r.queue.idle();
    assert.deepEqual(r.ran, [`${at(10)} debug`]);
  });

  it('nothing is read back on a first start', async () => {
    const r = rig();
    const { client, calls } = fakeHistory([{ ts: at(5), user: 'U1', text: `<@${BOT}> hi` }]);
    assert.equal(await catchUpMissed({ client, intake: r.intake, channels: [CH], lastConnectedAt: undefined, now: NOW, log: () => undefined }), 0);
    assert.deepEqual(calls, []);
  });

  it('a channel that cannot be read is logged and the others are still read', async () => {
    const r = rig();
    const { client } = fakeHistory([{ ts: at(5), user: 'U1', text: `<@${BOT}> hi` }]);
    const lines: string[] = [];
    const taken = await catchUpMissed({ client, intake: r.intake, channels: ['CBROKEN', CH], lastConnectedAt, now: NOW, log: (l) => void lines.push(l) });
    assert.equal(taken, 1);
    assert.ok(lines.some((l) => l.includes('could not read CBROKEN')));
  });
});
