import { readFileSync } from 'fs';
import { SSHService } from '../src/main/services/ssh.service';
import { remoteProfileToSSHConfig } from '../src/shared/utils/remote-profile';
import type { RemoteProfile } from '../src/shared/types';
async function main() {
 if (process.env.BUILD_LIVE_REMOTE_DISCOVERY !== '1') throw new Error('Set BUILD_LIVE_REMOTE_DISCOVERY=1 for a read-only scan of saved dev remotes.');
 const store = JSON.parse(readFileSync(process.env.BUILD_DEV_SETTINGS_PATH || '/tmp/grep-build-dev/claudette-settings.json','utf8'));
 const profiles: RemoteProfile[] = store.remoteProfiles || store.settings?.remoteProfiles || [];
 if (!profiles.length) throw new Error('No saved remote profiles.');
 const service = new SSHService();
 for (const profile of profiles.filter(p => !process.env.BUILD_LIVE_REMOTE_HOST || p.host === process.env.BUILD_LIVE_REMOTE_HOST)) {
  const id = `read-only-discovery-${profile.id}`;
  try {
   const scan = await service.scanRemoteSessions(id,remoteProfileToSSHConfig(profile));
   const rows = scan.sessions;
   console.log(JSON.stringify({profileId:profile.id,claude:rows.filter(r=>r.harness==='claude').length,codex:rows.filter(r=>r.harness==='codex').length,projects:new Set(rows.map(r=>r.cwd)).size}));
   const codex = rows.find(r=>r.harness==='codex');
   if(codex){const transcript=await service.fetchRemoteCodexTranscript(id,remoteProfileToSSHConfig(profile),codex.nativeId);if(!transcript)throw new Error('Exact Codex transcript lookup returned empty.');console.log('Exact Codex history lookup passed (content not printed).');}
  } finally { service.disconnect(id); }
 }
}
main().catch(error=>{console.error(error instanceof Error?error.message:String(error));process.exitCode=1;});
