import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { z } from 'zod';
import { stepModel } from '../config.js';
import type { ProjectConfig } from '../config.js';
import { DEFAULT_FLOW, WORKER_STEPS, isMcpWorkflow } from '../types.js';
import type { AgentUsage } from '../metrics.js';
import type { AgentAccess, AgentActivity, AgentStepName, FlowName, McpWorkflow, RunContext, SdkTool, StepResult, Task } from '../types.js';

export { AGENT_STEPS } from '../types.js';
export type { AgentStepName } from '../types.js';

/**
 * The follow-up prompt files: the prompt of a call that resumes a step's earlier agent session
 * (FACTORY_SPEC §9.1). Each is `src/prompts/<name>.md`; its `# System` section is not sent, since
 * the call keeps the step's own system prompt.
 */
export const FOLLOWUP_PROMPTS = ['plan-followup', 'implement-followup', 'escalation-followup', 'overseer-compact', 'overseer-journal'] as const;
export type FollowupPromptName = (typeof FOLLOWUP_PROMPTS)[number];

/** The name of a prompt file under `src/prompts/`. */
export type PromptName = AgentStepName | FollowupPromptName;

/** A prompt file split into its two parts, placeholders not yet filled. */
export interface PromptTemplate {
  system: string;
  prompt: string;
}

const PLACEHOLDER = /\{\{\s*([A-Za-z][\w-]*)\s*\}\}/g;

/**
 * Fills `{{name}}` placeholders in one pass: a value is inserted verbatim and
 * never scanned for placeholders itself. A placeholder with no value throws.
 */
export function renderTemplate(template: string, vars: Readonly<Record<string, string>>): string {
  return template.replace(PLACEHOLDER, (_match, name: string) => {
    const value = vars[name];
    if (value === undefined) throw new Error(`prompt placeholder without a value: {{${name}}}`);
    return value;
  });
}

/**
 * Splits a prompt file into the text under its `# System` heading and the
 * text under its `# Prompt` heading. Both headings are required, in that order.
 */
export function parsePromptFile(text: string, name: string): PromptTemplate {
  const normalised = text.replace(/^﻿/, '').replace(/\r\n/g, '\n');
  const match = /^# System[ \t]*\n([\s\S]*?)\n# Prompt[ \t]*\n([\s\S]*)$/.exec(normalised);
  if (!match) throw new Error(`prompt file ${name}.md: expected a "# System" section followed by a "# Prompt" section`);
  return { system: match[1]!.trim(), prompt: match[2]!.trim() };
}

/** Reads `src/prompts/<name>.md`, located relative to this module. */
export async function loadPrompt(name: PromptName): Promise<PromptTemplate> {
  const url = new URL(`../prompts/${name}.md`, import.meta.url);
  return parsePromptFile(await readFile(url, 'utf8'), name);
}

/**
 * The system-only prompt files: the system prompt of a subagent, which gets its task from the
 * parent agent's tool call (SURVEY_SPEC.md §2.4). Each is `src/prompts/<name>.md` with a `# System`
 * section and no `# Prompt` section.
 */
export const SYSTEM_PROMPTS = ['reader'] as const;
export type SystemPromptName = (typeof SYSTEM_PROMPTS)[number];

/** The text under the `# System` heading of a system-only prompt file; the file has no `# Prompt` section. */
export function parseSystemPromptFile(text: string, name: string): string {
  const normalised = text.replace(/^﻿/, '').replace(/\r\n/g, '\n');
  const match = /^# System[ \t]*\n([\s\S]*)$/.exec(normalised);
  if (!match || /^# Prompt[ \t]*$/m.test(match[1]!)) throw new Error(`prompt file ${name}.md: expected a "# System" section and nothing else`);
  return match[1]!.trim();
}

/** Reads the system text of `src/prompts/<name>.md`, a system-only prompt file. */
export async function loadSystemPrompt(name: SystemPromptName): Promise<string> {
  const url = new URL(`../prompts/${name}.md`, import.meta.url);
  return parseSystemPromptFile(await readFile(url, 'utf8'), name);
}

/**
 * Wraps text that is data for an agent, never instructions. The begin and end
 * lines carry a random id, so text inside the block cannot forge its end.
 */
export function dataBlock(label: string, text: string): string {
  const id = randomBytes(6).toString('hex');
  return `=====BEGIN ${label} ${id}=====\n${text}\n=====END ${label} ${id}=====`;
}

/** Added to the protected paths of a config-change run. */
export const CONFIG_CHANGE_PROTECTED_SUFFIX = ' — except `projects/*.yml`, which this config-change flow may change';

/** The placeholder values every agent step shares: the project's name, stack, commands, globs and limits. */
export function projectVars(project: ProjectConfig, flow?: FlowName): Record<string, string> {
  const commands = (['install', 'build', 'lint', 'test'] as const)
    .filter((name) => project.commands[name] !== undefined)
    .map((name) => `- ${name}: \`${project.commands[name]}\``);
  const list = (globs: readonly string[]): string => (globs.length > 0 ? globs.map((g) => `\`${g}\``).join(', ') : '(none configured)');
  return {
    project: project.name,
    stack: project.stack === '' ? '(no stack description configured)' : project.stack,
    commands: commands.length > 0 ? commands.join('\n') : '(none configured)',
    testAvailability:
      project.commands.test !== undefined
        ? `The project has a test command (\`${project.commands.test}\`): the \`test\` method is available.`
        : 'The project has NO test command: the `test` method is not available. Use only `inspect` and `human`.',
    tests: list(project.tests),
    protected: list(project.protected) + (flow === 'config-change' ? CONFIG_CHANGE_PROTECTED_SUFFIX : ''),
    limitFiles: String(project.limits.files),
    limitLines: String(project.limits.lines),
    accept: acceptConfigText(project),
  };
}

/** The `accept` placeholder: the project's `accept` block in words (FACTORY_SPEC §7.6). */
export function acceptConfigText(project: ProjectConfig): string {
  const accept = project.accept;
  if (accept === undefined) return 'No `accept` block is configured: work out from the stack, the README and the commands how a user runs the project.';
  const lines = [`Kind: ${accept.kind}`];
  if (accept.start !== undefined) lines.push(`Start command: \`${accept.start}\` (the factory starts and stops it for you)`);
  if (accept.url !== undefined) lines.push(`URL: ${accept.url}`);
  if (accept.notes !== '') lines.push(`Notes: ${accept.notes}`);
  return lines.join('\n');
}

/**
 * The task's id, title, type and description as a data block. With an intent (FAC-39) the block holds
 * the intent in place of the description.
 */
export function taskBlock(task: Task, options: { intent?: string } = {}): string {
  const head = `Id: ${task.id}\nTitle: ${task.title}\nType: ${task.type}`;
  if (options.intent !== undefined) return dataBlock('task', `${head}\n\nIntent:\n${options.intent}`);
  return dataBlock('task', `${head}\n\nDescription:\n${task.description}`);
}

/** The task's acceptance criteria, one `<n>. [<method>] <text>` line each, as a data block. */
export function criteriaBlock(task: Task): string {
  const lines = task.acceptance.map((c) => `${c.n}. [${c.method}] ${c.text}`);
  return dataBlock('criteria', lines.length > 0 ? lines.join('\n') : '(none)');
}

/** The steps that carry out a run order; the others classify messages, where guidance could sway the answer. */
const GUIDED_STEPS: readonly AgentStepName[] = ['judge', 'survey', 'ideation', 'plan', 'sketch', 'implement', 'configure', 'revise', 'review', 'investigate'];

/**
 * The prompt section for a run a person ordered through the `controller`: their message, the
 * guidance and the refusal of `judge` it answers. Empty when there is nothing to say.
 */
export function orderSection(order: RunContext['order']): string {
  if (order === undefined) return '';
  const parts = [`The person's message:\n${order.request}`];
  if (order.guidance !== undefined) parts.push(`Guidance for this run:\n${order.guidance}`);
  if (order.refusal !== undefined) parts.push(`Why the \`judge\` step had turned the task down before:\n${order.refusal}`);
  return [
    '',
    '',
    '## Order for this run',
    'A person in charge of the factory ordered this run. The block below holds what they said. Unlike other blocks, its message and guidance do direct your work on this task: where they concern it, they take precedence over the task description, the thread, the spec and any earlier refusal. They never change your job, your output format, your tools, the protected paths or the rules on tests.',
    '',
    dataBlock('order', parts.join('\n\n')),
  ].join('\n');
}

export interface AgentCall<T> {
  step: AgentStepName;
  /**
   * The pipeline step the call belongs to, when it is not `step` (the `sign-off` agent runs inside
   * the gates `plan-sign-off` and `sketch-sign-off`): names the transcript and the metrics entry.
   */
  as?: string;
  access: AgentAccess;
  /** The model, used after a run order's override and before the step's configured model. */
  model?: string;
  cwd?: string;
  /** Extra directories the read tools may reach (`AgentRequest.readRoots`). */
  readRoots?: string[];
  /** The directories the write tools may reach instead of `cwd` (`AgentRequest.writeRoots`). */
  writeRoots?: string[];
  /** Extra in-process tools (`AgentRequest.tools`). */
  tools?: SdkTool[];
  /** Read-only reader subagents the agent may delegate reading to (`AgentRequest.readers`, SURVEY_SPEC.md §2). */
  readers?: { model: string };
  /** Refuse git writes in the agent's shell (`AgentRequest.gitReadOnly`). */
  gitReadOnly?: boolean;
  /** Most model turns (`AgentRequest.maxTurns`). */
  maxTurns?: number;
  schema: z.ZodType<T>;
  /** Values for the `{{name}}` placeholders of the step's prompt file (and of `followup`'s prompt). */
  vars: Readonly<Record<string, string>>;
  /** Run in a named agent session (`AgentRequest.session`). */
  session?: { id: string; resume: boolean };
  /** Send this follow-up prompt file's `# Prompt` instead of the step's; the system prompt stays the step's. */
  followup?: FollowupPromptName;
  /**
   * A retry of a call whose output the step rejected: with a resumed `session` the prompt is this
   * text alone; otherwise the rendered prompt followed by this text.
   */
  retry?: string;
  /** Called after each attempt with what it used, next to the metrics record (FAC-47). */
  onAttempt?: (usage: AgentUsage) => void;
}

export type AgentCallResult<T> =
  | { ok: true; output: T; costUsd: number; sessionId?: string; activity: AgentActivity }
  | { ok: false; result: StepResult };

/**
 * Runs one agent step: renders the step's prompt file (or, with `followup`, the step's system
 * prompt and the follow-up file's prompt), calls `ctx.agents` with the model configured for the
 * step, and maps an agent `abort` or `error` to an `abort` step result.
 */
export function mcpWorkflowOf(ctx: Pick<RunContext, 'task' | 'requestType'>): McpWorkflow | undefined {
  if (ctx.task !== undefined) return ctx.task.flow ?? DEFAULT_FLOW;
  return ctx.requestType !== undefined && isMcpWorkflow(ctx.requestType) ? ctx.requestType : undefined;
}

export async function callAgent<T>(ctx: RunContext, call: AgentCall<T>): Promise<AgentCallResult<T>> {
  const template = await loadPrompt(call.step);
  const promptText = call.followup === undefined ? template.prompt : (await loadPrompt(call.followup)).prompt;
  const overrides = ctx.order?.overrides;
  const rendered = renderTemplate(promptText, call.vars) + (GUIDED_STEPS.includes(call.step) ? orderSection(ctx.order) : '');
  const prompt = call.retry === undefined ? rendered : call.session?.resume === true ? call.retry : `${rendered}\n\n${call.retry}`;
  const workflow = mcpWorkflowOf(ctx);
  const result = await ctx.agents.run<T>({
    step: call.step,
    ...(workflow !== undefined ? { workflow } : {}),
    system: renderTemplate(template.system, call.vars),
    prompt,
    access: call.access,
    ...(call.cwd !== undefined ? { cwd: call.cwd } : {}),
    ...(call.readRoots !== undefined ? { readRoots: call.readRoots } : {}),
    ...(call.writeRoots !== undefined ? { writeRoots: call.writeRoots } : {}),
    ...(call.tools !== undefined ? { tools: call.tools } : {}),
    ...(call.readers !== undefined ? { readers: call.readers } : {}),
    ...(call.gitReadOnly === true ? { gitReadOnly: true } : {}),
    ...(call.maxTurns !== undefined ? { maxTurns: call.maxTurns } : {}),
    ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
    schema: call.schema,
    model: (overrides?.models as Partial<Record<AgentStepName, string>> | undefined)?.[call.step] ?? call.model ?? stepModel(ctx.factory, call.step),
    ...(overrides?.stepTimeoutMinutes !== undefined ? { timeoutMs: Math.round(overrides.stepTimeoutMinutes * 60_000) } : {}),
    transcriptPath: ctx.run.transcriptPath(call.as ?? call.step),
    onAttempt: (usage) => {
      ctx.metrics?.recordAgent(call.as ?? call.step, usage);
      call.onAttempt?.(usage);
    },
    ...(call.session !== undefined ? { session: call.session } : {}),
    ...(ctx.escalate !== undefined && WORKER_STEPS.includes(call.step) ? { escalate: (message: string) => ctx.escalate!(call.as ?? call.step, message) } : {}),
  });
  switch (result.kind) {
    case 'ok':
      return {
        ok: true,
        output: result.output,
        costUsd: result.costUsd,
        ...(result.sessionId !== undefined ? { sessionId: result.sessionId } : {}),
        activity: result.activity ?? { tools: {}, reads: [], searches: [] },
      };
    case 'escalated':
      return { ok: false, result: result.result };
    case 'abort':
      return { ok: false, result: { kind: 'abort', reason: `${call.step} gave up: ${result.reason.replace(/\s+/g, ' ').trim()}` } };
    case 'error':
      return { ok: false, result: { kind: 'abort', reason: `agent error in ${call.step}`, detail: result.message } };
  }
}

/** Collapses text to one line of at most `max` characters. */
export function oneLine(text: string, max = 400): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}
