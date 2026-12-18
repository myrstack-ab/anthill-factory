// `node eval/link-modules.js`: the `install` command of the eval's `self` fixture (EVAL_SPEC.md B2).
// Links the factory checkout's node_modules into the current working directory as a directory
// symlink. Never a junction: `git worktree remove --force` on Windows follows a junction and
// deletes the target's contents (the factory's node_modules); it removes a symlink as a link.
// An existing node_modules is left as it is. The link is added to the repository's local exclude
// file: `.gitignore`'s `node_modules/` matches only a directory, so git would otherwise commit the
// symlink with the agent's change.
import { execFileSync } from 'node:child_process';
import { appendFileSync, lstatSync, existsSync, mkdirSync, readFileSync, symlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const source = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'node_modules');
const target = join(process.cwd(), 'node_modules');

if (!existsSync(source)) {
  console.error(`link-modules: ${source} does not exist; run npm install in the factory checkout`);
  process.exit(1);
}
let present = false;
try {
  lstatSync(target);
  present = true;
} catch {
  present = false;
}
if (present) {
  console.log(`link-modules: ${target} already exists`);
} else {
  try {
    symlinkSync(source, target, 'dir');
  } catch (err) {
    console.error(`link-modules: cannot create a symlink ${target} -> ${source}: ${err instanceof Error ? err.message : String(err)}`);
    if (process.platform === 'win32') console.error('On Windows, symlinks need Developer Mode or an elevated shell.');
    process.exit(1);
  }
  console.log(`link-modules: ${target} -> ${source}`);
}

try {
  const exclude = resolve(execFileSync('git', ['rev-parse', '--git-path', 'info/exclude'], { encoding: 'utf8' }).trim());
  const current = existsSync(exclude) ? readFileSync(exclude, 'utf8') : '';
  if (!current.split(/\r?\n/).includes('/node_modules')) {
    mkdirSync(dirname(exclude), { recursive: true });
    appendFileSync(exclude, `${current === '' || current.endsWith('\n') ? '' : '\n'}/node_modules\n`);
  }
} catch (err) {
  console.error(`link-modules: cannot add node_modules to the git exclude file: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
