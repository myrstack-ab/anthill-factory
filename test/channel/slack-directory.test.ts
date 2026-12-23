import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createSlackDirectory, createSlackListener } from '../../src/channel/slack.js';
import type { SlackWebApi } from '../../src/channel/slack.js';

function client(options: { team?: Record<string, string>; authFails?: boolean; info?: (id: string) => unknown }): Pick<SlackWebApi, 'conversations' | 'auth'> {
  return {
    auth: {
      async test() {
        if (options.authFails) throw new Error('boom');
        return { ok: true, ...options.team };
      },
    },
    conversations: {
      async info(args: { channel: string }) {
        const result = options.info?.(args.channel);
        if (result instanceof Error) throw result;
        return { ok: true, channel: result };
      },
    },
  } as unknown as Pick<SlackWebApi, 'conversations' | 'auth'>;
}

describe('createSlackDirectory (FAC-61)', () => {
  it('reads the workspace from auth.test, and {} when it fails', async () => {
    assert.deepEqual(await createSlackDirectory(client({ team: { team_id: 'T1', team: 'Acme' } })).workspace(), { id: 'T1', name: 'Acme' });
    assert.deepEqual(await createSlackDirectory(client({ authFails: true })).workspace(), {});
  });

  it('maps conversations.info to found, missing and error', async () => {
    const dir = createSlackDirectory(client({
      info: (id) => {
        if (id === 'CGONE') return Object.assign(new Error('x'), { data: { error: 'channel_not_found' } });
        if (id === 'CSCOPE') return Object.assign(new Error('x'), { data: { error: 'missing_scope' } });
        return { name: 'team-a', context_team_id: 'T1', is_member: true, is_archived: false };
      },
    }));
    assert.deepEqual(await dir.channel('CA'), { kind: 'found', name: 'team-a', teamId: 'T1', isMember: true, archived: false });
    assert.deepEqual(await dir.channel('CGONE'), { kind: 'missing' });
    assert.deepEqual(await dir.channel('CSCOPE'), { kind: 'error', error: 'missing_scope' });
  });

  it('the listener can be told to listen in one more channel', () => {
    const listener = createSlackListener({ tokens: { botToken: 'xoxb-1', appToken: 'xapp-1' }, channels: ['C1'] });
    assert.doesNotThrow(() => listener.listen('C2'));
  });
});
