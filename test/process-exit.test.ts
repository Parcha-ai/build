// npx tsx test/process-exit.test.ts
import { EventEmitter } from 'events';
import assert from 'assert';
import { waitForProcessEnd } from '../src/main/utils/process-exit';

const withTimeout = <T>(p: Promise<T>, ms = 500) =>
  Promise.race([p, new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), ms))]);

(async () => {
  // SSH bridge that never starts: only 'error' fires. Used to hang forever.
  const failed = Object.assign(new EventEmitter(), { exitCode: null });
  const failedEnd = waitForProcessEnd(failed);
  setTimeout(() => failed.emit('error', new Error('Connection timeout')), 10);
  assert.strictEqual(await withTimeout(failedEnd), null, 'start failure ends the wait with null');

  // Normal exit.
  const ok = Object.assign(new EventEmitter(), { exitCode: null });
  const okEnd = waitForProcessEnd(ok);
  setTimeout(() => ok.emit('exit', 0), 10);
  assert.strictEqual(await withTimeout(okEnd), 0, 'exit code is passed through');

  // Error after exit keeps the exit code.
  const both = Object.assign(new EventEmitter(), { exitCode: null });
  const bothEnd = waitForProcessEnd(both);
  both.emit('exit', 3);
  both.emit('error', new Error('late'));
  assert.strictEqual(await withTimeout(bothEnd), 3, 'first settle wins');

  // Already exited before we started waiting.
  assert.strictEqual(await withTimeout(waitForProcessEnd(Object.assign(new EventEmitter(), { exitCode: 7 }))), 7, 'already exited');

  console.log('process-exit: 4 checks passed');
})().catch((e) => { console.error(e); process.exit(1); });
