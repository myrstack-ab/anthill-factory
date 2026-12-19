import type { ProjectConfig } from './config.js';
import { FLOW_NAMES } from './types.js';
import type { FlowName } from './types.js';

/** The project `name` of the factory's own repository. Features that exist only there key off it. */
export const FACTORY_PROJECT = 'anthill-factory';

/** True only for the factory's own project. Every entry point computes the flag once with this. */
export function isFactoryProject(project: string | Pick<ProjectConfig, 'name'>): boolean {
  return (typeof project === 'string' ? project : project.name) === FACTORY_PROJECT;
}

/** `all` when `isFactory`, otherwise `all` without the items in `only`. */
export function factoryOnly<T>(isFactory: boolean, all: readonly T[], only: readonly T[]): T[] {
  return isFactory ? [...all] : all.filter((item) => !only.includes(item));
}

/** The flows that exist only in the factory's own project. */
export const FACTORY_ONLY_FLOWS: readonly FlowName[] = ['factory-debug'];

/** The flows a project has. */
export function flowsFor(isFactory: boolean): FlowName[] {
  return factoryOnly(isFactory, FLOW_NAMES, FACTORY_ONLY_FLOWS);
}

/** Why a flow cannot be used in this project; undefined when it can. It does not name the factory. */
export function flowRefusal(flow: FlowName, isFactory: boolean): string | undefined {
  return !isFactory && FACTORY_ONLY_FLOWS.includes(flow) ? `flow ${flow} does not exist in this project` : undefined;
}
