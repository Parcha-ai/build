import assert from 'assert';
import { migrateRemoteProfiles, sanitizeRemoteProfile } from '../src/main/services/remote-profiles';
import { remoteProfileToSSHConfig } from '../src/shared/utils/remote-profile';
import type { SavedSSHConfig } from '../src/shared/types';

const legacy: SavedSSHConfig = {
  host: 'server.example.com', port: '22', username: 'ubuntu', privateKeyPath: '/keys/dev',
  remoteWorkdir: '~/project', sessionName: 'Old session', worktreeScript: 'do not replay this',
  worktreeRoot: '~/trees', syncSettings: true,
};
const profiles = migrateRemoteProfiles({
  original: legacy,
  otherUser: { ...legacy, username: 'deploy' },
  otherPort: { ...legacy, port: '2222' },
}, { ...legacy, host: 'SERVER.EXAMPLE.COM', remoteWorkdir: '~/latest', forwardGitHubCredentials: true });
assert.equal(profiles.length, 3, 'host, username, and port distinguish connections');
const primary = profiles.find(profile => profile.username === 'ubuntu' && profile.port === 22)!;
assert.equal(primary.defaultDirectory, '~/latest', 'last-used defaults win only for the same identity');
assert.equal(primary.forwardGitHubCredentials, true);
assert(profiles.filter(profile => profile.id !== primary.id).every(profile => !profile.forwardGitHubCredentials));
assert.equal(migrateRemoteProfiles({ old: legacy }, null)[0].id, primary.id, 'stable IDs ignore hostname case');
assert(!('worktreeScript' in primary), 'legacy scripts never become automatic profile setup');
assert(!('sessionName' in primary));

const input = { ...primary, passphrase: 'secret', password: 'secret', unrelated: 'secret' };
const sanitized = sanitizeRemoteProfile(input, primary.id);
assert(!JSON.stringify(sanitized).includes('secret'), 'saving uses a strict field allowlist');
assert.equal(sanitizeRemoteProfile({ ...primary, forwardGitHubCredentials: undefined }, primary.id).forwardGitHubCredentials, false);
assert.throws(() => sanitizeRemoteProfile({ ...primary, port: 0 }, primary.id), /port/);
assert.throws(() => sanitizeRemoteProfile({ ...primary, port: 65536 }, primary.id), /port/);
assert.throws(() => sanitizeRemoteProfile({ ...primary, host: 'bad\nhost' }, primary.id), /line breaks/);
assert.throws(() => sanitizeRemoteProfile({ ...primary, worktreeRoot: 'relative/path' }, primary.id), /absolute/);
assert.deepEqual(migrateRemoteProfiles({ broken: { ...legacy, username: '' } }, undefined), []);

const connection = remoteProfileToSSHConfig(primary, '/another/repo', 'ephemeral');
assert.equal(connection.remoteWorkdir, '/another/repo');
assert.equal(connection.passphrase, 'ephemeral');
assert.equal(connection.worktreeScript, undefined);
assert(!('passphrase' in primary), 'using a profile never mutates its persistent record');
assert(!('passphrase' in remoteProfileToSSHConfig(primary)), 'empty passphrases are not stored in connection snapshots');
console.log('Remote profiles verified: migration identity, saved defaults, secret stripping, validation, and session connection snapshots.');
