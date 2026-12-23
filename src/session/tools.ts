import { tool } from '@anthropic-ai/claude-agent-sdk';
import { createControllerTools, fileTaskTool } from '../steps/controller.js';
import type { ControllerOptions, ControllerSession } from '../steps/controller.js';
import { createSessionGitHubTools } from './github.js';
import type { SessionGitHubDeps } from './github.js';
import type { SessionControl } from './manager.js';
import type { PullRequestStatusReader } from '../git/github.js';
import type { RunContext, SdkTool } from '../types.js';

export interface SessionToolOptions {
  /** Lists and ends interactive sessions for `list_sessions` and `terminate_session`. */
  sessions?: SessionControl;
  shutdown?: () => Promise<void>;
  importIssue?: ControllerOptions['importIssue'];
  pullRequestStatus?: PullRequestStatusReader;
  /** Asks the watch for an update check now; resolves false when there is no watch. */
  requestUpdate?: () => Promise<boolean>;
  /** The session's checkout, where `push_branch` runs. */
  cwd?: string;
  github?: SessionGitHubDeps;
}

/** The session agent's factory tools: the controller's task, run, log, issue, import and shutdown tools (not `review_pull_request`: a session cannot merge) plus `list_sessions`, `terminate_session`, `file_task`, `push_branch`, `open_pull_request` and `request_update`. */
export function createSessionTools(ctx: RunContext, session: ControllerSession, sourceTs: string, options: SessionToolOptions = {}): SdkTool[] {
  const controller = createControllerTools(ctx, session, {
    ...(options.sessions !== undefined ? { sessions: options.sessions } : {}),
    ...(options.shutdown !== undefined ? { shutdown: options.shutdown } : {}),
    ...(options.importIssue !== undefined ? { importIssue: options.importIssue } : {}),
    ...(options.pullRequestStatus !== undefined ? { pullRequestStatus: options.pullRequestStatus } : {}),
  });
  const requestUpdate = tool(
    'request_update',
    'Asks the factory watch to check for an update right now and apply it. An update restarts the listener: this session is saved and resumes in this thread afterwards. Fails when the factory does not run under the watch.',
    {},
    async () => {
      let started = false;
      try {
        started = options.requestUpdate === undefined ? false : await options.requestUpdate();
      } catch (err) {
        return { content: [{ type: 'text' as const, text: `could not ask for an update: ${err instanceof Error ? err.message : String(err)}` }], isError: true as const };
      }
      if (!started) return { content: [{ type: 'text' as const, text: 'this factory does not run under the watch; there is nothing to ask for an update' }], isError: true as const };
      return { content: [{ type: 'text' as const, text: 'The update check is requested. If an update applies, the listener restarts and this session resumes afterwards.' }] };
    },
  );
  const noMerge = controller.filter((t) => (t as { name: string }).name !== 'review_pull_request');
  return [...noMerge, fileTaskTool(ctx, session, sourceTs), ...createSessionGitHubTools(ctx, session, options.cwd, options.github), requestUpdate] as unknown as SdkTool[];
}
