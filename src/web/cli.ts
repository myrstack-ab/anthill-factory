#!/usr/bin/env -S npx tsx
/** Entry point the watch spawns: `node --import tsx src/web/cli.ts --config <factory.yml>`. */
import { main } from './server.js';

// Timers and the IPC handle would keep the process alive.
process.exit(await main(process.argv.slice(2)));
