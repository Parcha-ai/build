import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';

export interface DesktopProjectLocation {
  host: string;
  username?: string;
  port?: number;
  cwd: string;
  remoteHome?: string;
}

type RecordValue = Record<string, unknown>;
const record = (value: unknown): RecordValue | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : undefined;
const string = (value: unknown): string | undefined => typeof value === 'string' && value.trim() ? value.trim() : undefined;
const canonicalPath = (value: string): string => path.posix.normalize(value).replace(/\/$/, '') || '/';

function address(value: string): { host: string; username?: string } {
  const at = value.lastIndexOf('@');
  return {
    host: (at < 0 ? value : value.slice(at + 1)).replace(/^\[|\]$/g, '').toLowerCase(),
    ...(at < 0 ? {} : { username: value.slice(0, at) }),
  };
}

export interface DesktopProjectMetadata { name?: string; pinned?: boolean; projectPath?: string }

/** Only explicit saved project labels are accepted, never session/chat titles. */
export function matchDesktopProjectMetadata(metadata: unknown, location: DesktopProjectLocation): DesktopProjectMetadata | undefined {
  const state = record(metadata);
  if (!state || !location.cwd.startsWith('/')) return undefined;
  const normalizeRemotePath = (value: string): string => value === '~' && location.remoteHome ? location.remoteHome : value.startsWith('~/') && location.remoteHome ? path.posix.join(location.remoteHome, value.slice(2)) : value;
  const target = address(location.host);
  const username = location.username || target.username;
  const names = new Set<string>();
  const pins = new Set<boolean>();
  const pinnedIds = Array.isArray(state['pinned-project-ids']) ? state['pinned-project-ids'] : undefined;
  const cwd = canonicalPath(location.cwd);
  let projectPath: string | undefined;
  const add = (project: RecordValue, name: string | undefined, root: string) => {
    if (!root.startsWith('/')) return;
    const canonical = canonicalPath(root);
    if (cwd !== canonical && !cwd.startsWith(canonical === '/' ? '/' : canonical + '/')) return;
    if (projectPath && canonical.length < projectPath.length) return;
    if (!projectPath || canonical.length > projectPath.length) { names.clear(); pins.clear(); projectPath = canonical; }
    if (name) names.add(name);
    if (pinnedIds && string(project.id)) pins.add(pinnedIds.includes(project.id));
  };
  if (target.host === 'local') {
    for (const raw of Object.values(record(state['local-projects']) || {})) {
      const project = record(raw);
      const name = string(project?.name);
      if (project && Array.isArray(project.rootPaths)) for (const root of project.rootPaths) {
        if (typeof root === 'string') add(project, name, root);
      }
    }
    if (!names.size) {
      for (const [root, raw] of Object.entries(record(state['electron-workspace-root-labels']) || {})) {
        const label = string(raw);
        if (label) add({}, label, root);
      }
    }
  } else {
    const connections = Array.isArray(state['codex-managed-remote-connections']) ? state['codex-managed-remote-connections'] : [];
    const projects = Array.isArray(state['remote-projects']) ? state['remote-projects'] : [];
    for (const raw of projects) {
      const project = record(raw);
      const label = string(project?.label);
      const savedPath = string(project?.remotePath);
      const remotePath = savedPath ? normalizeRemotePath(savedPath) : undefined;
      const hostId = string(project?.hostId);
      if (!project || !remotePath?.startsWith('/') || !hostId) continue;
      const connection = connections.map(record).find(item => item?.hostId === hostId);
      const hostname = string(connection?.hostname);
      // Legacy discovered SSH connections are keyed by the SSH alias itself.
      const discoveredAlias = hostId.startsWith('remote-ssh-discovered:') ? hostId.slice('remote-ssh-discovered:'.length) : undefined;
      const endpoint = address(hostname || discoveredAlias || '');
      const alias = string(connection?.alias);
      if (target.host !== endpoint.host && (!alias || target.host !== address(alias).host)) continue;
      // Unknown user is not evidence that two remote accounts share a workspace.
      if (username && endpoint.username !== username) continue;
      const rawPort = connection?.sshPort;
      const port = rawPort == null ? 22 : Number(rawPort);
      if (!Number.isInteger(port) || port !== (location.port || 22)) continue;
      add(project, label, remotePath);
    }
  }
  // Ambiguous saved labels must not silently overwrite the Build project name.
  if (names.size > 1 || pins.size > 1) return undefined;
  const name = names.size === 1 ? names.values().next().value : undefined;
  const pinned = pins.size === 1 ? pins.values().next().value : undefined;
  return projectPath ? { name, pinned, projectPath } : undefined;
}

export function matchDesktopProjectName(metadata: unknown, location: DesktopProjectLocation): string | undefined {
  return matchDesktopProjectMetadata(metadata, location)?.name;
}

let cached: { filename: string; stamp: string; value: unknown } | undefined;
let pending: { filename: string; stamp: string; promise: Promise<unknown> } | undefined;

/** Read-only desktop metadata lookup. Missing/malformed state is a normal miss. */
export async function findDesktopProjectMetadata(location: DesktopProjectLocation): Promise<DesktopProjectMetadata | undefined> {
  const filename = path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), '.codex-global-state.json');
  try {
    const stat = await fs.stat(filename);
    if (stat.size > 32 * 1024 * 1024) return undefined;
    const stamp = `${stat.mtimeMs}:${stat.size}`;
    if (cached?.filename !== filename || cached.stamp !== stamp) {
      if (pending?.filename !== filename || pending.stamp !== stamp) {
        const promise = fs.readFile(filename, 'utf8').then(JSON.parse);
        pending = { filename, stamp, promise };
      }
      const reading = pending;
      const value = await reading.promise;
      if (pending === reading) { cached = { filename, stamp, value }; pending = undefined; }
      return matchDesktopProjectMetadata(value, location);
    }
    return matchDesktopProjectMetadata(cached.value, location);
  } catch {
    cached = undefined;
    pending = undefined;
    return undefined;
  }
}

export async function findDesktopProjectName(location: DesktopProjectLocation): Promise<string | undefined> {
  return (await findDesktopProjectMetadata(location))?.name;
}
