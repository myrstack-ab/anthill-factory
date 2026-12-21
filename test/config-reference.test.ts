import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { z } from 'zod';
import {
  CONFIG_REFERENCE_FILE,
  projectConfigEntries,
  projectConfigReference,
  renderReference,
} from '../src/config-reference.js';
import {
  AUTO_MERGE_MODES,
  DEFAULT_ISSUE_LABEL,
  DEFAULT_REVISION_ROUNDS,
  projectConfigSchema,
} from '../src/config.js';

const jsonSchema = () => z.toJSONSchema(projectConfigSchema, { io: 'input' }) as Record<string, unknown>;

/** An independent walk: every property path with its enum values and default. */
function collect(node: Record<string, any>, prefix: string, out: { path: string; values?: string[]; def?: unknown; hasDef: boolean }[]) {
  for (const [key, child] of Object.entries<Record<string, any>>(node['properties'] ?? {})) {
    const path = prefix === '' ? key : `${prefix}.${key}`;
    const values = child['enum'] ?? child['items']?.['enum'];
    out.push({ path, values, def: child['default'], hasDef: 'default' in child });
    collect(child, path, out);
  }
  return out;
}

describe('project config reference (FAC-35)', () => {
  it('equals the checked-in file', () => {
    const file = readFileSync(CONFIG_REFERENCE_FILE, 'utf8');
    assert.equal(
      projectConfigReference(),
      file,
      `${CONFIG_REFERENCE_FILE} is out of date; run: npm run --silent config-reference > ${CONFIG_REFERENCE_FILE}`,
    );
  });

  it('lists every path, enum value and default of the schema, each with a description', () => {
    const text = projectConfigReference();
    const found = collect(jsonSchema(), '', []);
    assert.ok(found.length > 30);
    for (const f of found) {
      assert.ok(text.includes(`- \`${f.path}\` —`), `path ${f.path}`);
      for (const v of f.values ?? []) assert.ok(text.includes(`\`${v}\``), `value ${v} of ${f.path}`);
      if (f.hasDef) assert.ok(text.includes(`Default \`${JSON.stringify(f.def)}\``), `default of ${f.path}`);
    }
    const entries = projectConfigEntries();
    assert.equal(entries.length, found.length);
    for (const e of entries) assert.ok(e.description.length > 0, e.path);
  });

  it('throws, naming the path, on an undescribed key or an unsupported shape', () => {
    const undescribed = z.toJSONSchema(z.strictObject({ a: z.strictObject({ b: z.string() }).describe('a') }), { io: 'input' });
    assert.throws(() => renderReference(undescribed), /a\.b/);
    const union = z.toJSONSchema(z.strictObject({ u: z.union([z.string(), z.number()]).describe('u') }), { io: 'input' });
    assert.throws(() => renderReference(union), /u/);
  });

  it('shows the constants as defaults', () => {
    const text = projectConfigReference();
    assert.ok(text.includes(`Default \`${DEFAULT_REVISION_ROUNDS}\``));
    assert.ok(text.includes(`Default \`"${DEFAULT_ISSUE_LABEL}"\``));
    for (const m of AUTO_MERGE_MODES) assert.ok(text.includes(`\`${m}\``));
  });

  it('lists the real PR-watch keys and workflow values FAC-34 got wrong', () => {
    const by = new Map(projectConfigEntries().map((e) => [e.path, e]));
    assert.equal(by.get('pr-watch.interval-minutes')?.default, 5);
    assert.equal(by.get('pr-watch.max-invocations')?.default, 3);
    for (const t of ['conflict', 'checks-failed', 'green']) {
      for (const k of ['enabled', 'workflow', 'instructions', 'max-invocations']) {
        assert.ok(by.has(`pr-watch.${t}.${k}`), `${t}.${k}`);
      }
    }
    const green = by.get('pr-watch.green.workflow')!;
    assert.deepEqual(green.values, ['revision', 'notify', 'pr-review']);
    assert.equal(green.default, undefined);
    assert.match(green.description, /Default `notify`/);
    assert.match(by.get('pr-watch.conflict.workflow')!.description, /pr-review` is rejected/);
  });

  it('puts no PR-watch key under pull-requests', () => {
    const paths = projectConfigEntries()
      .map((e) => e.path)
      .filter((p) => p.startsWith('pull-requests'));
    assert.deepEqual(paths, [
      'pull-requests',
      'pull-requests.auto-merge',
      'pull-requests.auto-merge.mode',
      'pull-requests.auto-merge.rules',
    ]);
  });
});
