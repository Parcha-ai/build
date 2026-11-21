import { app } from 'electron';

/**
 * Get the session store name, separated by dev vs prod to prevent
 * concurrent read-modify-write race conditions from losing data.
 *
 * Dev uses 'claudette-sessions-dev', prod uses 'claudette-sessions'.
 */
export function getSessionStoreName(): string {
  return 'claudette-sessions';
}

/**
 * Workspace registry store (Machines → Projects). Mirrors getSessionStoreName:
 * the dev/prod split comes from Electron's per-app userData directory.
 * Holds metadata only, never secrets.
 */
export function getProjectsStoreName(): string {
  return 'claudette-projects';
}

/** Agent bus message log (captain <-> agent messages, capped per project). */
export function getAgentBusStoreName(): string {
  return 'claudette-agent-bus';
}
