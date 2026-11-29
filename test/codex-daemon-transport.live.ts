// Live check against a host running the managed Codex daemon (read-only calls).
// Usage: npx tsx test/codex-daemon-transport.live.ts <ssh-host> [threadId]
import { spawn } from 'node:child_process';
import { connectCodexDaemonOverStdio, CODEX_DAEMON_PROXY_ARGS } from '../src/main/services/codex-daemon-transport';
import { CodexAppServerConnection } from '../src/main/services/codex-app-server-connection';

const [host = 'm', threadId, action] = process.argv.slice(2);
const child = spawn('ssh', ['-o', 'BatchMode=yes', host, `bash -lc 'codex ${CODEX_DAEMON_PROXY_ARGS.join(' ')}'`], { stdio: ['pipe', 'pipe', 'inherit'] });
const streams = connectCodexDaemonOverStdio(child.stdin!, child.stdout!);
const connection = new CodexAppServerConnection(streams.input, streams.output);

(async () => {
  await connection.initialize();
  console.log('ok initialize');
  const loaded = await connection.request('thread/loaded/list', {});
  console.log('ok loaded threads:', JSON.stringify(loaded).slice(0, 300));
  if (threadId) {
    const read = await connection.request('thread/read', { threadId, includeTurns: false });
    const thread = read.thread as Record<string, unknown> | undefined;
    console.log('ok thread/read:', thread?.id, thread?.status ? JSON.stringify(thread.status) : '');
    if (action === 'load') {
      // Make the daemon load (and hold the writer lock for) a throwaway thread.
      await connection.request('thread/resume', { threadId, cwd: '/tmp' });
      console.log('ok daemon loaded', threadId);
    }
  }
  connection.endInput();
  connection.dispose();
  child.kill();
  process.exit(0);
})().catch((error) => {
  console.error('FAIL', error);
  child.kill();
  process.exit(1);
});
