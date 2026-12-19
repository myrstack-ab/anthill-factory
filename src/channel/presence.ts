/** The "Anthill factory online. Running on <user>@<host>" / "Anthill factory offline. Was running on <user>@<host>" messages posted in every project channel (FAC-37, FAC-1). */
import { hostname, userInfo } from 'node:os';
import type { ProjectConfig } from '../config.js';
import type { Channel } from './channel.js';

export const ONLINE_PREFIX = 'Anthill factory online. Running on';
export const ISSUES_OFF_NOTE = '(issue listening is off)';
export const OFFLINE_PREFIX = 'Anthill factory offline. Was running on';
export const ANNOUNCE_TIMEOUT_MS = 10_000;
/** Set to `update` by the watch on a listener it respawns after a self-update drain. */
export const RESTART_ENV = 'FACTORY_LISTENER_RESTART';

export interface Announcement {
  channel: string;
  text: string;
}

export function onlineHeadline(identity: string): string {
  return `${ONLINE_PREFIX} ${identity}`;
}

export function offlineMessage(identity: string): string {
  return `${OFFLINE_PREFIX} ${identity}`;
}

/** `user@host` of the running process. */
export function processIdentity(): string {
  let user: string;
  try {
    user = userInfo().username;
  } catch {
    user = process.env.USER ?? process.env.USERNAME ?? 'unknown';
  }
  return `${user}@${hostname()}`;
}

/** The online text for one project: the headline, then one summary line. */
export function onlineMessage(name: string, project: ProjectConfig, identity: string): string {
  const issues = project.githubIssues;
  const on = issues !== undefined && issues.enabled;
  const base = onlineHeadline(identity);
  const headline = on ? base : `${base} ${ISSUES_OFF_NOTE}`;
  const issueText = on ? `issues: ${issues.label} / ${issues.intervalMinutes} min` : 'issues: off';
  return `${headline}\n${name} · ${project.repo}@${project.base} · ${issueText}`;
}

export function isUpdateRestart(env: NodeJS.ProcessEnv): boolean {
  return env[RESTART_ENV] === 'update';
}

/** One online announcement per channel id; none after a self-update restart. */
export function onlineAnnouncements(
  channels: Readonly<Record<string, string>>,
  projects: ReadonlyMap<string, ProjectConfig>,
  env: NodeJS.ProcessEnv,
  identity: string,
): Announcement[] {
  if (isUpdateRestart(env)) return [];
  const result: Announcement[] = [];
  for (const [channel, name] of Object.entries(channels)) {
    const project = projects.get(name);
    if (project !== undefined) result.push({ channel, text: onlineMessage(name, project, identity) });
  }
  return result;
}

export function offlineAnnouncements(channels: Readonly<Record<string, string>>, identity: string): Announcement[] {
  return Object.keys(channels).map((channel) => ({ channel, text: offlineMessage(identity) }));
}

/** Posts each announcement top-level, all in parallel. Never rejects; failures and timeouts are logged. */
export async function announce(
  channel: Pick<Channel, 'open'>,
  announcements: readonly Announcement[],
  log: (line: string) => void,
  timeoutMs: number = ANNOUNCE_TIMEOUT_MS,
): Promise<void> {
  if (announcements.length === 0) return;
  const open = channel.open?.bind(channel);
  if (open === undefined) {
    log('presence: could not post — this channel cannot open top-level messages');
    return;
  }
  await Promise.all(
    announcements.map(async ({ channel: id, text }) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const timeout = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`no answer within ${timeoutMs} ms`)), timeoutMs);
        });
        await Promise.race([open(id, text), timeout]);
      } catch (err) {
        log(`presence: could not post in ${id} — ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    }),
  );
}
