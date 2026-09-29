import { createHash } from 'crypto';
import type { RemoteProfile, SavedSSHConfig } from '../../shared/types';

const text = (value: unknown): string => typeof value === 'string' ? value.trim() : '';

/** Explicit allowlist prevents renderer input or legacy records from storing secrets. */
export function sanitizeRemoteProfile(value: Partial<RemoteProfile>, id: string): RemoteProfile {
  const profile: RemoteProfile = {
    id,
    name: text(value.name),
    host: text(value.host),
    port: Number(value.port ?? 22),
    username: text(value.username),
    privateKeyPath: text(value.privateKeyPath),
    defaultDirectory: text(value.defaultDirectory) || '~',
    worktreeRoot: text(value.worktreeRoot) || '~/.build/worktrees',
    syncSettings: value.syncSettings !== false,
    forwardGitHubCredentials: value.forwardGitHubCredentials === true,
  };
  if (!profile.name || !profile.host || !profile.username || !profile.privateKeyPath) {
    throw new Error('Remote name, host, username, and private key are required.');
  }
  if (!Number.isInteger(profile.port) || profile.port < 1 || profile.port > 65535) throw new Error('SSH port must be between 1 and 65535.');
  if (Object.values(profile).some(value => typeof value === 'string' && /[\0\r\n]/.test(value))) throw new Error('Remote settings cannot contain line breaks.');
  for (const directory of [profile.defaultDirectory, profile.worktreeRoot]) {
    if (!(directory.startsWith('/') || directory === '~' || directory.startsWith('~/'))) throw new Error('Remote directories must be absolute paths or start with ~/.');
  }
  return profile;
}

/** One-time import. Last-used settings win for an identical host/user/port. */
export function migrateRemoteProfiles(byHost: Record<string, SavedSSHConfig> | undefined, last: SavedSSHConfig | null | undefined): RemoteProfile[] {
  const profiles = new Map<string, RemoteProfile>();
  for (const saved of [...Object.values(byHost || {}), ...(last ? [last] : [])]) {
    if (!saved || typeof saved !== 'object') continue;
    const identity = JSON.stringify([text(saved.host).toLowerCase(), text(saved.username), Number(saved.port || 22)]);
    const id = `remote-${createHash('sha256').update(identity).digest('hex').slice(0, 24)}`;
    try {
      profiles.set(id, sanitizeRemoteProfile({
        name: `${text(saved.username)}@${text(saved.host)}${Number(saved.port || 22) === 22 ? '' : `:${saved.port}`}`,
        host: saved.host,
        port: Number(saved.port || 22),
        username: saved.username,
        privateKeyPath: saved.privateKeyPath,
        defaultDirectory: saved.remoteWorkdir || '~',
        worktreeRoot: saved.worktreeRoot,
        syncSettings: saved.syncSettings,
        forwardGitHubCredentials: saved.forwardGitHubCredentials === true,
      }, id));
    } catch {
      // Invalid legacy forms remain untouched in their old keys for manual repair.
    }
  }
  return [...profiles.values()];
}
