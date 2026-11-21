import type { RemoteProfile, SSHConfig } from '../types';

/** Copy only connection fields; passphrases remain scoped to the current form. */
export function remoteProfileToSSHConfig(profile: RemoteProfile, directory = profile.defaultDirectory, passphrase?: string): SSHConfig {
  return {
    host: profile.host,
    port: profile.port,
    username: profile.username,
    privateKeyPath: profile.privateKeyPath,
    remoteWorkdir: directory,
    syncSettings: profile.syncSettings,
    forwardGitHubCredentials: profile.forwardGitHubCredentials === true,
    ...(passphrase ? { passphrase } : {}),
  };
}
