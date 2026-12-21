import { z } from 'zod';
import { projectConfigSchema } from './config.js';

/** Where the generated reference of `projects/<name>.yml` is checked in. */
export const CONFIG_REFERENCE_FILE = 'docs/spec/08.1-project-config-reference.md';

export interface ConfigEntry {
  path: string;
  type: string;
  required: boolean;
  values?: string[];
  default?: unknown;
  description: string;
  constraints: string[];
}

type Json = Record<string, unknown>;

const KNOWN = new Set([
  'type', 'properties', 'required', 'additionalProperties', 'description', 'default', 'enum', 'items',
  'pattern', 'minLength', 'minimum', 'exclusiveMinimum', 'maximum', 'minItems', '$schema',
]);

function isObj(v: unknown): v is Json {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function scalarType(node: Json, path: string): string {
  const t = node['type'];
  if (t === 'integer' || t === 'string' || t === 'number' || t === 'boolean') return t;
  throw new Error(`config reference: unsupported node type at ${path}: ${JSON.stringify(t)}`);
}

function constraintsOf(node: Json): string[] {
  const out: string[] = [];
  if (typeof node['pattern'] === 'string') {
    out.push(node['pattern'] === '^[^/\\s]+\\/[^/\\s]+$' ? 'matches `owner/name`' : `matches \`${node['pattern']}\``);
  }
  if (node['minLength'] === 1) out.push('non-empty');
  if (node['exclusiveMinimum'] === 0) out.push(node['type'] === 'integer' ? 'positive integer' : 'positive number');
  else if (typeof node['minimum'] === 'number') out.push(`at least ${node['minimum']}`);
  if (typeof node['minItems'] === 'number') out.push(`at least ${node['minItems']} item${node['minItems'] === 1 ? '' : 's'}`);
  return out;
}

function walk(node: Json, path: string, required: boolean, out: ConfigEntry[]): void {
  const where = path === '' ? '(root)' : path;
  for (const k of Object.keys(node)) {
    if (!KNOWN.has(k)) throw new Error(`config reference: unsupported schema keyword "${k}" at ${where}`);
  }
  const description = node['description'];
  if (path !== '' && (typeof description !== 'string' || description.trim() === '')) {
    throw new Error(`config reference: no description at ${path}`);
  }
  const t = node['type'];
  let type: string;
  let values: string[] | undefined;
  const constraints = constraintsOf(node);
  if (t === 'object') {
    type = 'block';
  } else if (t === 'array') {
    const items = node['items'];
    if (!isObj(items)) throw new Error(`config reference: array without items at ${where}`);
    type = `list of ${scalarType(items, where)}`;
    if (Array.isArray(items['enum'])) values = items['enum'].map(String);
    else constraints.push(...constraintsOf(items));
  } else {
    type = scalarType(node, where);
    if (Array.isArray(node['enum'])) values = node['enum'].map(String);
  }
  if (path !== '') {
    out.push({
      path,
      type,
      required,
      ...(values !== undefined ? { values } : {}),
      ...('default' in node ? { default: node['default'] } : {}),
      description: (description as string).trim(),
      constraints,
    });
  }
  if (t === 'object') {
    const props = node['properties'];
    if (!isObj(props)) throw new Error(`config reference: object without properties at ${where}`);
    const req = Array.isArray(node['required']) ? (node['required'] as string[]) : [];
    for (const [key, child] of Object.entries(props)) {
      if (!isObj(child)) throw new Error(`config reference: bad node at ${path === '' ? key : `${path}.${key}`}`);
      walk(child, path === '' ? key : `${path}.${key}`, req.includes(key), out);
    }
  }
}

/** Entries of a JSON schema (exported for tests); throws, naming the path, on a shape or an undescribed key it cannot render. */
export function entriesOf(jsonSchema: unknown): ConfigEntry[] {
  if (!isObj(jsonSchema)) throw new Error('config reference: schema is not an object');
  const out: ConfigEntry[] = [];
  walk(jsonSchema, '', true, out);
  return out;
}

const HEADER = [
  '# 8.1 Project config reference',
  '',
  'Every key of `projects/<name>.yml`. Generated from `projectConfigSchema` in `src/config.ts` by `npm run config-reference`; do not edit by hand.',
  '',
  'Unknown keys are rejected. Use only the paths listed here and only the values they allow.',
  '',
];

/** The Markdown reference for a JSON schema (exported for tests). */
export function renderReference(jsonSchema: unknown): string {
  const lines = [...HEADER];
  for (const e of entriesOf(jsonSchema)) {
    const facts: string[] = [e.required ? 'required' : 'optional'];
    if (e.values !== undefined) {
      const list = e.values.map((v) => `\`${v}\``).join(', ');
      facts.push(e.type === 'string' ? `one of ${list}` : `${e.type}; each one of ${list}`);
    } else {
      facts.push(e.type);
    }
    if (e.constraints.length > 0) facts.push(e.constraints.join(', '));
    let head = `${facts.join('; ')}.`;
    if (e.default !== undefined) head += ` Default \`${JSON.stringify(e.default)}\`.`;
    lines.push(`- \`${e.path}\` — ${head} — ${e.description}`);
  }
  return `${lines.join('\n')}\n`;
}

function projectJsonSchema(): unknown {
  return z.toJSONSchema(projectConfigSchema, { io: 'input' });
}

/** Every key path of the reference with its facts. */
export function projectConfigEntries(): ConfigEntry[] {
  return entriesOf(projectJsonSchema());
}

/** The Markdown reference of projects/<name>.yml, generated from projectConfigSchema. */
export function projectConfigReference(): string {
  return renderReference(projectJsonSchema());
}
