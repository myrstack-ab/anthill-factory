import { FACTORY_PROJECT } from './factory-project.js';

/** Where a mention is handled: the project whose pipeline runs it. */
export interface MentionTarget { project: string | undefined }
/** What a handler may consult: the projects that have a loaded pipeline. */
export interface FlagEnv { projects: ReadonlySet<string> }
export type FlagResult = { kind: 'continue'; target: MentionTarget } | { kind: 'refuse'; reason: string };
export type FlagHandler = (target: MentionTarget, env: FlagEnv) => FlagResult;
export type FlagRegistry = ReadonlyMap<string, FlagHandler>;

const LEADING_MENTION = /^\s*<@[A-Z0-9]+(?:\|[^>]*)?>/i;
const FLAG_TOKEN = /^\s+\/([A-Za-z][A-Za-z0-9-]*)(?=\s|$)/;
const BARE_FLAG_TOKEN = /^\s*\/([A-Za-z][A-Za-z0-9-]*)(?=\s|$)/;

/** Reads the registered `/flag` tokens right after the bot mention. Without a flag, `rest` is `text` unchanged. */
export function parseControlFlags(text: string, registry: Pick<FlagRegistry, 'has'>): { flags: string[]; rest: string } {
  const mention = LEADING_MENTION.exec(text);
  let pos = mention === null ? 0 : mention[0].length;
  const flags: string[] = [];
  for (;;) {
    const m = (mention === null && flags.length === 0 ? BARE_FLAG_TOKEN : FLAG_TOKEN).exec(text.slice(pos));
    if (m === null) break;
    const name = (m[1] ?? '').toLowerCase();
    if (!registry.has(name)) break;
    if (!flags.includes(name)) flags.push(name);
    pos += m[0].length;
  }
  if (flags.length === 0) return { flags, rest: text };
  return { flags, rest: text.slice(pos).trimStart() };
}

/** Runs the handlers in flag order, each given the previous target; stops at the first refusal. */
export function applyControlFlags(flags: readonly string[], registry: FlagRegistry, target: MentionTarget, env: FlagEnv): FlagResult {
  let current = target;
  for (const name of flags) {
    const handler = registry.get(name);
    if (handler === undefined) continue;
    const result = handler(current, env);
    if (result.kind === 'refuse') return result;
    current = result.target;
  }
  return { kind: 'continue', target: current };
}

export const FACTORY_FLAG = 'factory';

/** The failure text when `/factory` cannot run. */
export function factoryUnavailable(): string {
  return `\`/${FACTORY_FLAG}\` could not run: the factory project (${FACTORY_PROJECT}) is not configured or not reachable here. Map a channel to it in factory.yml \`slack.channels\`. Nothing was started.`;
}

/** `/factory`: handle the mention in the factory project's context. */
export const factoryFlag: FlagHandler = (_target, env) =>
  env.projects.has(FACTORY_PROJECT)
    ? { kind: 'continue', target: { project: FACTORY_PROJECT } }
    : { kind: 'refuse', reason: factoryUnavailable() };

export const CONTROL_FLAGS: FlagRegistry = new Map([[FACTORY_FLAG, factoryFlag]]);
