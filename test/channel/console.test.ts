import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { createConsoleChannel } from '../../src/channel/console.js';
import type { Channel, ThreadRef } from '../../src/channel/channel.js';
import { makeTmpDir, removeTmpDir } from '../tmp.js';

const THREAD: ThreadRef = { channel: 'C0123ABCD', threadTs: '1734251000.001200' };

const MESSAGES = [
  { ts: '1734251000.001200', user: 'U1', text: 'The projects page looks dead when it is empty.' },
  { ts: '1734251033.004500', user: 'U2', text: '<@BOT> can you add a call to action?' },
];

let dir: string;
let threadFile: string;

before(async () => {
  dir = await makeTmpDir('console');
  threadFile = join(dir, 'thread.json');
  await writeFile(threadFile, JSON.stringify(MESSAGES, null, 2), 'utf8');
});

after(async () => {
  await removeTmpDir(dir);
});

describe('console channel (spec §11)', () => {
  it('is a Channel', () => {
    const channel: Channel = createConsoleChannel(threadFile, () => {});
    assert.equal(typeof channel.ack, 'function');
    assert.equal(typeof channel.readThread, 'function');
    assert.equal(typeof channel.post, 'function');
  });

  it('readThread returns the messages of the JSON thread file, in order', async () => {
    const channel = createConsoleChannel(threadFile, () => {});
    assert.deepEqual(await channel.readThread(THREAD), MESSAGES);
  });

  it('readThread rejects when the file is absent or is not a list of messages', async () => {
    await assert.rejects(createConsoleChannel(join(dir, 'absent.json'), () => {}).readThread(THREAD));

    const notAList = join(dir, 'object.json');
    await writeFile(notAList, JSON.stringify({ messages: MESSAGES }), 'utf8');
    await assert.rejects(createConsoleChannel(notAList, () => {}).readThread(THREAD));
  });

  it('post is recorded with its thread and text, in order, and written to the output', async () => {
    const lines: string[] = [];
    const channel = createConsoleChannel(threadFile, (line) => lines.push(line));

    await channel.post(THREAD, 'Filed FAC-1: Empty state has no call to action');
    await channel.post(THREAD, 'FAC-1: https://github.com/owner/repo/pull/34');

    assert.deepEqual(channel.posts, [
      { thread: THREAD, text: 'Filed FAC-1: Empty state has no call to action' },
      { thread: THREAD, text: 'FAC-1: https://github.com/owner/repo/pull/34' },
    ]);
    assert.equal(lines.length, 2);
    assert.ok(lines[0]!.includes('Filed FAC-1: Empty state has no call to action'));
    assert.ok(lines[1]!.includes('FAC-1: https://github.com/owner/repo/pull/34'));
  });

  it('a new channel has no posts recorded', () => {
    assert.deepEqual(createConsoleChannel(threadFile, () => {}).posts, []);
  });

  it('ack resolves and is recorded, and is not a post', async () => {
    const channel = createConsoleChannel(threadFile, () => {});
    await channel.ack(THREAD, '1734251033.004500');
    assert.deepEqual(channel.acks, [{ thread: THREAD, messageTs: '1734251033.004500' }]);
    assert.deepEqual(channel.posts, []);
  });
});
