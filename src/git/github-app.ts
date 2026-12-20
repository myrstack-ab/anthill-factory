/**
 * GitHub App authentication (docs/specs/github-app.md): installation tokens for the factory's own network git
 * commands and `gh` calls, and the app's bot identity for its commits.
 */
import { createSign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export const GITHUB_APP_ID = 'GITHUB_APP_ID';
export const GITHUB_APP_PRIVATE_KEY_PATH = 'GITHUB_APP_PRIVATE_KEY_PATH';

const API = 'https://api.github.com';
/** A cached token is replaced this long before it expires. */
const REFRESH_MARGIN_MS = 5 * 60_000;
/** An owner missing from the installation list re-reads it at most this often. */
const RELIST_INTERVAL_MS = 60_000;

export class GitHubAppConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GitHubAppConfigError';
  }
}

export interface GitHubAppConfig {
  appId: string;
  /** The private key, PEM. */
  privateKey: string;
}

/**
 * Reads `GITHUB_APP_ID` and `GITHUB_APP_PRIVATE_KEY_PATH` (resolved against `baseDir`) and removes both
 * from `env`. Undefined when neither is set; throws `GitHubAppConfigError` when only one is set or the key
 * file cannot be read.
 */
export function takeGitHubAppConfig(
  env: Record<string, string | undefined> = process.env,
  baseDir: string = process.cwd(),
): GitHubAppConfig | undefined {
  const appId = env[GITHUB_APP_ID]?.trim() || undefined;
  const keyPath = env[GITHUB_APP_PRIVATE_KEY_PATH]?.trim() || undefined;
  delete env[GITHUB_APP_ID];
  delete env[GITHUB_APP_PRIVATE_KEY_PATH];
  if (appId === undefined && keyPath === undefined) return undefined;
  if (appId === undefined) throw new GitHubAppConfigError(`${GITHUB_APP_ID} is not set, but ${GITHUB_APP_PRIVATE_KEY_PATH} is`);
  if (keyPath === undefined) throw new GitHubAppConfigError(`${GITHUB_APP_PRIVATE_KEY_PATH} is not set, but ${GITHUB_APP_ID} is`);
  if (!/^\d+$/.test(appId)) throw new GitHubAppConfigError(`${GITHUB_APP_ID} is not a numeric App ID: ${appId}`);
  let privateKey: string;
  try {
    privateKey = readFileSync(resolve(baseDir, keyPath), 'utf8');
  } catch (err) {
    throw new GitHubAppConfigError(
      `${GITHUB_APP_PRIVATE_KEY_PATH}: cannot read ${resolve(baseDir, keyPath)}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!privateKey.includes('PRIVATE KEY-----')) {
    throw new GitHubAppConfigError(`${GITHUB_APP_PRIVATE_KEY_PATH}: ${resolve(baseDir, keyPath)} is not a PEM private key`);
  }
  return { appId, privateKey };
}

function base64url(data: string | Buffer): string {
  return Buffer.from(data).toString('base64url');
}

/** The app JWT: RS256, `iat` now − 60 s, `exp` now + 9 min, `iss` the App ID. */
export function appJwt(config: GitHubAppConfig, nowMs: number): string {
  const now = Math.floor(nowMs / 1000);
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = base64url(JSON.stringify({ iat: now - 60, exp: now + 9 * 60, iss: config.appId }));
  const signature = createSign('RSA-SHA256').update(`${header}.${payload}`).sign(config.privateKey);
  return `${header}.${payload}.${base64url(signature)}`;
}

export interface CommitIdentity {
  name: string;
  email: string;
}

export interface GitHubApp {
  /** The environment additions of one network git or `gh` command (spec: "Where the token goes"). */
  env(owner?: string): Promise<Record<string, string>>;
  /** The bot user's commit identity. */
  identity(): Promise<CommitIdentity>;
}

export interface GitHubAppDeps {
  fetch?: typeof fetch;
  now?: () => number;
}

interface CachedToken {
  token: string;
  expiresAt: number;
}

/** Builds the app client. Effects: requests to api.github.com. */
export function createGitHubApp(config: GitHubAppConfig, deps: GitHubAppDeps = {}): GitHubApp {
  const doFetch = deps.fetch ?? fetch;
  const now = deps.now ?? Date.now;

  let installations: Map<string, number> | undefined;
  let listedAt = -Infinity;
  let listing: Promise<Map<string, number>> | undefined;
  const tokens = new Map<number, CachedToken>();
  const minting = new Map<number, Promise<CachedToken>>();
  let identity: Promise<CommitIdentity> | undefined;

  async function request(method: string, path: string, auth: string | undefined): Promise<unknown> {
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'anthill-factory',
    };
    if (auth !== undefined) headers.Authorization = auth;
    const response = await doFetch(`${API}${path}`, { method, headers });
    const text = await response.text();
    if (!response.ok) {
      let message = text.trim().slice(0, 300);
      try {
        const body = JSON.parse(text) as { message?: unknown };
        if (typeof body.message === 'string') message = body.message;
      } catch {
        // not JSON
      }
      throw new Error(`GitHub App: ${method} ${path} failed (HTTP ${response.status}): ${message}`);
    }
    return JSON.parse(text) as unknown;
  }

  const asApp = (method: string, path: string): Promise<unknown> => request(method, path, `Bearer ${appJwt(config, now())}`);

  async function list(): Promise<Map<string, number>> {
    listing ??= (async () => {
      const found = new Map<string, number>();
      for (let page = 1; ; page++) {
        const batch = (await asApp('GET', `/app/installations?per_page=100&page=${page}`)) as Array<{
          id: number;
          account?: { login?: string } | null;
        }>;
        for (const inst of batch) if (inst.account?.login) found.set(inst.account.login, inst.id);
        if (batch.length < 100) break;
      }
      installations = found;
      listedAt = now();
      return found;
    })().finally(() => {
      listing = undefined;
    });
    return listing;
  }

  async function installationsFor(owner: string | undefined): Promise<Map<string, number>> {
    if (installations === undefined) return list();
    if (owner !== undefined && !hasOwner(installations, owner) && now() - listedAt >= RELIST_INTERVAL_MS) return list();
    return installations;
  }

  async function token(id: number): Promise<string> {
    const cached = tokens.get(id);
    if (cached !== undefined && cached.expiresAt - REFRESH_MARGIN_MS > now()) return cached.token;
    let pending = minting.get(id);
    if (pending === undefined) {
      pending = (async () => {
        const body = (await asApp('POST', `/app/installations/${id}/access_tokens`)) as { token: string; expires_at: string };
        const fresh = { token: body.token, expiresAt: Date.parse(body.expires_at) };
        tokens.set(id, fresh);
        return fresh;
      })().finally(() => minting.delete(id));
      minting.set(id, pending);
      // Minting is the moment to notice installations added or removed since.
      if (cached !== undefined) void list().catch(() => undefined);
    }
    return (await pending).token;
  }

  return {
    async env(owner) {
      const insts = await installationsFor(owner);
      const entries: Array<[string, string]> = [];
      const env: Record<string, string> = {};
      for (const [login, id] of insts) {
        const t = await token(id);
        const base = `https://github.com/${login}/`;
        entries.push([`http.${base}.extraheader`, `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${t}`).toString('base64')}`]);
        entries.push([`url.${base}.insteadOf`, `git@github.com:${login}/`]);
        entries.push([`url.${base}.insteadOf`, `ssh://git@github.com/${login}/`]);
        if (owner !== undefined && login.toLowerCase() === owner.toLowerCase()) env.GH_TOKEN = t;
      }
      env.GIT_CONFIG_COUNT = String(entries.length);
      entries.forEach(([key, value], i) => {
        env[`GIT_CONFIG_KEY_${i}`] = key;
        env[`GIT_CONFIG_VALUE_${i}`] = value;
      });
      return env;
    },

    identity() {
      identity ??= (async () => {
        const app = (await asApp('GET', '/app')) as { slug: string };
        const login = `${app.slug}[bot]`;
        const user = (await request('GET', `/users/${encodeURIComponent(login)}`, undefined)) as { id: number };
        return { name: login, email: `${user.id}+${login}@users.noreply.github.com` };
      })();
      identity.catch(() => {
        identity = undefined;
      });
      return identity;
    },
  };
}

function hasOwner(map: Map<string, number>, owner: string): boolean {
  const lower = owner.toLowerCase();
  for (const login of map.keys()) if (login.toLowerCase() === lower) return true;
  return false;
}

// ---- Process-wide registration ----

let registered: GitHubApp | undefined;

/** Registers the app client every network git and `gh` command of this process uses; undefined clears it. */
export function setGitHubApp(app: GitHubApp | undefined): void {
  registered = app;
}

/** Reads the app configuration from `env` and registers a client when there is one. Returns whether it did. */
export function registerGitHubAppFromEnv(
  env: Record<string, string | undefined> = process.env,
  baseDir: string = process.cwd(),
): boolean {
  const config = takeGitHubAppConfig(env, baseDir);
  setGitHubApp(config === undefined ? undefined : createGitHubApp(config));
  return config !== undefined;
}

/** The environment additions of one network git or `gh` command; `{}` when no app is registered. */
export function githubEnv(owner?: string): Promise<Record<string, string>> {
  return registered === undefined ? Promise.resolve({}) : registered.env(owner);
}

/** The registered app's bot identity; undefined when no app is registered. */
export function githubAppIdentity(): Promise<CommitIdentity | undefined> {
  return registered === undefined ? Promise.resolve(undefined) : registered.identity();
}

/** The owner of a GitHub `owner/name` repository. */
export function repoOwner(repo: string): string {
  return repo.split('/')[0] ?? repo;
}
