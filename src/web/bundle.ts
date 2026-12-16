/** Bundles the React UI in memory with esbuild; nothing generated is written or committed. */
import { build } from 'esbuild';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

export interface UiFiles {
  html: string;
  js: string;
  css: string;
}

const path = (name: string): string => fileURLToPath(new URL(`./ui/${name}`, import.meta.url));

export async function buildUi(): Promise<UiFiles> {
  const result = await build({
    entryPoints: { app: path('main.tsx'), 'app-css': path('styles.css') },
    outdir: 'out',
    bundle: true,
    minify: true,
    platform: 'browser',
    jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' },
    write: false,
    logLevel: 'silent',
  });
  const text = (suffix: string): string => {
    const file = result.outputFiles.find((f) => f.path.endsWith(suffix));
    if (file === undefined) throw new Error(`ui bundle has no ${suffix}`);
    return file.text;
  };
  return { html: await readFile(path('index.html'), 'utf8'), js: text('app.js'), css: text('app-css.css') };
}
