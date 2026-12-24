// node -r ts-node/register/transpile-only test/main-content-hooks.test.ts
// MainContent returns early (Tasks view, no active session). Any hook below
// those returns runs on some renders and not others: React then throws
// "Rendered fewer hooks than expected" and the whole view goes blank (this
// happened opening a new chat from a Captain screen, v0.5.138-0.5.140).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const src = readFileSync(join(__dirname, '../src/renderer/components/layout/MainContent.tsx'), 'utf8');
const firstEarlyReturn = src.indexOf('  if (isTasksViewActive) {');
assert.ok(firstEarlyReturn > 0, 'MainContent early return marker not found; update this test');
const after = src.slice(firstEarlyReturn);
const hookCalls = after.match(/(?:^|[^\w.])(?:React\.)?use[A-Z]\w*\s*\(/gm) || [];
assert.deepEqual(hookCalls, [], `hooks after MainContent's early returns: ${hookCalls.join(', ')}`);
console.log('main-content-hooks: ok');
