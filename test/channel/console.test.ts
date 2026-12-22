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
    assert.equal(typeof channel.setStatus, 'function');
    assert.equal(typeof channel.readThread, 'function');
    assert.equal(typeof channel.post, 'function');
    assert.equal(typeof channel.postFiles, 'function');
  });

  it('readThread returns the messages of the JSON thread file, in order', async () => {
    const channel = createConsoleChannel(threadFile, () => {});
    assert.deepEqual(await channel.readThread(THREAD), MESSAGES);
  });

  it('readThread keeps the factory flag of a message', async () => {
    const file = join(dir, 'factory.json');
    const messages = [{ ts: '1.1', user: 'B1', text: 'notice', factory: true }, { ts: '1.2', user: 'U1', text: 'hi' }];
    await writeFile(file, JSON.stringify(messages), 'utf8');
    assert.deepEqual(await createConsoleChannel(file, () => {}).readThread(THREAD), messages);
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
    assert.deepEqual(createConsoleChannel(threadFile, () => {}).filePosts, []);
  });

  it('post resolves with a Slack-form ts', async () => {
    const { ts } = await createConsoleChannel(threadFile, () => {}).post(THREAD, 'hello');
    assert.match(ts, /^\d+\.\d{6}$/);
  });

  it('postFiles is recorded in filePosts with its thread, text and files, not in posts (spec §8)', async () => {
    const channel = createConsoleChannel(threadFile, () => {});
    const files = [
      { path: '/work/FAC-1/sketch/round-1/1.png', title: 'Option 1: Empty state with button' },
      { path: '/work/FAC-1/sketch/round-1/2.png', title: 'Option 2: Illustration' },
    ];
    await channel.postFiles(THREAD, 'FAC-1: sketches, round 1', files);
    await channel.postFiles(THREAD, 'FAC-1: sketches, round 2', [files[0]!]);
    assert.deepEqual(channel.filePosts, [
      { thread: THREAD, text: 'FAC-1: sketches, round 1', files },
      { thread: THREAD, text: 'FAC-1: sketches, round 2', files: [files[0]] },
    ]);
    assert.deepEqual(channel.posts, []);
  });

  it('postFiles prints the text and then one line per file with its title and path (spec §8)', async () => {
    const lines: string[] = [];
    const channel = createConsoleChannel(threadFile, (line) => lines.push(line));
    await channel.postFiles(THREAD, 'FAC-1: sketches', [
      { path: '/work/1.png', title: 'Option 1' },
      { path: '/work/2.png', title: 'Option 2' },
    ]);
    assert.equal(lines.length, 3);
    assert.ok(lines[0]!.includes('FAC-1: sketches'), lines[0]);
    assert.ok(lines[1]!.includes('Option 1') && lines[1]!.includes('/work/1.png'), lines[1]);
    assert.ok(lines[2]!.includes('Option 2') && lines[2]!.includes('/work/2.png'), lines[2]);
  });

  it('postFiles keeps the files as they were posted, unaffected by later changes to the caller\'s list', async () => {
    const channel = createConsoleChannel(threadFile, () => {});
    const file = { path: '/work/1.png', title: 'Option 1' };
    await channel.postFiles(THREAD, 'sketch', [file]);
    file.title = 'changed';
    assert.equal(channel.filePosts[0]?.files[0]?.title, 'Option 1');
  });

  it('post and postFiles resolve with Slack-form ts values that strictly increase within one channel', async () => {
    const channel = createConsoleChannel(threadFile, () => {});
    const seen: string[] = [];
    for (let i = 0; i < 5; i++) {
      seen.push((await channel.post(THREAD, `p${i}`)).ts);
      seen.push((await channel.postFiles(THREAD, `f${i}`, [{ path: '/work/1.png', title: 't' }])).ts);
    }
    const micros = seen.map((ts) => {
      assert.match(ts, /^\d+\.\d{6}$/);
      return BigInt(ts.replace('.', ''));
    });
    for (let i = 1; i < micros.length; i++) assert.ok(micros[i]! > micros[i - 1]!, `${seen[i]} after ${seen[i - 1]}`);
  });

  it('setStatus is recorded in statuses, printed, and is not a post', async () => {
    const lines: string[] = [];
    const channel = createConsoleChannel(threadFile, (line) => lines.push(line));
    await channel.setStatus?.(THREAD, 'working');
    assert.deepEqual(channel.statuses, [{ thread: THREAD, status: 'working' }]);
    assert.deepEqual(lines, [`[status ${THREAD.channel}/${THREAD.threadTs} :ant: :wrench:]`]);
    assert.deepEqual(channel.posts, []);
  });
});
