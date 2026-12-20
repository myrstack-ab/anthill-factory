#!/usr/bin/env node
// Checks the remote MCP servers of factory.yml (`mcp`, spec §9.1) the way the factory's agent
// calls see them: SDK options as in src/agents/runner.ts (settingSources: [], the server as
// { type: 'http', url }, its tools allowed). Stops at the SDK's init message, before any model
// call, so it costs nothing. Run in the checkout as the account the factory runs as:
//   node deploy/macos/check-mcp.mjs [factory.yml]
// Exit code 0 when every server is connected, 1 otherwise.
import { readFile } from 'node:fs/promises';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { parse } from 'yaml';

const file = process.argv[2] ?? 'factory.yml';
const servers = Object.entries(parse(await readFile(file, 'utf8'))?.mcp ?? {});
if (servers.length === 0) {
  console.log(`${file}: no mcp servers`);
  process.exit(0);
}

const ac = new AbortController();
const q = query({
  prompt: 'hi',
  options: {
    abortController: ac,
    settingSources: [],
    tools: [],
    permissionMode: 'dontAsk',
    persistSession: false,
    allowedTools: servers.map(([name]) => `mcp__${name}`),
    mcpServers: Object.fromEntries(servers.map(([name, s]) => [name, { type: 'http', url: s.url }])),
  },
});

let ok = true;
try {
  for await (const m of q) {
    if (m.type !== 'system' || m.subtype !== 'init') continue;
    for (const [name, s] of servers) {
      const status = m.mcp_servers.find((x) => x.name === name)?.status ?? 'missing';
      const tools = m.tools.filter((t) => t.startsWith(`mcp__${name}__`)).length;
      console.log(`${name}: ${status}, ${tools} tools (${s.url}; steps: ${(s.steps ?? []).join(', ')})`);
      if (status !== 'connected') ok = false;
    }
    ac.abort();
    break;
  }
} catch (err) {
  if (!ac.signal.aborted) throw err;
}
if (!ok) console.log('Not connected: sign in as this account (docs/macos-server.md, "Signing in to a remote MCP server").');
process.exit(ok ? 0 : 1);
