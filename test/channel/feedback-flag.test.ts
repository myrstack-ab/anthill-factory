import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { appendDeferredMention, createMentionIntake, createMentionQueue, feedbackFrom, parseDeferredMentions } from '../../src/channel/slack.js';
import type { Mention } from '../../src/channel/slack.js';
import { makeTmpDir, removeTmpDir } from '../tmp.js';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const CH = 'C0123ABCD';
const TS = '1734251000.001200';

describe('feedback flag (FAC-16)', () => {
  it('feedbackFrom captures the message after the flag', () => {
    assert.equal(feedbackFrom('<@U1> /feedback broke'), 'broke');
    assert.equal(feedbackFrom('<@U1|bot>  /FEEDBACK\nmulti line'), 'multi line');
    assert.equal(feedbackFrom('<@U1> /feedback'), '');
  });

  it('feedbackFrom rejects text without the flag right after a mention', () => {
    assert.equal(feedbackFrom('<@U1> please fix'), undefined);
    assert.equal(feedbackFrom('<@U1> my /feedback'), undefined);
    assert.equal(feedbackFrom('/feedback x'), undefined);
    assert.equal(feedbackFrom('<@U1> /feedbacks'), undefined);
    assert.equal(feedbackFrom(undefined), undefined);
  });

  function rig(owned: boolean) {
    const mentions: Mention[] = [];
    const relayed: string[] = [];
    const queue = createMentionQueue(() => undefined);
    const intake = createMentionIntake({
      channels: [CH],
      queue,
      handlers: { onMention: async (m) => void mentions.push(m) },
      log: () => undefined,
      sessions: { owns: () => owned, relay: (m) => void relayed.push(m.text), reaction: () => undefined },
    });
    return { intake, queue, mentions, relayed };
  }

  it('intake passes a feedback mention to onMention with the message', async () => {
    const r = rig(false);
    await r.intake.receive({ channel: CH, ts: '1.1', thread_ts: TS, user: 'U2', text: '<@UB> /feedback it broke' });
    await r.intake.receive({ channel: CH, ts: '1.2', thread_ts: TS, user: 'U2', text: '<@UB> hello' });
    await r.queue.idle();
    assert.equal(r.mentions[0]?.feedback, 'it broke');
    assert.equal(r.mentions[1]?.feedback, undefined);
    assert.ok(!('feedback' in (r.mentions[1] ?? {})));
  });

  it('a session thread never receives a feedback message', async () => {
    const r = rig(true);
    await r.intake.receive({ channel: CH, ts: '1.1', thread_ts: TS, user: 'U2', text: '<@UB> /feedback nope' });
    await r.intake.message({ channel: CH, ts: '1.1', thread_ts: TS, user: 'U2', text: '<@UB> /feedback nope' });
    await r.queue.idle();
    assert.deepEqual(r.relayed, []);
    assert.equal(r.mentions.length, 1);
    assert.equal(r.mentions[0]?.feedback, 'nope');
  });

  it('feedback survives the deferred-mentions round trip', async () => {
    const dir = await makeTmpDir('feedback-deferred');
    try {
      const file = join(dir, 'd.jsonl');
      await appendDeferredMention(file, { thread: { channel: CH, threadTs: TS }, messageTs: '1.1', user: 'U2', feedback: 'hi' });
      const parsed = parseDeferredMentions(await readFile(file, 'utf8'), () => undefined);
      assert.equal(parsed[0]?.feedback, 'hi');
    } finally {
      await removeTmpDir(dir);
    }
  });
});
