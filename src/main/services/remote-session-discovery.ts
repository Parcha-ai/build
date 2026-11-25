import { stripHarnessPreamble } from '../../shared/utils/harness-preamble';
import { createHash } from 'crypto';
import path from 'path';
import type { RemoteProfile, Session, SSHConfig } from '../../shared/types';
import { remoteProfileToSSHConfig } from '../../shared/utils/remote-profile';
import { findDesktopProjectMetadata } from './desktop-project-metadata';
import type { RemoteSessionMetadata } from './remote-session-scan';

export function remoteEndpoint(config: Pick<SSHConfig, 'host' | 'username' | 'port'>): string {
  return JSON.stringify([config.host.trim().toLowerCase(), config.username, config.port || 22]);
}
export function remoteSessionId(config: SSHConfig, row: RemoteSessionMetadata): string {
  return `remote-${createHash('sha256').update(JSON.stringify([remoteEndpoint(config), row.harness, row.nativeId])).digest('hex').slice(0, 32)}`;
}
export async function remoteMetadataToSession(profile: RemoteProfile, row: RemoteSessionMetadata, remoteHome?: string): Promise<Session> {
 const sshConfig = remoteProfileToSSHConfig(profile, row.cwd);
 const metadata = await findDesktopProjectMetadata({ host: profile.host, username: profile.username, port: profile.port, cwd: row.cwd, remoteHome });
 const nativeProjectName = metadata?.name || row.projectName;
 return {
  id: remoteSessionId(sshConfig, row), name: stripHarnessPreamble(row.title).trim() || `${row.harness} ${row.nativeId.slice(0,8)}`,
  projectName: nativeProjectName || path.posix.basename(row.cwd) || row.cwd,
  nativeProjectName, nativeProjectPath: metadata?.projectPath || row.projectPath, nativeProjectPinned: metadata?.pinned ?? row.projectPinned,
  repoPath: row.cwd, worktreePath: row.cwd, branch: row.branch, sshConfig,
  remoteProfileId: profile.id, remoteNativeSessionId: row.nativeId, remoteHarness: row.harness,
  ...(row.harness === 'claude' ? { sdkSessionId: row.nativeId } : {}),
  model: row.harness === 'codex' ? 'codex:gpt-6-sol' : 'claude-sonnet-5',
  status: 'stopped', ports: { web: 0, api: 0, debug: 0 }, createdAt: new Date(row.created * 1000), updatedAt: new Date(row.mtime * 1000), setupScript: '', isDevMode: true,
 };
}
