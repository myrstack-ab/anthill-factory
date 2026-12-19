import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  appendDeferredMention,
  createMentionIntake,
  createMentionQueue,
  deferredMentionsPath,
  isDrainMessage,
  parseDeferredMentions,
  takeDeferredMentions,
} from '../../src/channel/slack.js';
import type { Mention, MentionEvent, MentionHandlers, MentionIntake, MentionQueue } from '../../src/channel/slack.js';
import { makeTmpDir, removeTmpDir } from '../tmp.js';
import { deferred, flush } from './fakes.js';

const CHANNEL = 'C0123ABCD';

let root: string;

before(async () => {
  root = await makeTmpDir('watch-drain');
});

after(async () => {
  await removeTmpDir(root);
});

function event(ts: string, user = 'U1'): MentionEvent {
  return { channel: CHANNEL, ts, user };
}

function mention(ts: string, user = 'U1'): Mention {
  return { thread: { channel: CHANNEL, threadTs: ts }, messageTs: ts, user };
}

interface Listener {
  intake: MentionIntake;
  queue: MentionQueue;
  /** messageTs of each mention run, in order. */
  ran: string[];
  /** messageTs of each mention acknowledged, in order. */
  acked: string[];
  errors: unknown[];
  logs: string[];
}

/** The listener core over a real queue; `onMention` waits on `gates[ts]` when one is set. */
function makeListener(handlers: Partial<MentionHandlers>, gates: Record<string, Promise<void>> = {}): Listener {
  const ran: string[] = [];
  const acked: string[] = [];
  const errors: unknown[] = [];
  const logs: string[] = [];
  const queue = createMentionQueue((err) => errors.push(err));
  const intake = createMentionIntake({
    channels: [CHANNEL],
    queue,
    log: (line) => logs.push(line),
    handlers: {
      onReceived: async (m) => {
        acked.push(m.messageTs);
      },
      onMention: async (m) => {
        ran.push(m.messageTs);
        await gates[m.messageTs];
      },
      ...handlers,
    },
  });
  return { intake, queue, ran, acked, errors, logs };
}

async function freshFile(): Promise<string> {
  return deferredMentionsPath(await mkdtemp(join(root, 'home-')));
}

describe('listener drain (WATCH_SPEC §2, §3)', () => {
  it('the drain message is recognised', () => {
    assert.equal(isDrainMessage({ type: 'drain' }), true);
    assert.equal(isDrainMessage({ type: 'ready' }), false);
    assert.equal(isDrainMessage('drain'), false);
    assert.equal(isDrainMessage(null), false);
  });

  it('the deferred-mentions file is <home>/deferred-mentions.jsonl', () => {
    assert.equal(deferredMentionsPath(join('x', 'home')), join('x', 'home', 'deferred-mentions.jsonl'));
  });

  it('the run in flight finishes; queued mentions and mentions arriving during the drain go to the file, acknowledged as usual', async () => {
    const file = await freshFile();
    const gate = deferred();
    const l = makeListener({ onDeferred: (m) => appendDeferredMention(file, m) }, { '1.000001': gate.promise });

    await l.intake.receive(event('1.000001'));
    await l.intake.receive(event('1.000002'));
    await l.intake.receive(event('1.000003', 'U2'));
    await flush();
    assert.deepEqual(l.ran, ['1.000001'], 'the first mention is running');

    let drainDone = false;
    const drained = l.intake.drain().then(() => {
      drainDone = true;
    });
    assert.equal(l.queue.draining, true);
    await l.intake.receive(event('1.000004'));
    await flush();
    assert.equal(drainDone, false, 'the drain waits for the run in flight');
    assert.deepEqual(l.ran, ['1.000001']);

    gate.resolve();
    await drained;
    await l.queue.idle(); // the mention that arrived during the drain
    assert.deepEqual(l.ran, ['1.000001'], 'nothing else runs');
    assert.deepEqual(l.acked, ['1.000001', '1.000002', '1.000003', '1.000004'], 'every mention is acknowledged');

    const lines = readFileSync(file, 'utf8').split('\n').filter((line) => line !== '');
    assert.deepEqual(
      lines.map((line) => JSON.parse(line) as Mention),
      [mention('1.000002'), mention('1.000003', 'U2'), mention('1.000004')],
    );
    assert.deepEqual(l.errors, []);
  });

  it('a drain with nothing running resolves at once and defers later arrivals', async () => {
    const file = await freshFile();
    const l = makeListener({ onDeferred: (m) => appendDeferredMention(file, m) });
    await l.intake.drain();
    await l.intake.receive(event('2.000001'));
    await l.queue.idle();
    assert.deepEqual(l.ran, []);
    assert.deepEqual(await takeDeferredMentions(file, () => {}), [mention('2.000001')]);
  });

  it('a mention in another channel is neither run nor deferred during a drain', async () => {
    const deferredTs: string[] = [];
    const l = makeListener({
      onDeferred: async (m) => {
        deferredTs.push(m.messageTs);
      },
    });
    await l.intake.drain();
    await l.intake.receive({ channel: 'C_OTHER', ts: '3.000001', user: 'U1' });
    await l.queue.idle();
    assert.deepEqual(deferredTs, []);
    assert.deepEqual(l.acked, []);
  });
});

describe('deferred-mention replay (WATCH_SPEC §3)', () => {
  it('appended mentions read back in file order and the file is removed', async () => {
    const file = await freshFile();
    const mentions = [mention('4.000001'), { thread: { channel: CHANNEL, threadTs: '4.000000' }, messageTs: '4.000002', user: 'U9' }];
    for (const m of mentions) await appendDeferredMention(file, m);

    assert.deepEqual(await takeDeferredMentions(file, () => {}), mentions);
    assert.equal(existsSync(file), false);
  });

  it('a missing file is no mentions', async () => {
    assert.deepEqual(await takeDeferredMentions(await freshFile(), () => {}), []);
  });

  it('a line that does not parse is logged and skipped', async () => {
    const file = await freshFile();
    const good1 = JSON.stringify(mention('5.000001'));
    const good2 = JSON.stringify(mention('5.000002'));
    await writeFile(file, `${good1}\r\n{not json\n\n{"messageTs":"5.0","user":"U1"}\n${good2}\n`, 'utf8');
    const logs: string[] = [];

    const mentions = await takeDeferredMentions(file, (line) => logs.push(line));
    assert.deepEqual(mentions, [mention('5.000001'), mention('5.000002')]);
    assert.equal(logs.length, 2, logs.join('\n'));
    assert.ok(logs[0]!.includes('line 2'), logs[0]);
    assert.ok(logs[1]!.includes('line 4'), logs[1]);
    assert.equal(existsSync(file), false);
  });

  it('parseDeferredMentions drops extra fields and keeps the order', () => {
    const text = `${JSON.stringify({ ...mention('6.000002'), extra: true })}\n${JSON.stringify(mention('6.000001'))}\n`;
    assert.deepEqual(parseDeferredMentions(text, () => {}), [mention('6.000002'), mention('6.000001')]);
  });

  it('replayed mentions run ahead of new arrivals, are not acknowledged again, and a redelivery of one is dropped', async () => {
    const l = makeListener({});
    l.intake.replay([mention('7.000001'), mention('7.000002')]);
    await l.intake.receive(event('7.000003'));
    await l.intake.receive(event('7.000001')); // Slack delivers a replayed mention again
    await l.queue.idle();

    assert.deepEqual(l.ran, ['7.000001', '7.000002', '7.000003']);
    assert.deepEqual(l.acked, ['7.000003']);
  });

  it('a drain, then a replay in a new listener: the deferred mentions run in their original order', async () => {
    const file = await freshFile();
    const gate = deferred();
    const first = makeListener({ onDeferred: (m) => appendDeferredMention(file, m) }, { '8.000001': gate.promise });
    await first.intake.receive(event('8.000001'));
    await first.intake.receive(event('8.000002'));
    await first.intake.receive(event('8.000003'));
    await flush();
    const drained = first.intake.drain();
    gate.resolve();
    await drained;

    const second = makeListener({});
    second.intake.replay(await takeDeferredMentions(file, () => {}));
    await second.intake.receive(event('8.000004'));
    await second.queue.idle();
    assert.deepEqual(second.ran, ['8.000002', '8.000003', '8.000004']);
    assert.deepEqual(second.acked, ['8.000004']);
    assert.equal(existsSync(file), false);
  });
});

describe('trigger rules in the intake (FAC-43)', () => {
  const rules = [{ channels: new Set([CHANNEL]), pattern: /\[Error report/, workflow: 'product-debug' as const }];
  const hit = (ts: string) => ({ channel: CHANNEL, ts, user: 'U1', text: '[Error report] boom' });

  function withTriggers(triggers: typeof rules) {
    const got: Mention[] = [];
    const ran: string[] = [];
    const queue = createMentionQueue(() => {});
    const intake = createMentionIntake({
      channels: [CHANNEL],
      queue,
      log: () => {},
      triggers,
      selfUserId: () => 'UBOT',
      handlers: {
        onReceived: async (m) => {
          got.push(m);
        },
        onMention: async (m) => {
          ran.push(m.messageTs);
        },
      },
    });
    return { intake, queue, got, ran };
  }

  it('queues a matching message with its workflow, once', async () => {
    const l = withTriggers(rules);
    await l.intake.message(hit('1.1'));
    await l.intake.message(hit('1.1'));
    await l.queue.idle();
    assert.deepEqual(l.ran, ['1.1']);
    assert.equal(l.got[0]?.workflow, 'product-debug');
  });

  it('a mention and a message for the same ts start one run, in both orders', async () => {
    const l = withTriggers(rules);
    await l.intake.receive(event('2.1'));
    await l.intake.message(hit('2.1'));
    await l.intake.message(hit('3.1'));
    await l.intake.receive(event('3.1'));
    await l.queue.idle();
    assert.deepEqual(l.ran, ['2.1', '3.1']);
  });

  it('does nothing without rules', async () => {
    const l = withTriggers([]);
    await l.intake.message(hit('4.1'));
    await l.queue.idle();
    assert.deepEqual(l.ran, []);
  });

  it('a deferred trigger mention keeps its workflow; an unknown one is dropped', () => {
    const m: Mention = { ...mention('5.1'), workflow: 'product-debug' };
    const line = JSON.stringify(m);
    const bad = JSON.stringify({ ...m, workflow: 'nope' });
    const parsed = parseDeferredMentions(`${line}\n${bad}\n${JSON.stringify(mention('6.1'))}\n`, () => {});
    assert.deepEqual(parsed.map((p) => p.workflow), ['product-debug', undefined, undefined]);
  });
});
