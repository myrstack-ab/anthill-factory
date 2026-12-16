/**
 * The web server of `factory watch` (WATCH_SPEC.md §1): a small Fastify app, run by the watch as
 * a child process. For now it only answers `GET /hello`. Loads no Bolt: only types come from the
 * Slack channel.
 */
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import type { ListenerMessage, WatchMessage } from '../channel/slack.js';
import { ConfigError, loadFactoryConfig, webSettings } from '../config.js';

/** Builds the app without listening. */
export function createWebServer(): FastifyInstance {
  const app = Fastify({ logger: false, forceCloseConnections: true });
  app.get('/hello', async () => ({ message: 'hello world' }));
  return app;
}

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
  try {
    ({ host, port } = webSettings(await loadFactoryConfig(configFile)));
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(line(err.message));
      return 2;
    }
    throw err;
  }

  const app = createWebServer();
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
