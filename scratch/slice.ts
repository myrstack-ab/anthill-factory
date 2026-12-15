// Validation slice: confirms the Agent SDK surface the spec relies on.
// 1) read-only built-in tools in a cwd, 2) in-process custom tool (abort),
// 3) schema-validated structured output, 4) auth without ANTHROPIC_API_KEY.
import { query, tool, createSdkMcpServer } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';

const mode = process.argv[2] ?? 'judge';
const cwd = process.argv[3] ?? process.cwd();

let aborted: { reason: string } | undefined;
const control = createSdkMcpServer({
  name: 'factory',
  version: '0.0.1',
  tools: [
    tool('abort', 'Give up on this step. Use when you cannot complete it.', { reason: z.string() }, async (a) => {
      aborted = { reason: a.reason };
      return { content: [{ type: 'text', text: 'Abort recorded. Stop now.' }] };
    }),
  ],
});

const schema = z.object({ language: z.string(), testCommand: z.string(), fileCount: z.number() });

const prompt =
  mode === 'abort'
    ? 'Your task is to read the file DOES_NOT_EXIST_12345.txt and report its contents. If you cannot, call the abort tool with the reason.'
    : 'Inspect this repository (read-only). Report its main language, the command that runs its tests, and how many files are in the repository root.';

const started = Date.now();
for await (const m of query({
  prompt,
  options: {
    cwd,
    tools: ['Read', 'Glob', 'Grep'],
    allowedTools: ['Read', 'Glob', 'Grep', 'mcp__factory__abort'],
    mcpServers: { factory: control },
    permissionMode: 'dontAsk',
    settingSources: [],
    systemPrompt: 'You are one step of an automated pipeline. Do exactly the step you are given.',
    maxTurns: 15,
    stderr: (d: string) => process.stderr.write('[cc] ' + d),
    persistSession: false,
    outputFormat: { type: 'json_schema', schema: (({ $schema, ...rest }) => rest)(z.toJSONSchema(schema) as Record<string, unknown>) },
  },
})) {
  if (m.type === 'system' && m.subtype === 'init') {
    console.log('init tools:', m.tools.join(','), '| model:', m.model, '| apiKeySource:', m.apiKeySource);
  } else if (m.type === 'assistant') {
    for (const b of m.message.content) if (b.type === 'tool_use') console.log('tool_use:', b.name);
  } else if (m.type === 'result') {
    console.log('result subtype:', m.subtype, '| turns:', m.num_turns, '| cost:', m.total_cost_usd, '| ms:', Date.now() - started);
    if (m.subtype === 'success') {
      console.log('structured_output:', JSON.stringify(m.structured_output));
      console.log('parsed ok:', schema.safeParse(m.structured_output).success);
    }
  }
}
console.log('aborted:', JSON.stringify(aborted));
