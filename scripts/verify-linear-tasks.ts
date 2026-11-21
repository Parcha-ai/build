import { execFileSync } from 'child_process';
import path from 'path';

// Behavioral checks run in separate processes so renderer mocks cannot affect
// the main-process service. Type correctness is checked by the normal tsc pass.
for (const test of ['linear-task-service.ts', 'linear-task-store.test.ts']) {
  execFileSync(process.execPath, ['-r', 'ts-node/register/transpile-only', path.resolve(__dirname, '../test', test)], { stdio: 'inherit' });
}
