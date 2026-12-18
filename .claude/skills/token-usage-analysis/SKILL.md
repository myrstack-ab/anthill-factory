---
name: token-usage-analysis
description: Analyze where the factory's agent calls spend tokens and money, from the transcripts and metrics of a factory home, and find efficiency improvements. Use when asked why a task or step was expensive, whether a change (prompt, model, session strategy, cache lifetime) saves tokens, or to look for efficiency wins in general.
---

# Token usage analysis

Measure, then decide. Every claim about cost comes from transcripts, not from intuition.

## Data

A factory home (`factory.yml` `home`) holds, per task run, `runs/<ID>/<n>/`:

- `agent-<step>.jsonl` — one Claude Agent SDK message per line, every call of that step in that
  run (a schema retry appends a second call). `assistant` messages carry `usage` and `tool_use`
  blocks; `user` messages carry `tool_result` content; the `result` message carries
  `total_cost_usd` and `modelUsage[model]` with `inputTokens`, `cacheReadInputTokens`,
  `cacheCreationInputTokens` (split into `cacheCreationEphemeral5mInputTokens` /
  `…1hInputTokens`), `outputTokens`, `thinkingTokens`, `costUSD`.
- `metrics.json` — per-step totals (FACTORY_SPEC §4.4); `run.json` — the step timeline (shows
  rewinds: `implement → gates → implement`); step artifacts (`plan.json` has the spec round).

Production runs live in WSL: `\\wsl.localhost\Ubuntu-24.04\home\thewa\code\anthill-factory\data`.
Treat any production home as read-only.

## Tools

- `npm run eval -- analyze --home <dir> [--task <ID>] [--json]` — per-call table for every task
  with repeated `plan`/`implement` calls: cost split, tokens, tool and read counts, files re-read
  from the previous call. Built on `eval/transcripts.ts` (call splitting, usage, reads including
  shell reads via `bashReadPaths`).
- `eval/prices.ts` — fits per-model rates (USD/MTok for uncached input, cache read, cache write,
  output) from the SDK's own `costUSD`; use it rather than a remembered price list.
- `npm run eval -- run …` / `report …` — the loop-back eval (EVAL_SPEC.md Part B) for measuring a
  change with real agents on fixed scenarios. It costs real money: run single scenarios.
- For a question these do not answer, write a throwaway script in the scratchpad that imports
  `eval/transcripts.ts`; do not grow the repo for a one-off.

## Method

1. **Split cost by component, in dollars.** Per step and model: cache write, cache read, uncached
   input, output (and thinking inside output). Token counts mislead: input tokens are dominated by
   cheap cache reads, while the money is usually in cache writes and output.
2. **Find what fills the cache writes.** Everything that enters a call's context is written once:
   the fixed prefix (system prompt, tool definitions), the prompt, and every tool result. Rank tool
   results by size (which files, which commands); look for whole-file reads of large tests and
   specs, and files read twice in one call.
3. **Look at turns.** Turn count and context growth per call; a long tail of turns on a large
   context is expensive even when each turn is a cache read.
4. **Compare repeated calls of a step** (plan rounds, implement attempts): what the later call
   re-read, what it cost relative to the first, and the time between them (cache lifetime).
5. **Price the alternatives** with the fitted rates, and label estimates as estimates. A change
   that alters agent behaviour (model, prompt, session strategy) needs an eval run before it is
   called a saving.
6. **Report**: a spend table per step, findings with evidence (task/run/file), and a ranked list
   of improvements with expected saving in $ and %, confidence, risk and effort.

## Known facts (verify again if the SDK or models change)

- Cache writes cost 2× base input with the 1-hour lifetime and 1.25× with the 5-minute one; reads
  cost 0.05× (fitted for opus, sonnet and haiku 5.5). Factory calls are single sessions with requests seconds apart, so the
  5-minute lifetime loses nothing unless sessions are resumed later (`agents.cache-ttl`,
  EVAL_SPEC.md A1b).
- Implement agents read code through the shell (`cat`, `sed -n`, `grep`), not `Read`; count shell
  reads or re-reading looks like zero.
- A transcript cannot tell a rewind from a schema retry; `run.json` can.
- Reader subagents (messages with `parent_tool_use_id`) write their cache at the 1-hour price even
  with `promptCacheTtl: '5m'`; their cost is in the parent's `modelUsage`.
- A Sonnet lead told to delegate reading to Haiku readers reads itself instead; a Haiku lead
  delegates. Plan cost tracks how much raw code enters its context, so a brief made by a cheap
  model pays off (eval: first plan call −29% including the survey).
- Edits that rewrite a CRLF file as LF inflate the diff and can fail the size gate.
- The factory may run on a subscription: list-price dollars then stand for quota, which is the real
  limit (429s on the 5-hour window are the symptom).
