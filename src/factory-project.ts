import type { ProjectConfig } from './config.js';
import { FACTORY_ONLY_FLOWS, FLOW_NAMES, REQUEST_TYPES } from './types.js';
import type { FlowName, RequestType } from './types.js';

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

/** The request types that exist only in the factory's own project. */
export const FACTORY_ONLY_REQUEST_TYPES: readonly RequestType[] = ['debug'];

/** The request types that exist only in projects other than the factory's own (the counterpart of `debug`). */
export const NON_FACTORY_REQUEST_TYPES: readonly RequestType[] = ['product-debug'];

/** The request types a controller follow-on may name in a project. */
export function requestTypesFor(isFactory: boolean): RequestType[] {
  return isFactory ? REQUEST_TYPES.filter((t) => !NON_FACTORY_REQUEST_TYPES.includes(t)) : factoryOnly(isFactory, REQUEST_TYPES, FACTORY_ONLY_REQUEST_TYPES);
}

/** The flows a task may run in a project. */
export function flowsFor(isFactory: boolean): FlowName[] {
  return factoryOnly(isFactory, FLOW_NAMES, FACTORY_ONLY_FLOWS);
}
