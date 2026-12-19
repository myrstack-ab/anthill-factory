import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  processIdentity,
  announce,
  isUpdateRestart,
  offlineAnnouncements,
  onlineAnnouncements,
  onlineMessage,
} from '../../src/channel/presence.js';
import { fakeProject } from '../fixture.js';

const ID = 'ana@box';
const ON = fakeProject({ name: 'spark', repo: 'Dwight-D/spark', githubIssues: { enabled: true, label: 'READY', intervalMinutes: 5 } });

describe('online and offline messages (FAC-37)', () => {
  it('online text starts with the headline and summarises the project', () => {
    const lines = onlineMessage('spark', ON, ID).split('\n');
    assert.equal(lines[0], 'Anthill factory online. Running on ana@box');
    assert.equal(lines[1], 'spark · Dwight-D/spark@main · issues: READY / 5 min');
  });

  it('issue sync off or absent says so', () => {
    for (const project of [fakeProject(), fakeProject({ githubIssues: { enabled: false, label: 'READY', intervalMinutes: 5 } })]) {
      const text = onlineMessage('portal', project, ID);
      assert.ok(text.startsWith('Anthill factory online. Running on ana@box'));
      assert.ok(text.includes('(issue listening is off)'));
      assert.ok(text.includes('issues: off'));
      assert.ok(!text.includes('READY'));
    }
  });

  it('one announcement per channel id, none after a self-update restart', () => {
    const channels = { C1: 'spark', C2: 'spark', C3: 'other' };
    const projects = new Map([['spark', ON], ['other', fakeProject()]]);
    const list = onlineAnnouncements(channels, projects, {}, ID);
    assert.deepEqual(list.map((a) => a.channel), ['C1', 'C2', 'C3']);
    assert.deepEqual(onlineAnnouncements(channels, projects, { FACTORY_LISTENER_RESTART: 'update' }, ID), []);
    assert.equal(isUpdateRestart({}), false);
    assert.equal(isUpdateRestart({ FACTORY_LISTENER_RESTART: 'x' }), false);
    assert.deepEqual(offlineAnnouncements(channels, ID).map((a) => a.text), Array(3).fill('Anthill factory offline. Was running on ana@box'));
  });

  it('processIdentity is user@host', () => {
    assert.match(processIdentity(), /^[^@\s]+@\S+$/);
  });

  it('announce posts every channel, logs a failure and still resolves', async () => {
    const posted: string[] = [];
    const logs: string[] = [];
    const channel = {
      async open(id: string, text: string) {
        if (id === 'C2') throw new Error('not_in_channel');
        posted.push(`${id}:${text}`);
        return { channel: id, threadTs: '1' };
      },
    };
    await announce(channel, [{ channel: 'C1', text: 'a' }, { channel: 'C2', text: 'b' }, { channel: 'C3', text: 'c' }], (l) => logs.push(l));
    assert.deepEqual(posted, ['C1:a', 'C3:c']);
    assert.equal(logs.length, 1);
    assert.ok(logs[0]!.includes('C2') && logs[0]!.includes('not_in_channel'));
  });

  it('announce gives up on a post that never settles, and on a channel without open', async () => {
    const logs: string[] = [];
    await announce({ open: () => new Promise(() => {}) }, [{ channel: 'C1', text: 'a' }], (l) => logs.push(l), 20);
    assert.equal(logs.length, 1);
    assert.ok(logs[0]!.includes('C1'));
    const more: string[] = [];
    await announce({}, [{ channel: 'C1', text: 'a' }], (l) => more.push(l));
    assert.equal(more.length, 1);
  });
});
