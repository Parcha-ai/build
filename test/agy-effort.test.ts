import assert from 'node:assert/strict';
import { buildAgyArgs } from '../src/shared/utils/antigravity';

// agy fails the turn with "--model X conflicts with --effort=Y": the slug already carries the effort.
const withModel = buildAgyArgs({ modelSlug: 'gemini-4-neon-xhigh', permissions: { skipPermissions: true }, effort: 'high' });
assert.ok(!withModel.includes('--effort'), 'no --effort next to --model');
assert.deepEqual(withModel.slice(withModel.indexOf('--model'), withModel.indexOf('--model') + 2), ['--model', 'gemini-4-neon-xhigh']);
const noModel = buildAgyArgs({ permissions: { mode: 'auto' }, effort: 'high' });
assert.deepEqual(noModel.slice(noModel.indexOf('--effort'), noModel.indexOf('--effort') + 2), ['--effort', 'high']);
assert.ok(!buildAgyArgs({ permissions: {}, effort: 'ultra' }).includes('--effort'), 'unknown effort is dropped');
assert.ok(!buildAgyArgs({ permissions: {} }).includes('--effort'));
console.log('agy effort: 5 checks pass');
