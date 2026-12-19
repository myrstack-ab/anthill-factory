/**
 * The web server of `factory watch` (WATCH_SPEC.md §1): a small Fastify app, run by the watch as
 * a child process. It answers `GET /hello`, the read-only JSON API (`/api/v1/overview`, `/api/v1/tasks/:id`) and the dashboard. Loads no Bolt: only types come from the
 * Slack channel.
 */
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import type { ListenerMessage, WatchMessage } from '../channel/slack.js';
import { ConfigError, loadFactoryConfig, webSettings } from '../config.js';
import type { FactoryConfig } from '../config.js';
import type { ApiError } from './api.js';
import { buildUi } from './bundle.js';
import type { UiFiles } from './bundle.js';
import { readTaskDetail } from './detail.js';
import { readOverview } from './overview.js';

const PAGE_POLICY =
  "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** Builds the app without listening. Without `ui` only the API is served. */
export function createWebServer(options: {
  factory: Pick<FactoryConfig, 'home' | 'taskPrefix'>;
  ui?: UiFiles;
}): FastifyInstance {
  const { factory, ui } = options;
  const app = Fastify({ logger: false, forceCloseConnections: true });
  app.get('/hello', async () => ({ message: 'hello world' }));

  app.get('/api/v1/overview', async (_request, reply) => {
    reply.header('cache-control', 'no-store').header('x-content-type-options', 'nosniff');
    try {
      return await readOverview(factory);
    } catch (err) {
      console.error(line(`cannot read the overview — ${err instanceof Error ? err.message : String(err)}`));
      const body: ApiError = { error: 'cannot read the overview' };
      return reply.code(500).send(body);
    }
  });

  app.get<{ Params: { id: string } }>('/api/v1/tasks/:id', async (request, reply) => {
    reply.header('cache-control', 'no-store').header('x-content-type-options', 'nosniff');
    try {
      const detail = await readTaskDetail(factory, request.params.id);
      if (detail === undefined) {
        const body: ApiError = { error: 'task not found' };
        return reply.code(404).send(body);
      }
      return detail;
    } catch (err) {
      console.error(line(`cannot read the task — ${err instanceof Error ? err.message : String(err)}`));
      const body: ApiError = { error: 'cannot read the task' };
      return reply.code(500).send(body);
    }
  });

  if (ui !== undefined) {
    const serve = (path: string, type: string, body: string): void => {
      app.get(path, async (_request, reply) => {
        reply.header('cache-control', 'no-store').header('x-content-type-options', 'nosniff').type(type);
        if (path === '/') reply.header('content-security-policy', PAGE_POLICY);
        return body;
      });
    };
    serve('/', 'text/html; charset=utf-8', ui.html);
    serve('/app.js', 'text/javascript; charset=utf-8', ui.js);
    serve('/app.css', 'text/css; charset=utf-8', ui.css);
  }
  return app;
}

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

function isDrain(message: unknown): message is WatchMessage {
  return typeof message === 'object' && message !== null && (message as { type?: unknown }).type === 'drain';
}

function line(text: string): string {
  return `${new Date().toISOString()} web: ${text}`;
}

function sendToParent(message: ListenerMessage): void {
  if (process.send !== undefined && process.connected) {
    try {
      process.send(message);
    } catch {
      // the watch is gone
    }
  }
}

/** Runs the server until it is told to stop; resolves with the exit code. */
export async function main(argv: string[]): Promise<number> {
  let configFile: string;
  try {
    const { values } = parseArgs({ args: argv, options: { config: { type: 'string' } }, allowPositionals: false });
    configFile = resolve(values.config ?? 'factory.yml');
  } catch (err) {
    console.error(line(`${err instanceof Error ? err.message : String(err)}\nUsage: web [--config <factory.yml>]`));
    return 2;
  }
  let host: string;
  let port: number;
  let factory: FactoryConfig;
  try {
    factory = await loadFactoryConfig(configFile);
    ({ host, port } = webSettings(factory));
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(line(err.message));
      return 2;
    }
    throw err;
  }

  let ui: UiFiles;
  try {
    ui = await buildUi();
  } catch (err) {
    console.error(line(`cannot build the UI — ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`));
    return 1;
  }
  if (!LOOPBACK.has(host) && !host.startsWith('127.')) {
    console.warn(line(`warning: ${host} is not a loopback address; the dashboard and API have no authentication`));
  }
  const app = createWebServer({ factory, ui });
  return new Promise<number>((done) => {
    let closing = false;
    const shutdown = (): void => {
      if (closing) return;
      closing = true;
      void app.close().then(
        () => undefined,
        () => undefined,
      ).then(() => {
        if (process.connected) sendToParent({ type: 'drained' });
        done(0);
      });
    };
    process.on('message', (message) => {
      if (isDrain(message)) shutdown();
    });
    process.on('disconnect', shutdown);
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);

    app.listen({ host, port }).then(
      () => {
        console.log(line(`listening on http://${host}:${port}`));
        sendToParent({ type: 'ready' });
      },
      (err: unknown) => {
        if (closing) return;
        closing = true;
        console.error(line(`cannot listen on ${host}:${port} — ${err instanceof Error ? err.message : String(err)}`));
        done(1);
      },
    );
  });
}
