/** Wires scheduled jobs into `factory listen` (FAC-71, spec §17). */
import type { Channel } from '../channel/channel.js';
import type { FactoryConfig, ProjectConfig } from '../config.js';
import type { TaskStore } from '../tasks/store.js';
import type { AgentRunner } from '../types.js';
import { realTimers } from '../watch/supervisor.js';
import type { Timers } from '../watch/supervisor.js';
import type { JobDefinition } from './job.js';
import { loadProjectJobs } from './job.js';
import { resumeJobRun, startJobRun } from './run.js';
import type { JobRunDeps } from './run.js';
import { startJobScheduler } from './scheduler.js';
import { takeResumeOrders } from './state.js';

export interface StartJobsOptions {
  configFile: string;
  factory: FactoryConfig;
  projects: ReadonlyMap<string, ProjectConfig>;
  channel: Channel;
  runnerFor: (project: ProjectConfig) => AgentRunner;
  tasks: TaskStore;
  log: (line: string) => void;
  timers?: Timers;
  now?: () => Date;
}

/** Loads the jobs of every project and starts the scheduler when at least one loaded; a bad file is logged. */
export async function startProjectJobs(options: StartJobsOptions): Promise<{ stop(): Promise<void> } | undefined> {
  const { factory, log } = options;
  const jobs: JobDefinition[] = [];
  for (const [name] of options.projects) {
    const loaded = await loadProjectJobs(options.configFile, name);
    for (const error of loaded.errors) log(`job file rejected — ${error.message}`);
    const slackChannel = Object.entries(factory.slack.channels).find(([, project]) => project === name)?.[0];
    for (const job of loaded.jobs) {
      if (slackChannel === undefined) log(`job ${name}/${job.name} rejected — project ${name} has no channel in slack.channels`);
      else jobs.push(job);
    }
  }
  if (jobs.length === 0) return undefined;
  const depsFor = (project: string): JobRunDeps => {
    const config = options.projects.get(project)!;
    const slackChannel = Object.entries(factory.slack.channels).find(([, p]) => p === project)![0];
    return { factory, project: config, channel: options.channel, slackChannel, runner: options.runnerFor(config), tasks: options.tasks, log };
  };
  return startJobScheduler({
    jobs,
    timers: options.timers ?? realTimers,
    now: options.now ?? (() => new Date()),
    log,
    run: async (job) => {
      await startJobRun(depsFor(job.project), job);
    },
    resumeDue: async () => {
      for (const { state, order } of await takeResumeOrders(factory.home)) {
        const job = jobs.find((j) => j.project === state.project && j.name === state.job);
        if (job === undefined) {
          log(`job run ${state.runId}: cannot resume, the job ${state.project}/${state.job} is no longer loaded`);
          continue;
        }
        await resumeJobRun(depsFor(job.project), job, state, order.tokenBudget);
      }
    },
  });
}
