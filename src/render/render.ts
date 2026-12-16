import { mkdir } from 'node:fs/promises';
import { dirname, extname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import type { Browser } from 'playwright';

/** The size of the browser window a file is rendered in. */
export interface Viewport {
  width: number;
  height: number;
}

/** The viewport `renderToPng` uses when none is given. */
export const DEFAULT_VIEWPORT: Viewport = { width: 1280, height: 800 };

/** How long one render may take, browser start included. */
export const RENDER_TIMEOUT_MS = 30_000;

/** The file extensions `renderToPng` accepts. */
export const RENDERABLE_EXTENSIONS: readonly string[] = ['.html', '.htm', '.svg'];

/** A render that failed or ran out of time; `file` is the input file. */
export class RenderError extends Error {
  constructor(
    readonly file: string,
    message: string,
  ) {
    super(message);
    this.name = 'RenderError';
  }
}

export interface RenderOptions {
  /** Time limit of the render. Default `RENDER_TIMEOUT_MS`. */
  timeoutMs?: number;
}

/** True when `file` has an extension `renderToPng` accepts (`html`, `htm`, `svg`). */
export function isRenderable(file: string): boolean {
  return RENDERABLE_EXTENSIONS.includes(extname(file).toLowerCase());
}

/**
 * Renders an `html` or `svg` file to a PNG at `out` (its directory is created): headless Chromium
 * opens the file at `viewport` (default 1280x800) and takes a full-page screenshot. Every request
 * whose URL is not `file:` is aborted and the browser context is offline, so the picture shows only
 * what the file carries itself. One browser per call, closed before returning. A failure, or a
 * render longer than the time limit (default 30 s), throws a `RenderError` naming the file.
 */
export async function renderToPng(file: string, out: string, viewport: Viewport = DEFAULT_VIEWPORT, options: RenderOptions = {}): Promise<void> {
  const source = resolve(file);
  const target = resolve(out);
  const timeoutMs = options.timeoutMs ?? RENDER_TIMEOUT_MS;
  if (!isRenderable(source)) {
    throw new RenderError(file, `cannot render ${file}: only ${RENDERABLE_EXTENSIONS.join(', ')} files are rendered`);
  }

  let browser: Browser | undefined;
  let timer: NodeJS.Timeout | undefined;
  let timedOut = false;

  const work = async (): Promise<void> => {
    await mkdir(dirname(target), { recursive: true });
    browser = await chromium.launch();
    // The limit passed while the browser started: the cleanup has already run.
    if (timedOut) {
      await browser.close().catch(() => {});
      return;
    }
    const context = await browser.newContext({ viewport, offline: true });
    await context.route('**/*', (route) =>
      route.request().url().startsWith('file:') ? route.continue() : route.abort('blockedbyclient'),
    );
    const page = await context.newPage();
    await page.goto(pathToFileURL(source).href, { waitUntil: 'load', timeout: timeoutMs });
    await page.screenshot({ path: target, fullPage: true, timeout: timeoutMs });
  };

  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(new RenderError(file, `render of ${file} took longer than ${Math.round(timeoutMs / 100) / 10} s`));
    }, timeoutMs);
  });

  try {
    await Promise.race([work(), limit]);
  } catch (err) {
    if (err instanceof RenderError) throw err;
    throw new RenderError(file, `render of ${file} failed: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    clearTimeout(timer);
    // `browser` is assigned inside `work`; TypeScript cannot see that.
    const opened = browser as Browser | undefined;
    await opened?.close().catch(() => {});
  }
}

/**
 * True when Playwright can start headless Chromium on this machine (`npx playwright install
 * chromium` was run and, on Linux, its system libraries are present). Starts and closes a browser.
 */
export async function chromiumAvailable(): Promise<boolean> {
  try {
    const browser = await chromium.launch();
    await browser.close();
    return true;
  } catch {
    return false;
  }
}
