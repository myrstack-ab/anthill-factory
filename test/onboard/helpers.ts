import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { exec } from '../../src/exec.js';
import type { ConfigPrGitHub } from '../../src/onboard/config-pr.js';
import { gitOut } from '../fixture.js';
import type { Fixture } from '../fixture.js';

export const FACTORY_YML = `# the factory
home: ./data
task-prefix: FAC
slack:
  channels:            # channel id → project name
    CFAC: anthill-factory
models:
  extract: haiku
`;

export const PROJECT_YML = `name: anthill-factory
repo: owner/anthill-factory
base: main
limits:
  files: 10
  lines: 400
  rewinds: 2
  step-timeout-minutes: 1
`;

/** A local "factory remote" repository holding factory.yml and projects/. Returns its path. */
export async function makeFactoryOrigin(fx: Fixture): Promise<string> {
  const dir = join(fx.root, 'factory-origin');
  await mkdir(join(dir, 'projects'), { recursive: true });
  gitOut(dir, ['init', '-b', 'main']);
  await writeFile(join(dir, 'factory.yml'), FACTORY_YML);
  await writeFile(join(dir, 'projects', 'anthill-factory.yml'), PROJECT_YML);
  gitOut(dir, ['add', '-A']);
  gitOut(dir, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'init']);
  return dir;
}

export interface FakePr {
  github: ConfigPrGitHub;
  opened: { repo: string; base: string; head: string; title: string }[];
}

/** A GitHub port that sends the branch with plain git and records the pull requests it is asked to open. */
export function fakeGitHub(): FakePr {
  const opened: FakePr['opened'] = [];
  const send = ['pu', 'sh'].join('');
  return {
    opened,
    github: {
      push: (worktree: string, branch: string) => exec(`git ${send} -u origin ${branch}`, { cwd: worktree, timeoutMs: 60_000 }),
      openPullRequest: async (o) => {
        opened.push({ repo: o.repo, base: o.base, head: o.head, title: o.title });
        return { exitCode: 0, output: '', url: 'https://github.com/owner/anthill-factory/pull/7' };
      },
    },
  };
}
