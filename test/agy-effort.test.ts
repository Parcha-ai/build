import assert from 'node:assert/strict';
import { buildAgyArgs } from '../src/shared/utils/antigravity';

const args = buildAgyArgs({ modelSlug: 'gemini-3-pro', permissions: { mode: 'auto' }, effort: 'high' });
assert.deepEqual(args.slice(args.indexOf('--effort'), args.indexOf('--effort') + 2), ['--effort', 'high']);
assert.ok(!buildAgyArgs({ permissions: {}, effort: 'ultra' }).includes('--effort'), 'unknown effort is dropped');
assert.ok(!buildAgyArgs({ permissions: {} }).includes('--effort'));
console.log('agy effort: 3 checks pass');
