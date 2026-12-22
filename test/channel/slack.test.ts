import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import type { ThreadRef } from '../../src/channel/channel.js';
import { appendDeferredMention, parseDeferredMentions, mentionFrom, clickFrom, reactionFrom, compileTriggers, triggerFrom, createMentionIntake, createMentionQueue, createSlackChannel, neutraliseSlackText, REPLIES_PAGE_SIZE, restoreMentions } from '../../src/channel/slack.js';
import type { MessageEvent, SlackWebApi } from '../../src/channel/slack.js';
import { taskEndingMessage } from '../../src/pipeline/task.js';

// The Web API client is always the fake below: no test opens a connection or
// calls Slack. Importing the module builds no client.

const THREAD: ThreadRef = { channel: 'C0123ABCD', threadTs: '1734251000.001200' };

/** The identity `auth.test` reports for the bot the fake client is authenticated as. */
const OWN_USER = 'U0FACTORY';
const OWN_BOT = 'B0FACTORY';

interface FakeMessage {
  ts?: string;
  user?: string;
  bot_id?: string;
  text?: string;
}

interface RepliesCall {
  channel: string;
  ts: string;
  limit?: number;
  cursor?: string;
}

interface PostCall {
  channel: string;
  thread_ts?: string;
  text?: string;
}

interface FakeSlack {
  client: SlackWebApi;
  /** Every `conversations.replies` call, in order. */
  replies: RepliesCall[];
  /** Every `chat.postMessage` call, in order. */
  posted: PostCall[];
  /** Every `chat.update` call, in order. */
  updated: Record<string, unknown>[];
  /** Every `reactions.add` and `reactions.remove` call, in order. */
  reactionCalls: { op: 'add' | 'remove'; name: string; timestamp: string }[];
  /** How many times `auth.test` was called. */
  authCalls(): number;
}

interface FakeSlackOptions {
  /** The thread as Slack pages it: one array per `conversations.replies` page. */
  pages?: FakeMessage[][];
  /** What `auth.test` answers; default the bot's user id and bot id. */
  identity?: { user_id?: string; bot_id?: string };
  /** `auth.test` rejects this many times before it answers. Default 0. */
  authFailures?: number;
  /** Platform error codes a reaction call throws, by emoji name. */
  reactionErrors?: { add?: Record<string, string>; remove?: Record<string, string> };
}

interface ReactionCall {
  name: string;
  timestamp: string;
}

/** The cursor the fake hands out for page `index`. */
function cursorOf(index: number): string {
  return `cursor-${index}`;
}

/**
 * A fake Web API client with the four members the channel uses. `auth.test`
 * answers the bot's identity; `conversations.replies` serves `pages` one per
 * call, following the cursor it handed out.
 */
function fakeSlack(options: FakeSlackOptions = {}): FakeSlack {
  const pages = options.pages ?? [[]];
  const identity = options.identity ?? { user_id: OWN_USER, bot_id: OWN_BOT };
  let failuresLeft = options.authFailures ?? 0;
  let authCalls = 0;
  const replies: RepliesCall[] = [];
  const posted: PostCall[] = [];
  const updated: Record<string, unknown>[] = [];
  const reactionCalls: { op: 'add' | 'remove'; name: string; timestamp: string }[] = [];

  const client = {
    auth: {
      async test() {
        authCalls += 1;
        if (failuresLeft > 0) {
          failuresLeft -= 1;
          throw new Error('auth.test failed AUTH-FAILURE-MARKER');
        }
        return { ok: true, ...identity };
      },
    },
    conversations: {
      async replies(args: RepliesCall) {
        replies.push({ ...args });
        const index = args.cursor === undefined ? 0 : Number(args.cursor.slice('cursor-'.length));
        const next = index + 1 < pages.length ? cursorOf(index + 1) : '';
        return { ok: true, messages: pages[index] ?? [], has_more: next !== '', response_metadata: { next_cursor: next } };
      },
    },
    chat: {
      async postMessage(args: PostCall) {
        posted.push({ ...args });
        return { ok: true };
      },
      async update(args: Record<string, unknown>) {
        updated.push({ ...args });
        return { ok: true };
      },
    },
    reactions: {
      async add(args: ReactionCall) {
        reactionCalls.push({ op: 'add', name: args.name, timestamp: args.timestamp });
        const code = options.reactionErrors?.add?.[args.name];
        if (code !== undefined) throw Object.assign(new Error(code), { data: { error: code } });
        return { ok: true };
      },
      async remove(args: ReactionCall) {
        reactionCalls.push({ op: 'remove', name: args.name, timestamp: args.timestamp });
        const code = options.reactionErrors?.remove?.[args.name];
        if (code !== undefined) throw Object.assign(new Error(code), { data: { error: code } });
        return { ok: true };
      },
    },
  };

  return { client: client as unknown as SlackWebApi, replies, posted, updated, reactionCalls, authCalls: () => authCalls };
}

const HUMAN_1: FakeMessage = { ts: '1734251000.001200', user: 'U1', text: 'The greeting should address the whole world.' };
const HUMAN_2: FakeMessage = { ts: '1734251090.007700', user: 'U2', text: 'Also the README should mention the greeting.' };
/** A bot message Slack reports with the bot's user id. */
const OWN_AS_USER: FakeMessage = { ts: '1734251033.004500', user: OWN_USER, text: 'Filed 1 task:\n- FAC-1 (tweak): Greet the whole world' };
/** A bot message Slack reports with the bot id only. */
const OWN_AS_BOT: FakeMessage = { ts: '1734251050.005500', bot_id: OWN_BOT, text: 'FAC-1: aborted at implement — implement gave up' };
/** A bot message carrying both ids. */
const OWN_AS_BOTH: FakeMessage = { ts: '1734251060.006600', user: OWN_USER, bot_id: OWN_BOT, text: 'FAC-1: pull request opened' };
const OTHER_BOT: FakeMessage = { ts: '1734251070.006900', bot_id: 'B0OTHERBOT', text: 'CI failed on main.' };

describe('Slack channel — readThread keeps the bot\'s own messages as factory posts (spec §3)', () => {
  it('returns every message in thread order, the bot\'s own marked factory, other bots\' not', async () => {
    const slack = fakeSlack({ pages: [[HUMAN_1, OWN_AS_USER, OWN_AS_BOT, OWN_AS_BOTH, OTHER_BOT, HUMAN_2]] });
    const messages = await createSlackChannel(slack.client).readThread(THREAD);
    assert.deepEqual(messages, [
      { ts: '1734251000.001200', user: 'U1', text: 'The greeting should address the whole world.' },
      { ts: OWN_AS_USER.ts, user: OWN_USER, text: OWN_AS_USER.text, factory: true },
      { ts: OWN_AS_BOT.ts, user: OWN_BOT, text: OWN_AS_BOT.text, factory: true },
      { ts: OWN_AS_BOTH.ts, user: OWN_USER, text: OWN_AS_BOTH.text, factory: true },
      { ts: '1734251070.006900', user: 'B0OTHERBOT', text: 'CI failed on main.' },
      { ts: '1734251090.007700', user: 'U2', text: 'Also the README should mention the greeting.' },
    ]);
  });

  it('a message with the bot\'s user id or bot id is marked factory; another bot\'s message and a person\'s are not', async () => {
    const read = async (message: FakeMessage): Promise<boolean | undefined> =>
      (await createSlackChannel(fakeSlack({ pages: [[message]] }).client).readThread(THREAD))[0]?.factory;
    assert.equal(await read(OWN_AS_USER), true, 'own user id');
    assert.equal(await read(OWN_AS_BOT), true, 'own bot id');
    assert.equal(await read(OWN_AS_BOTH), true, 'both ids');
    assert.equal(await read(OTHER_BOT), undefined, 'another bot');
    assert.equal(await read(HUMAN_1), undefined, 'a person');
  });

  it('a factory-posted thread root is returned first, marked factory, before a person\'s reply', async () => {
    const root: FakeMessage = { ts: THREAD.threadTs, bot_id: OWN_BOT, text: 'Overseer: FAC-3 is stuck' };
    const reply: FakeMessage = { ts: '1734251999.000100', user: 'U1', text: 'resume it' };
    const messages = await createSlackChannel(fakeSlack({ pages: [[root, reply]] }).client).readThread(THREAD);
    assert.deepEqual(messages.map((m) => [m.ts, m.factory]), [[THREAD.threadTs, true], [reply.ts, undefined]]);
  });

  it('the same message on two pages is returned once', async () => {
    const slack = fakeSlack({ pages: [[HUMAN_1, OWN_AS_BOT], [OWN_AS_BOT, HUMAN_2]] });
    const messages = await createSlackChannel(slack.client).readThread(THREAD);
    assert.deepEqual(messages.map((m) => m.ts), [HUMAN_1.ts, OWN_AS_BOT.ts, HUMAN_2.ts]);
  });

  it('the bot is recognised by its user id alone when auth.test gives no bot id, and by its bot id alone when it gives no user id', async () => {
    const byUser = fakeSlack({ pages: [[HUMAN_1, OWN_AS_USER, OTHER_BOT]], identity: { user_id: OWN_USER } });
    assert.deepEqual(
      (await createSlackChannel(byUser.client).readThread(THREAD)).map((message) => message.user),
      ['U1', OWN_USER, 'B0OTHERBOT'],
    );
    const byBot = fakeSlack({ pages: [[HUMAN_1, OWN_AS_BOT, OTHER_BOT]], identity: { bot_id: OWN_BOT } });
    assert.deepEqual(
      (await createSlackChannel(byBot.client).readThread(THREAD)).map((message) => message.user),
      ['U1', OWN_BOT, 'B0OTHERBOT'],
    );
  });

  it('asks auth.test who the bot is, once for any number of reads', async () => {
    const slack = fakeSlack({ pages: [[HUMAN_1, OWN_AS_USER]] });
    const channel = createSlackChannel(slack.client);
    assert.equal(slack.authCalls(), 0, 'building the channel calls nothing');
    assert.equal((await channel.readThread(THREAD)).length, 2);
    assert.equal((await channel.readThread(THREAD)).length, 2);
    assert.equal(slack.authCalls(), 1);
    assert.equal(slack.replies.length, 2);
  });

  it('a failing auth.test fails the read rather than returning unmarked messages; the next read asks again', async () => {
    const slack = fakeSlack({ pages: [[HUMAN_1, OWN_AS_USER]], authFailures: 1 });
    const channel = createSlackChannel(slack.client);
    await assert.rejects(channel.readThread(THREAD), /AUTH-FAILURE-MARKER/);
    assert.deepEqual(
      (await channel.readThread(THREAD)).map((message) => message.user),
      ['U1', OWN_USER],
    );
    assert.equal(slack.authCalls(), 2);
  });

  it('an auth.test answer with neither a user id nor a bot id fails the read', async () => {
    const slack = fakeSlack({ pages: [[HUMAN_1, OWN_AS_USER]], identity: {} });
    await assert.rejects(createSlackChannel(slack.client).readThread(THREAD));
  });
});

describe('Slack channel — readThread reads the whole thread, page by page (spec §3)', () => {
  const PAGES: FakeMessage[][] = [
    [HUMAN_1, OWN_AS_USER],
    [OWN_AS_BOT, OTHER_BOT],
    [HUMAN_2],
  ];

  it('follows the cursor until Slack gives none and returns the messages of every page, oldest first', async () => {
    const slack = fakeSlack({ pages: PAGES });
    const messages = await createSlackChannel(slack.client).readThread(THREAD);
    assert.deepEqual(
      messages.map((message) => message.ts),
      ['1734251000.001200', OWN_AS_USER.ts, OWN_AS_BOT.ts, '1734251070.006900', '1734251090.007700'],
    );
    assert.equal(slack.replies.length, 3);
  });

  it('every page request names the thread; the first has no cursor, each later one the cursor of the page before', async () => {
    const slack = fakeSlack({ pages: PAGES });
    await createSlackChannel(slack.client).readThread(THREAD);
    for (const call of slack.replies) {
      assert.equal(call.channel, THREAD.channel);
      assert.equal(call.ts, THREAD.threadTs);
      assert.equal(call.limit, REPLIES_PAGE_SIZE);
    }
    assert.deepEqual(
      slack.replies.map((call) => call.cursor),
      [undefined, cursorOf(1), cursorOf(2)],
    );
  });

  it('the bot\'s own messages are kept, marked factory, on every page', async () => {
    const slack = fakeSlack({ pages: [[OWN_AS_USER], [HUMAN_1, OWN_AS_BOT], [OWN_AS_BOTH, HUMAN_2]] });
    const messages = await createSlackChannel(slack.client).readThread(THREAD);
    assert.deepEqual(
      messages.map((message) => [message.user, message.factory]),
      [[OWN_USER, true], ['U1', undefined], [OWN_BOT, true], [OWN_USER, true], ['U2', undefined]],
    );
    assert.equal(slack.authCalls(), 1);
  });

  it('a single page without a cursor is one request', async () => {
    const slack = fakeSlack({ pages: [[HUMAN_1, HUMAN_2]] });
    assert.equal((await createSlackChannel(slack.client).readThread(THREAD)).length, 2);
    assert.equal(slack.replies.length, 1);
  });
});

describe('neutraliseSlackText — outgoing text (spec §2.6, §3)', () => {
  const PR_PREFIX = 'https://github.com/owner/fake/pull/';
  const PR_URL = 'https://github.com/owner/fake/pull/34';

  it('escapes &, < and >', () => {
    assert.equal(neutraliseSlackText('a & b < c > d'), 'a &amp; b &lt; c &gt; d');
    assert.equal(neutraliseSlackText('R&D && <b>bold</b>'), 'R&amp;D &amp;&amp; &lt;b&gt;bold&lt;/b&gt;');
  });

  it('leaves text without those characters as it is', () => {
    const text = 'FAC-1: aborted at implement — implement gave up: cannot find the greeting.';
    assert.equal(neutraliseSlackText(text), text);
  });

  it('text taken from a thread cannot form a mention, a channel broadcast or a labelled link', () => {
    assert.equal(neutraliseSlackText('<!channel> wake up'), '&lt;!channel&gt; wake up');
    assert.equal(neutraliseSlackText('ping <@U0123ABCD>'), 'ping &lt;@U0123ABCD&gt;');
    assert.equal(neutraliseSlackText('<https://evil.example/x|click here>'), '&lt;https://evil.example/x|click here&gt;');
  });

  it('an already escaped entity is escaped again, so it shows as typed', () => {
    assert.equal(neutraliseSlackText('&lt;!here&gt;'), '&amp;lt;!here&amp;gt;');
  });

  it('keeps a pull request link of a configured prefix clickable', () => {
    assert.equal(neutraliseSlackText(`FAC-1: pull request opened — ${PR_URL}`, [PR_PREFIX]), `FAC-1: pull request opened — <${PR_URL}>`);
  });

  it('escapes the rest of a text that holds such a link', () => {
    assert.equal(neutraliseSlackText(`<b>done</b> & open: ${PR_URL} <!channel>`, [PR_PREFIX]), `&lt;b&gt;done&lt;/b&gt; &amp; open: <${PR_URL}> &lt;!channel&gt;`);
  });

  it('sentence punctuation after the link stays outside it', () => {
    assert.equal(neutraliseSlackText(`See ${PR_URL}.`, [PR_PREFIX]), `See <${PR_URL}>.`);
    assert.equal(neutraliseSlackText(`(see ${PR_URL}), then merge`, [PR_PREFIX]), `(see <${PR_URL}>), then merge`);
  });

  it('a URL outside the configured prefixes is not made a link', () => {
    const out = neutraliseSlackText('see https://evil.example/pull/34?a=1&b=2 and <https://evil.example|label>', [PR_PREFIX]);
    assert.equal(out, 'see https://evil.example/pull/34?a=1&amp;b=2 and &lt;https://evil.example|label&gt;');
    assert.ok(!out.includes('<'), out);
  });

  it('without configured prefixes no URL is made a link', () => {
    assert.equal(neutraliseSlackText(`opened ${PR_URL}`), `opened ${PR_URL}`);
    assert.equal(neutraliseSlackText(`opened ${PR_URL}`, []), `opened ${PR_URL}`);
  });

  it('every link of a configured prefix in the text stays clickable', () => {
    const other = 'https://github.com/owner/other/pull/7';
    assert.equal(
      neutraliseSlackText(`${PR_URL} and ${other}`, [PR_PREFIX, 'https://github.com/owner/other/pull/']),
      `<${PR_URL}> and <${other}>`,
    );
  });
});

describe('neutraliseSlackText — the code block of an abort detail stays readable (spec §4.3)', () => {
  const PR_PREFIX = 'https://github.com/owner/fake/pull/';
  const PR_URL = 'https://github.com/owner/fake/pull/34';
  const FENCE = '```';
  const HEAD = 'FAC-1: aborted at prepare — baseline failed: node run-tests.js';
  const DETAIL = [
    'test exited 1',
    'not ok render.test.js: expected <div> & got <span>',
    '    at check (tests/render.test.js:3:8)',
    `  see ${PR_URL} for the earlier attempt`,
    '<!channel> 1 failed',
  ];
  /** The thread message of an abort carrying `DETAIL`. */
  const MESSAGE =
    taskEndingMessage('FAC-1', { kind: 'aborted', step: 'prepare', reason: 'baseline failed: node run-tests.js', detail: DETAIL.join('\n') }) ?? '';

  it('the message under test is the reason line followed by the fenced detail', () => {
    assert.equal(MESSAGE, [HEAD, FENCE, ...DETAIL, FENCE].join('\n'));
  });

  it('keeps both fences, every line break and the indentation of the block', () => {
    const lines = neutraliseSlackText(MESSAGE, [PR_PREFIX]).split('\n');
    assert.equal(lines.length, DETAIL.length + 3);
    assert.equal(lines[0], HEAD);
    assert.equal(lines[1], FENCE);
    assert.equal(lines[lines.length - 1], FENCE);
    assert.equal(lines[2], 'test exited 1');
    assert.equal(lines[4], '    at check (tests/render.test.js:3:8)');
  });

  it('inside the block &, < and > are escaped: Slack shows each line as the command printed it and nothing forms a mention', () => {
    const lines = neutraliseSlackText(MESSAGE, [PR_PREFIX]).split('\n');
    assert.equal(lines[3], 'not ok render.test.js: expected &lt;div&gt; &amp; got &lt;span&gt;');
    assert.equal(lines[6], '&lt;!channel&gt; 1 failed');
  });

  it('a URL inside the block stays text, also one of a configured link prefix: no link markup shows up in the code', () => {
    const out = neutraliseSlackText(MESSAGE, [PR_PREFIX]);
    assert.equal(out.split('\n')[5], `  see ${PR_URL} for the earlier attempt`);
    assert.ok(!out.includes('<'), out);
    assert.ok(!out.includes('>'), out);
  });

  it('the whole neutralised message', () => {
    assert.equal(
      neutraliseSlackText(MESSAGE, [PR_PREFIX]),
      [
        HEAD,
        FENCE,
        'test exited 1',
        'not ok render.test.js: expected &lt;div&gt; &amp; got &lt;span&gt;',
        '    at check (tests/render.test.js:3:8)',
        `  see ${PR_URL} for the earlier attempt`,
        '&lt;!channel&gt; 1 failed',
        FENCE,
      ].join('\n'),
    );
  });

  it('the text around a block is neutralised as any other text: escaped, with a configured link kept clickable', () => {
    const text = `<b>see</b> ${PR_URL}\n${FENCE}\nplain output\n${FENCE}`;
    assert.equal(neutraliseSlackText(text, [PR_PREFIX]), `&lt;b&gt;see&lt;/b&gt; <${PR_URL}>\n${FENCE}\nplain output\n${FENCE}`);
  });

  it('the channel posts an abort message with its block intact', async () => {
    const slack = fakeSlack();
    await createSlackChannel(slack.client, { linkPrefixes: [PR_PREFIX] }).post(THREAD, MESSAGE);
    assert.equal(slack.posted[0]?.text, neutraliseSlackText(MESSAGE, [PR_PREFIX]));
    assert.equal((slack.posted[0]?.text ?? '').split(FENCE).length - 1, 2);
  });
});

describe('Slack channel — post (spec §3)', () => {
  it('replies in the thread with the neutralised text', async () => {
    const slack = fakeSlack();
    await createSlackChannel(slack.client).post(THREAD, 'FAC-1: aborted at gates — <!channel> R&D');
    assert.equal(slack.posted.length, 1);
    const call = slack.posted[0];
    assert.ok(call !== undefined);
    assert.equal(call.channel, THREAD.channel);
    assert.equal(call.thread_ts, THREAD.threadTs);
    assert.equal(call.text, 'FAC-1: aborted at gates — &lt;!channel&gt; R&amp;D');
  });

  it('a pull request link of a configured prefix is posted clickable', async () => {
    const slack = fakeSlack();
    const channel = createSlackChannel(slack.client, { linkPrefixes: ['https://github.com/owner/fake/pull/'] });
    await channel.post(THREAD, 'FAC-1: pull request opened — https://github.com/owner/fake/pull/34');
    assert.equal(slack.posted[0]?.text, 'FAC-1: pull request opened — <https://github.com/owner/fake/pull/34>');
  });

  it('a long reason is posted whole (spec §4.3)', async () => {
    const reason = Array.from({ length: 40 }, (_, i) => `Sentence ${i + 1} of the reason.`).join(' ');
    assert.ok(reason.length > 600);
    const slack = fakeSlack();
    await createSlackChannel(slack.client).post(THREAD, `FAC-1: aborted at implement — ${reason}`);
    assert.equal(slack.posted[0]?.text, `FAC-1: aborted at implement — ${reason}`);
  });

  it('posting does not ask auth.test and reads nothing', async () => {
    const slack = fakeSlack();
    await createSlackChannel(slack.client).post(THREAD, 'hello');
    assert.equal(slack.authCalls(), 0);
    assert.equal(slack.replies.length, 0);
  });
});

describe('Slack channel — the mentions a post may ping (FACTORY_SPEC §4.5 sign-off)', () => {
  it('restoreMentions: only the listed user ids become live mentions again', () => {
    const neutralised = neutraliseSlackText('<@U0REQ1> and <@U0OTHER> and <!channel>');
    assert.equal(restoreMentions(neutralised, ['U0REQ1']), '<@U0REQ1> and &lt;@U0OTHER&gt; and &lt;!channel&gt;');
    assert.equal(restoreMentions(neutralised), neutralised);
  });

  it('restoreMentions: an id that is not a Slack user id is ignored', () => {
    const neutralised = neutraliseSlackText('<!channel> <@here>');
    assert.equal(restoreMentions(neutralised, ['!channel', 'here', 'C0123ABCD']), neutralised);
  });

  it('post with mentions: the requester ping stays live, anything else stays escaped', async () => {
    const slack = fakeSlack();
    await createSlackChannel(slack.client).post(THREAD, '<@U0REQ1> FAC-1: sign-off needed <@U0OTHER> <!here>', { mentions: ['U0REQ1'] });
    assert.equal(slack.posted[0]?.text, '<@U0REQ1> FAC-1: sign-off needed &lt;@U0OTHER&gt; &lt;!here&gt;');
  });

  it('post without mentions escapes every mention', async () => {
    const slack = fakeSlack();
    await createSlackChannel(slack.client).post(THREAD, '<@U0REQ1> hi');
    assert.equal(slack.posted[0]?.text, '&lt;@U0REQ1&gt; hi');
  });
});

describe('Slack channel — buttons (FAC-33)', () => {
  const BUTTONS = [
    { actionId: 'factory.plan.go', label: 'Go', value: 'v', style: 'primary' as const },
    { actionId: 'factory.plan.abandon', label: 'Abandon', value: 'v', style: 'danger' as const },
  ];

  it('post with buttons sends a section and an actions block with distinct action ids, and keeps the text', async () => {
    const slack = fakeSlack();
    await createSlackChannel(slack.client).post(THREAD, 'FAC-1: sign off', { buttons: BUTTONS });
    const call = slack.posted[0] as unknown as { text: string; blocks: { type: string; elements?: { action_id: string; text: { text: string } }[] }[] };
    assert.equal(call.text, 'FAC-1: sign off');
    assert.deepEqual(call.blocks.map((b) => b.type), ['section', 'actions']);
    assert.deepEqual(call.blocks[1]!.elements!.map((e) => [e.action_id, e.text.text]), [['factory.plan.go', 'Go'], ['factory.plan.abandon', 'Abandon']]);
  });

  it('post without buttons sends no blocks', async () => {
    const slack = fakeSlack();
    await createSlackChannel(slack.client).post(THREAD, 'hi');
    assert.equal('blocks' in (slack.posted[0] as object), false);
  });

  it('update replaces the text and sends the section only', async () => {
    const slack = fakeSlack();
    await createSlackChannel(slack.client).update!(THREAD, '1.2', 'done');
    const call = slack.updated[0] as { channel: string; ts: string; text: string; blocks: { type: string }[] };
    assert.deepEqual([call.channel, call.ts, call.text], [THREAD.channel, '1.2', 'done']);
    assert.deepEqual(call.blocks.map((b) => b.type), ['section']);
  });

  const body = (channel: string, actionId: string) => ({
    channel: { id: channel },
    container: { message_ts: '5.5' },
    message: { ts: '5.5', thread_ts: '1.1' },
    user: { id: 'U1' },
    actions: [{ action_id: actionId, value: 'x', action_ts: '9.9' }],
  });

  it('clickFrom parses a block_actions body; ignores other channels and other action ids', () => {
    const channels = new Set([THREAD.channel]);
    assert.deepEqual(clickFrom(body(THREAD.channel, 'factory.plan.go'), channels), {
      thread: { channel: THREAD.channel, threadTs: '1.1' },
      messageTs: '5.5',
      actionId: 'factory.plan.go',
      value: 'x',
      user: 'U1',
      actionTs: '9.9',
    });
    assert.equal(clickFrom(body('C0OTHER', 'factory.plan.go'), channels), undefined);
    assert.equal(clickFrom(body(THREAD.channel, 'other.thing'), channels), undefined);
  });

  it('the intake queues a click once per action_ts', async () => {
    const queue = createMentionQueue(() => undefined);
    const seen: string[] = [];
    const intake = createMentionIntake({
      channels: [THREAD.channel],
      queue,
      handlers: { onMention: async () => undefined, onClick: async (c) => void seen.push(c.actionId) },
      log: () => undefined,
    });
    await intake.click(body(THREAD.channel, 'factory.plan.go'));
    await intake.click(body(THREAD.channel, 'factory.plan.go'));
    await queue.idle();
    assert.deepEqual(seen, ['factory.plan.go']);
  });
});

describe('Slack channel — status reactions (FAC-36)', () => {
  const OTHERS = ['wrench', 'question', 'mag', 'bug', 'x', 'white_check_mark', 'rocket', 'speech_balloon'];

  it('first sight adds ant and the status on the top-level message, and removes the other six', async () => {
    const fake = fakeSlack();
    await createSlackChannel(fake.client).setStatus?.(THREAD, 'reported');
    assert.deepEqual(fake.reactionCalls, [
      { op: 'add', name: 'ant', timestamp: THREAD.threadTs },
      { op: 'add', name: 'mailbox', timestamp: THREAD.threadTs },
      ...OTHERS.map((name) => ({ op: 'remove', name, timestamp: THREAD.threadTs })),
    ]);
  });

  it('a change adds the new status and removes only the previous one; a repeat does nothing', async () => {
    const fake = fakeSlack();
    const channel = createSlackChannel(fake.client);
    await channel.setStatus?.(THREAD, 'reported');
    fake.reactionCalls.length = 0;
    await channel.setStatus?.(THREAD, 'working');
    assert.deepEqual(fake.reactionCalls.map((c) => `${c.op} ${c.name}`), ['add wrench', 'remove mailbox']);
    fake.reactionCalls.length = 0;
    await channel.setStatus?.(THREAD, 'working');
    assert.deepEqual(fake.reactionCalls, []);
  });

  it('already_reacted and no_reaction are not errors; another error rejects', async () => {
    const quiet = fakeSlack({ reactionErrors: { add: { ant: 'already_reacted', mailbox: 'already_reacted' }, remove: { wrench: 'no_reaction' } } });
    await createSlackChannel(quiet.client).setStatus?.(THREAD, 'reported');
    const broken = fakeSlack({ reactionErrors: { add: { mailbox: 'ratelimited' } } });
    await assert.rejects(createSlackChannel(broken.client).setStatus!(THREAD, 'reported'));
  });

  it('two concurrent calls on one thread end with one status emoji', async () => {
    const fake = fakeSlack();
    const channel = createSlackChannel(fake.client);
    await Promise.all([channel.setStatus!(THREAD, 'reported'), channel.setStatus!(THREAD, 'working')]);
    const shown = new Set<string>();
    for (const call of fake.reactionCalls) {
      if (call.op === 'add') shown.add(call.name);
      else shown.delete(call.name);
    }
    assert.deepEqual([...shown].sort(), ['ant', 'wrench']);
  });
});

describe('Slack channel — message reactions (FAC-7)', () => {
  it('adds and removes a reaction on the given message, not the thread root', async () => {
    const fake = fakeSlack();
    const channel = createSlackChannel(fake.client);
    await channel.addReaction!(THREAD, '222.333', 'brain');
    await channel.removeReaction!(THREAD, '222.333', 'brain');
    assert.deepEqual(fake.reactionCalls, [
      { op: 'add', name: 'brain', timestamp: '222.333' },
      { op: 'remove', name: 'brain', timestamp: '222.333' },
    ]);
  });

  it('ignores already_reacted and no_reaction; another error rejects', async () => {
    const quiet = fakeSlack({ reactionErrors: { add: { brain: 'already_reacted' }, remove: { brain: 'no_reaction' } } });
    const channel = createSlackChannel(quiet.client);
    await channel.addReaction!(THREAD, '1.2', 'brain');
    await channel.removeReaction!(THREAD, '1.2', 'brain');
    const broken = fakeSlack({ reactionErrors: { add: { brain: 'ratelimited' } } });
    await assert.rejects(createSlackChannel(broken.client).addReaction!(THREAD, '1.2', 'brain'));
  });
});

describe('Slack channel — trigger rules (FAC-43)', () => {
  const channels = { C1: 'portal', C2: 'portal', C3: 'spark' };
  const rules = compileTriggers([{ project: 'portal', match: '\\[Error report', workflow: 'product-debug' }], channels);
  const msg = (extra: Partial<MessageEvent> = {}): MessageEvent => ({ channel: 'C1', ts: '1.1', user: 'U1', text: '[Error report] checkout fails', ...extra });

  it('compileTriggers covers every channel of the project, or the one named', () => {
    assert.deepEqual([...rules[0]!.channels].sort(), ['C1', 'C2']);
    const one = compileTriggers([{ project: 'portal', channel: 'C2', match: 'x', workflow: 'change' }], channels);
    assert.deepEqual([...one[0]!.channels], ['C2']);
  });

  it('a matching top-level human message makes a mention with the workflow, in its own thread', () => {
    assert.deepEqual(triggerFrom(msg(), rules, 'UBOT'), {
      thread: { channel: 'C1', threadTs: '1.1' },
      messageTs: '1.1',
      user: 'U1',
      workflow: 'product-debug',
    });
    assert.equal(triggerFrom(msg({ thread_ts: '1.1' }), rules, 'UBOT')?.workflow, 'product-debug');
  });

  it('ignores what must not trigger', () => {
    const ignored: Partial<MessageEvent>[] = [
      { text: 'all fine' },
      { text: '' },
      { thread_ts: '0.5' },
      { bot_id: 'B1' },
      { user: undefined },
      { subtype: 'message_changed' },
      { subtype: 'bot_message' },
      { channel: 'C3' },
      { channel: 'C9' },
      { text: '<@UBOT> [Error report] x' },
    ];
    for (const extra of ignored) assert.equal(triggerFrom(msg(extra), rules, 'UBOT'), undefined, JSON.stringify(extra));
  });

  it('skips any user mention when the bot id is unknown', () => {
    assert.equal(triggerFrom(msg({ text: '[Error report] <@U2>' }), rules, undefined), undefined);
  });
});

describe('Slack intake — interactive sessions (FAC-3)', () => {
  function rig(owned: boolean) {
    const relayed: { ts: string; user: string; text: string }[] = [];
    const reactions: unknown[] = [];
    const queued: string[] = [];
    const received: string[] = [];
    const queue = createMentionQueue(() => undefined);
    const intake = createMentionIntake({
      channels: [THREAD.channel],
      queue,
      handlers: { onMention: async (m) => void queued.push(m.messageTs), onReceived: async (m) => void received.push(m.messageTs) },
      log: () => undefined,
      sessions: {
        owns: (t) => owned && t.channel === THREAD.channel && t.threadTs === THREAD.threadTs,
        relay: (m) => void relayed.push({ ts: m.ts, user: m.user, text: m.text }),
        reaction: (e) => void reactions.push(e),
      },
    });
    return { intake, queue, relayed, reactions, queued, received };
  }

  it('relays a mention and a plain thread reply of a session thread, and queues neither', async () => {
    const r = rig(true);
    await r.intake.receive({ channel: THREAD.channel, ts: '1.2', thread_ts: THREAD.threadTs, user: 'U2', text: '<@UBOT> look at the disk' });
    await r.intake.message({ channel: THREAD.channel, ts: '1.3', thread_ts: THREAD.threadTs, user: 'U3', text: 'and the logs' });
    await r.queue.idle();
    assert.deepEqual(r.relayed, [
      { ts: '1.2', user: 'U2', text: '<@UBOT> look at the disk' },
      { ts: '1.3', user: 'U3', text: 'and the logs' },
    ]);
    assert.deepEqual(r.queued, []);
    assert.deepEqual(r.received, []);
  });

  it('does not relay bot messages, edits or replies of another thread', async () => {
    const r = rig(true);
    await r.intake.message({ channel: THREAD.channel, ts: '1.3', thread_ts: THREAD.threadTs, bot_id: 'B1', text: 'bot' });
    await r.intake.message({ channel: THREAD.channel, ts: '1.4', thread_ts: THREAD.threadTs, user: 'U1', subtype: 'message_changed', text: 'edit' });
    await r.intake.message({ channel: THREAD.channel, ts: '1.5', thread_ts: '9.9', user: 'U1', text: 'elsewhere' });
    assert.deepEqual(r.relayed, []);
  });

  it('a thread without a session keeps the mention path', async () => {
    const r = rig(false);
    await r.intake.receive({ channel: THREAD.channel, ts: '1.2', thread_ts: THREAD.threadTs, user: 'U2', text: 'hi' });
    await r.intake.message({ channel: THREAD.channel, ts: '1.3', thread_ts: THREAD.threadTs, user: 'U3', text: 'reply' });
    await r.queue.idle();
    assert.deepEqual(r.relayed, []);
    assert.deepEqual(r.queued, ['1.2']);
  });

  it('reactionFrom reads reactions on messages of configured channels only', () => {
    const channels = new Set([THREAD.channel]);
    const event = { user: 'U1', reaction: 'octagonal_sign', item: { type: 'message', channel: THREAD.channel, ts: THREAD.threadTs } };
    assert.deepEqual(reactionFrom(event, channels), { channel: THREAD.channel, itemTs: THREAD.threadTs, user: 'U1', reaction: 'octagonal_sign' });
    assert.equal(reactionFrom({ ...event, item: { type: 'file', channel: THREAD.channel, ts: '1' } }, channels), undefined);
    assert.equal(reactionFrom({ ...event, item: { ...event.item, channel: 'C9' } }, channels), undefined);
    assert.equal(reactionFrom({ ...event, user: undefined }, channels), undefined);
  });

  it('userName gives the display name, then the real name, then the id', async () => {
    const users: Record<string, unknown> = {
      U1: { profile: { display_name: 'ann' }, real_name: 'Ann A' },
      U2: { profile: { display_name: '' }, real_name: 'Bob B' },
    };
    const client = {
      users: {
        async info({ user }: { user: string }) {
          if (users[user] === undefined) throw new Error('user_not_found');
          return { ok: true, user: users[user] };
        },
      },
    } as unknown as SlackWebApi;
    const channel = createSlackChannel(client);
    assert.equal(await channel.userName?.('U1'), 'ann');
    assert.equal(await channel.userName?.('U2'), 'Bob B');
    assert.equal(await channel.userName?.('U3'), 'U3');
  });
});

describe('mention control flags', () => {
  const channels = new Set([THREAD.channel]);
  it('mentionFrom sets flags only for a leading /factory', () => {
    const base = { channel: THREAD.channel, ts: '1.2', user: 'U2' };
    assert.deepEqual(mentionFrom({ ...base, text: '<@UBOT> /factory debug' }, channels)?.flags, ['factory']);
    assert.equal(mentionFrom({ ...base, text: '<@UBOT> debug' }, channels)?.flags, undefined);
  });
  it('deferred mentions round-trip flags and old lines still parse', async () => {
    const { mkdtemp } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const file = join(await mkdtemp(join(tmpdir(), 'flags-')), 'd.jsonl');
    const m = { thread: THREAD, messageTs: '1.2', user: 'U2', flags: ['factory'] };
    await appendDeferredMention(file, m);
    const { readFile } = await import('node:fs/promises');
    const text = await readFile(file, 'utf8');
    assert.deepEqual(parseDeferredMentions(text, () => undefined), [m]);
    const old = JSON.stringify({ thread: THREAD, messageTs: '1.3', user: 'U2' });
    assert.deepEqual(parseDeferredMentions(old, () => undefined), [{ thread: THREAD, messageTs: '1.3', user: 'U2' }]);
  });
});
