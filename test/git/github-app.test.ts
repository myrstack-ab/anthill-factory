import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createVerify, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  GitHubAppConfigError,
  appJwt,
  createGitHubApp,
  githubEnv,
  setGitHubApp,
  takeGitHubAppConfig,
} from '../../src/git/github-app.js';
import type { GitHubAppConfig } from '../../src/git/github-app.js';
import { agentEnv } from '../../src/agents/runner.js';

const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});
const config: GitHubAppConfig = { appId: '42', privateKey };
const HOUR = 60 * 60_000;

interface Call {
  method: string;
  path: string;
  auth: string | undefined;
}

/** A fake api.github.com: two installations, tokens numbered in mint order, expiring an hour after `now`. */
function fakeGitHub(clock: { now: number }) {
  const calls: Call[] = [];
  let minted = 0;
  const fetchFn = (async (url: string | URL, init?: RequestInit) => {
    const path = String(url).replace('https://api.github.com', '');
    const method = init?.method ?? 'GET';
    const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
    calls.push({ method, path, auth });
    const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status });
    if (path.startsWith('/app/installations?')) {
      return json([
        { id: 1, account: { login: 'myrstack-ab' } },
        { id: 2, account: { login: 'Dwight-D' } },
      ]);
    }
    const mint = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(path);
    if (mint && method === 'POST') {
      minted++;
      return json({ token: `tok-${mint[1]}-${minted}`, expires_at: new Date(clock.now + HOUR).toISOString() });
    }
    if (path === '/app') return json({ slug: 'anthill-factory' });
    if (path === '/users/anthill-factory%5Bbot%5D') return json({ id: 777 });
    return json({ message: 'Not Found' }, 404);
  }) as typeof fetch;
  return { calls, fetchFn };
}

function gitConfig(env: Record<string, string>): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (let i = 0; i < Number(env.GIT_CONFIG_COUNT); i++) out.push([env[`GIT_CONFIG_KEY_${i}`]!, env[`GIT_CONFIG_VALUE_${i}`]!]);
  return out;
}

describe('appJwt', () => {
  it('is RS256-signed with the private key and carries iat, exp and iss', () => {
    const now = Date.UTC(2026, 0, 1);
    const [header, payload, signature] = appJwt(config, now).split('.');
    assert.deepEqual(JSON.parse(Buffer.from(header!, 'base64url').toString()), { alg: 'RS256', typ: 'JWT' });
    const claims = JSON.parse(Buffer.from(payload!, 'base64url').toString());
    assert.deepEqual(claims, { iat: now / 1000 - 60, exp: now / 1000 + 540, iss: '42' });
    const ok = createVerify('RSA-SHA256').update(`${header}.${payload}`).verify(publicKey, Buffer.from(signature!, 'base64url'));
    assert.equal(ok, true);
  });
});

describe('createGitHubApp', () => {
  it('gives every installed owner a token header and an SSH rewrite, and GH_TOKEN for the given owner', async () => {
    const clock = { now: Date.UTC(2026, 0, 1) };
    const gh = fakeGitHub(clock);
    const app = createGitHubApp(config, { fetch: gh.fetchFn, now: () => clock.now });
    const env = await app.env('myrstack-ab');
    assert.equal(env.GH_TOKEN, 'tok-1-1');
    const basic = (t: string): string => `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${t}`).toString('base64')}`;
    assert.deepEqual(gitConfig(env), [
      ['http.https://github.com/myrstack-ab/.extraheader', basic('tok-1-1')],
      ['url.https://github.com/myrstack-ab/.insteadOf', 'git@github.com:myrstack-ab/'],
      ['url.https://github.com/myrstack-ab/.insteadOf', 'ssh://git@github.com/myrstack-ab/'],
      ['http.https://github.com/Dwight-D/.extraheader', basic('tok-2-2')],
      ['url.https://github.com/Dwight-D/.insteadOf', 'git@github.com:Dwight-D/'],
      ['url.https://github.com/Dwight-D/.insteadOf', 'ssh://git@github.com/Dwight-D/'],
    ]);
    assert.ok(gh.calls.every((c) => c.auth?.startsWith('Bearer ')));
  });

  it('sets no GH_TOKEN for an owner without an installation, nor without an owner', async () => {
    const clock = { now: 0 };
    const app = createGitHubApp(config, { fetch: fakeGitHub(clock).fetchFn, now: () => clock.now });
    assert.equal((await app.env('someone-else')).GH_TOKEN, undefined);
    assert.equal((await app.env()).GH_TOKEN, undefined);
  });

  it('caches tokens until five minutes before they expire', async () => {
    const clock = { now: Date.UTC(2026, 0, 1) };
    const gh = fakeGitHub(clock);
    const app = createGitHubApp(config, { fetch: gh.fetchFn, now: () => clock.now });
    await app.env('myrstack-ab');
    clock.now += HOUR - 6 * 60_000;
    assert.equal((await app.env('myrstack-ab')).GH_TOKEN, 'tok-1-1');
    clock.now += 2 * 60_000;
    assert.equal((await app.env('myrstack-ab')).GH_TOKEN, 'tok-1-3');
  });

  it('mints once for concurrent requests', async () => {
    const clock = { now: 0 };
    const gh = fakeGitHub(clock);
    const app = createGitHubApp(config, { fetch: gh.fetchFn, now: () => clock.now });
    await Promise.all([app.env('myrstack-ab'), app.env('myrstack-ab'), app.env()]);
    assert.equal(gh.calls.filter((c) => c.method === 'POST').length, 2);
    assert.equal(gh.calls.filter((c) => c.path.startsWith('/app/installations?')).length, 1);
  });

  it('names the bot user as the commit identity', async () => {
    const clock = { now: 0 };
    const app = createGitHubApp(config, { fetch: fakeGitHub(clock).fetchFn, now: () => clock.now });
    assert.deepEqual(await app.identity(), {
      name: 'anthill-factory[bot]',
      email: '777+anthill-factory[bot]@users.noreply.github.com',
    });
  });

  it('reports a failed request with its endpoint, status and message', async () => {
    const failing = (async () => new Response(JSON.stringify({ message: 'Bad credentials' }), { status: 401 })) as typeof fetch;
    const app = createGitHubApp(config, { fetch: failing });
    await assert.rejects(app.env(), /GET \/app\/installations\?per_page=100&page=1 failed \(HTTP 401\): Bad credentials/);
  });
});

describe('githubEnv', () => {
  it('is empty without a registered app', async () => {
    setGitHubApp(undefined);
    assert.deepEqual(await githubEnv('myrstack-ab'), {});
  });
});

describe('takeGitHubAppConfig', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gh-app-'));
  writeFileSync(join(dir, 'key.pem'), privateKey);
  writeFileSync(join(dir, 'not-a-key.pem'), 'hello');

  it('reads both variables, resolves the key path against the base directory and removes them', () => {
    const env: Record<string, string | undefined> = { GITHUB_APP_ID: '42', GITHUB_APP_PRIVATE_KEY_PATH: 'key.pem', OTHER: 'x' };
    assert.deepEqual(takeGitHubAppConfig(env, dir), { appId: '42', privateKey });
    assert.deepEqual(env, { OTHER: 'x' });
  });

  it('is undefined when neither is set', () => {
    assert.equal(takeGitHubAppConfig({}, dir), undefined);
  });

  it('rejects one variable without the other, a non-numeric id and a bad key file', () => {
    assert.throws(() => takeGitHubAppConfig({ GITHUB_APP_ID: '42' }, dir), GitHubAppConfigError);
    assert.throws(() => takeGitHubAppConfig({ GITHUB_APP_PRIVATE_KEY_PATH: 'key.pem' }, dir), GitHubAppConfigError);
    assert.throws(() => takeGitHubAppConfig({ GITHUB_APP_ID: 'abc', GITHUB_APP_PRIVATE_KEY_PATH: 'key.pem' }, dir), GitHubAppConfigError);
    assert.throws(() => takeGitHubAppConfig({ GITHUB_APP_ID: '42', GITHUB_APP_PRIVATE_KEY_PATH: 'missing.pem' }, dir), /cannot read/);
    assert.throws(() => takeGitHubAppConfig({ GITHUB_APP_ID: '42', GITHUB_APP_PRIVATE_KEY_PATH: 'not-a-key.pem' }, dir), /not a PEM/);
  });
});

describe('agentEnv', () => {
  it('drops the GitHub App variables and git environment config', () => {
    const env = agentEnv({
      PATH: '/bin',
      GITHUB_APP_ID: '42',
      GITHUB_APP_PRIVATE_KEY_PATH: 'k.pem',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'http.extraheader',
      GIT_CONFIG_VALUE_0: 'secret',
      GH_TOKEN: 't',
    });
    assert.deepEqual(env, { PATH: '/bin' });
  });

  it('also drops lower-case and GITHUB_TOKEN variants', () => {
    assert.deepEqual(agentEnv({ PATH: '/bin', gh_token: 't', GITHUB_TOKEN: 't', github_app_id: '1' }), { PATH: '/bin' });
  });
});
