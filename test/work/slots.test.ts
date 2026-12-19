import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';

import {
  approvedSketchCriterion,
  changeLines,
  parseSignoffSlot,
  parseSketchesSlot,
  parseSpecSlot,
  renderSignoffSlot,
  renderSketchesSlot,
  renderSpecSlot,
  roundDir,
  SIGNOFF_SLOTS,
  slotFile,
  slotPath,
  SPEC_SECTIONS,
  specDir,
} from '../../src/work/slots.js';
import type { SignoffRecord, SketchesSlot, SpecDocument } from '../../src/work/slots.js';
import { createWorkDir } from '../../src/work/workdir.js';
import { normPath } from '../fixture.js';

// FACTORY_SPEC §4.5: the `spec`, `sketches`, `signoff-plan` and `signoff-sketches` slot formats.

const SKETCHES: SketchesSlot = {
  round: 2,
  plan: 'options',
  options: [
    { n: 1, title: 'Card', summary: 'A card.', source: 'sketches/round-2/1.html', picture: 'sketches/round-2/1.png' },
    { n: 2, title: 'Text', summary: 'Text only.', source: 'sketches/round-2/2.md' },
  ],
};

const SIGNOFF: SignoffRecord = {
  subject: 'sketches',
  round: 2,
  option: 1,
  title: 'Card',
  source: 'sketches/round-2/1.html',
  picture: 'sketches/round-2/1.png',
  by: 'U0123ABCD',
  when: '2026-12-16T10:02:11Z',
  link: 'https://slack.com/archives/C0123ABCD/p1734343331000100?thread_ts=1734251000.001200&cid=C0123ABCD',
  quote: 'Option 1 please.',
};

describe('the sketches slot', () => {
  it('renders the documented format', () => {
    assert.equal(
      renderSketchesSlot(SKETCHES),
      [
        '# Sketches',
        '',
        '- Round: 2',
        '- Plan: options',
        '',
        '## Option 1: Card',
        '- Summary: A card.',
        '- Source: sketches/round-2/1.html',
        '- Picture: sketches/round-2/1.png',
        '',
        '## Option 2: Text',
        '- Summary: Text only.',
        '- Source: sketches/round-2/2.md',
        '- Picture: none',
        '',
      ].join('\n'),
    );
  });

  it('parses back what it renders, CRLF included', () => {
    assert.deepEqual(parseSketchesSlot(renderSketchesSlot(SKETCHES)), SKETCHES);
    assert.deepEqual(parseSketchesSlot(renderSketchesSlot(SKETCHES).replace(/\n/g, '\r\n')), SKETCHES);
  });

  it('text without a round or plan is no sketches slot', () => {
    assert.equal(parseSketchesSlot('# Sketches\n'), undefined);
    assert.equal(parseSketchesSlot('- Round: 1\n- Plan: many\n'), undefined);
  });
});

describe('the signoff slot', () => {
  it('renders the documented format', () => {
    assert.equal(
      renderSignoffSlot(SIGNOFF),
      [
        '# Sign-off',
        '',
        '- Subject: sketches',
        '- Round: 2',
        '- Option: 1',
        '- Title: Card',
        '- Source: sketches/round-2/1.html',
        '- Picture: sketches/round-2/1.png',
        '- By: U0123ABCD',
        '- When: 2026-12-16T10:02:11Z',
        `- Link: ${SIGNOFF.link}`,
        '',
        '## Quote',
        'Option 1 please.',
        '',
      ].join('\n'),
    );
  });

  it('parses back what it renders; a plan record has no sketch lines', () => {
    assert.deepEqual(parseSignoffSlot(renderSignoffSlot(SIGNOFF)), SIGNOFF);
    const plan: SignoffRecord = { subject: 'plan', by: 'U1', when: '2026-12-16T10:02:11Z', link: '', quote: 'go\nsecond line' };
    const text = renderSignoffSlot(plan);
    assert.doesNotMatch(text, /^- (Round|Option|Title|Source|Picture):/m);
    assert.deepEqual(parseSignoffSlot(text), plan);
  });

  it('a plan record with its round parses back with the round', () => {
    const plan: SignoffRecord = { subject: 'plan', round: 3, by: 'U1', when: '2026-12-16T10:02:11Z', link: 'https://x', quote: 'go' };
    const text = renderSignoffSlot(plan);
    assert.match(text, /^- Subject: plan$/m);
    assert.match(text, /^- Round: 3$/m);
    assert.deepEqual(parseSignoffSlot(text), plan);
  });

  it('each subject has its own slot: signoff-plan and signoff-sketches', () => {
    assert.deepEqual(SIGNOFF_SLOTS, { plan: 'signoff-plan', sketches: 'signoff-sketches', intent: 'signoff-intent' });
  });

  it('text without a known subject is no signoff slot', () => {
    assert.equal(parseSignoffSlot('# Sign-off\n- Subject: other\n'), undefined);
  });

  it('the approved sketch criterion', () => {
    assert.equal(approvedSketchCriterion(2, 3), 'The result matches the approved sketch, option 2 (round 3)');
  });
});

describe('slot paths', () => {
  const work = createWorkDir(join('h', 'home'), 'FAC-1');

  it('roundDir is <work>/sketches/round-<k>', () => {
    assert.equal(normPath(roundDir(work, 2)), normPath(join(work.path, 'sketches', 'round-2')));
  });

  it('slotPath is relative to the work directory with forward slashes; slotFile is its inverse', () => {
    const abs = join(work.path, 'sketches', 'round-2', '1.png');
    assert.equal(slotPath(work, abs), 'sketches/round-2/1.png');
    assert.equal(normPath(slotFile(work, 'sketches/round-2/1.png')), normPath(join(process.cwd(), abs)));
  });
});

describe('the spec slot', () => {
  const DOC: SpecDocument = {
    id: 'FAC-12',
    round: 1,
    summary: 'Show a call to action.',
    design: 'Add a button.\n\nIt links to the form.',
    changes: [
      { path: 'src/pages/projects.tsx', intent: 'show the call to action in the empty state' },
      { path: 'src/pages/projects.test.tsx', intent: '  covers   the empty state ' },
    ],
    implications: 'none',
    risks: '',
    alternatives: 'A banner.',
    testing: 'projects.test.tsx',
  };

  it('renders the heading, the round and the seven sections in order; changes as lines; an empty section is (none)', () => {
    assert.equal(
      renderSpecSlot(DOC),
      [
        '# Spec — FAC-12',
        '',
        '- Round: 1',
        '',
        '## Summary',
        'Show a call to action.',
        '',
        '## Design',
        'Add a button.\n\nIt links to the form.',
        '',
        '## Changes',
        '- `src/pages/projects.tsx` — show the call to action in the empty state',
        '- `src/pages/projects.test.tsx` — covers the empty state',
        '',
        '## Implications',
        'none',
        '',
        '## Risks',
        '(none)',
        '',
        '## Alternatives',
        'A banner.',
        '',
        '## Testing',
        'projects.test.tsx',
        '',
      ].join('\n'),
    );
  });

  it('the sections are Summary, Design, Changes, Implications, Risks, Alternatives, Testing', () => {
    assert.deepEqual(SPEC_SECTIONS.map(([heading]) => heading), ['Summary', 'Design', 'Changes', 'Implications', 'Risks', 'Alternatives', 'Testing']);
  });

  it('changeLines: (none) without changes', () => {
    assert.equal(changeLines([]), '(none)');
  });

  it('parses back the round and every section', () => {
    const parsed = parseSpecSlot(renderSpecSlot({ ...DOC, round: 4 }));
    assert.equal(parsed.round, 4);
    assert.equal(parsed.sections.get('Summary'), 'Show a call to action.');
    assert.equal(parsed.sections.get('Design'), 'Add a button.\n\nIt links to the form.');
    assert.equal(parsed.sections.get('Risks'), '(none)');
    assert.deepEqual([...parsed.sections.keys()], SPEC_SECTIONS.map(([heading]) => heading));
  });

  it('any Markdown document parses: no round without a "- Round:" line, its own ## sections, CRLF accepted', () => {
    const parsed = parseSpecSlot('# Our design\r\n\r\nIntro.\r\n\r\n## Summary\r\nA thing.\r\n\r\n## Notes\r\nMore.\r\n');
    assert.equal(parsed.round, undefined);
    assert.deepEqual([...parsed.sections.entries()], [['Summary', 'A thing.'], ['Notes', 'More.']]);
    assert.ok(!parsed.text.includes('\r'));
  });

  it('specDir is <work>/spec', () => {
    const work = createWorkDir(join('h', 'home'), 'FAC-1');
    assert.equal(normPath(specDir(work)), normPath(join(work.path, 'spec')));
  });
});
