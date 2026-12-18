/** Builders for synthetic SDK transcript lines. */
export const sdk = {
  init: (session: string, cwd: string) => ({ type: 'system', subtype: 'init', cwd, session_id: session }),
  toolUse: (msgId: string, toolId: string, name: string, input: Record<string, unknown>, usage = { input_tokens: 1, cache_read_input_tokens: 100, cache_creation_input_tokens: 10, output_tokens: 5 }) => ({
    type: 'assistant',
    session_id: 's',
    message: { id: msgId, content: [{ type: 'tool_use', id: toolId, name, input }], usage },
  }),
  toolResult: (toolId: string, content: unknown) => ({
    type: 'user',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content }] },
  }),
  result: (cost: number, modelUsage?: Record<string, unknown>) => ({
    type: 'result',
    subtype: 'success',
    total_cost_usd: cost,
    duration_ms: 1000,
    ...(modelUsage !== undefined ? { modelUsage } : {}),
  }),
};

export function jsonl(messages: unknown[]): string {
  return messages.map((m) => (typeof m === 'string' ? m : JSON.stringify(m))).join('\n') + '\n';
}
