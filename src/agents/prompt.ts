import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { z } from 'zod';
import { stepModel } from '../config.js';
import type { ProjectConfig } from '../config.js';
import type { AgentAccess, RunContext, SdkTool, StepResult, Task } from '../types.js';

/** The agent steps; each has a prompt file `src/prompts/<name>.md` and a model in `factory.yml`. */
export const AGENT_STEPS = ['extract', 'judge', 'plan', 'sketch', 'sign-off', 'implement', 'review', 'investigate', 'classify', 'controller'] as const;
export type AgentStepName = (typeof AGENT_STEPS)[number];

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
export async function loadPrompt(name: AgentStepName): Promise<PromptTemplate> {
  const url = new URL(`../prompts/${name}.md`, import.meta.url);
  return parsePromptFile(await readFile(url, 'utf8'), name);
}

/**
 * Wraps text that is data for an agent, never instructions. The begin and end
 * lines carry a random id, so text inside the block cannot forge its end.
 */
export function dataBlock(label: string, text: string): string {
  const id = randomBytes(6).toString('hex');
  return `=====BEGIN ${label} ${id}=====\n${text}\n=====END ${label} ${id}=====`;
}

/** The placeholder values every agent step shares: the project's name, stack, commands, globs and limits. */
export function projectVars(project: ProjectConfig): Record<string, string> {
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
    protected: list(project.protected),
    limitFiles: String(project.limits.files),
    limitLines: String(project.limits.lines),
  };
}

/** The task's id, title, type and description as a data block. */
export function taskBlock(task: Task): string {
  return dataBlock('task', `Id: ${task.id}\nTitle: ${task.title}\nType: ${task.type}\n\nDescription:\n${task.description}`);
}

/** The task's acceptance criteria, one `<n>. [<method>] <text>` line each, as a data block. */
export function criteriaBlock(task: Task): string {
  const lines = task.acceptance.map((c) => `${c.n}. [${c.method}] ${c.text}`);
  return dataBlock('criteria', lines.length > 0 ? lines.join('\n') : '(none)');
}

export interface AgentCall<T> {
  step: AgentStepName;
  /**
   * The pipeline step the call belongs to, when it is not `step` (the `sign-off` agent runs inside
   * the gates `plan-sign-off` and `sketch-sign-off`): names the transcript and the metrics entry.
   */
  as?: string;
  access: AgentAccess;
  cwd?: string;
  /** Extra directories the read tools may reach (`AgentRequest.readRoots`). */
  readRoots?: string[];
  /** Extra in-process tools (`AgentRequest.tools`). */
  tools?: SdkTool[];
  schema: z.ZodType<T>;
  /** Values for the `{{name}}` placeholders of the step's prompt file. */
  vars: Readonly<Record<string, string>>;
}

export type AgentCallResult<T> =
  | { ok: true; output: T; costUsd: number }
  | { ok: false; result: StepResult };

/**
 * Runs one agent step: renders the step's prompt file, calls `ctx.agents` with
 * the model configured for the step, and maps an agent `abort` or `error` to
 * an `abort` step result.
 */
export async function callAgent<T>(ctx: RunContext, call: AgentCall<T>): Promise<AgentCallResult<T>> {
  const template = await loadPrompt(call.step);
  const result = await ctx.agents.run<T>({
    step: call.step,
    system: renderTemplate(template.system, call.vars),
    prompt: renderTemplate(template.prompt, call.vars),
    access: call.access,
    ...(call.cwd !== undefined ? { cwd: call.cwd } : {}),
    ...(call.readRoots !== undefined ? { readRoots: call.readRoots } : {}),
    ...(call.tools !== undefined ? { tools: call.tools } : {}),
    schema: call.schema,
    model: stepModel(ctx.factory, call.step),
    transcriptPath: ctx.run.transcriptPath(call.as ?? call.step),
    onAttempt: (usage) => ctx.metrics?.recordAgent(call.as ?? call.step, usage),
  });
  switch (result.kind) {
    case 'ok':
      return { ok: true, output: result.output, costUsd: result.costUsd };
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
