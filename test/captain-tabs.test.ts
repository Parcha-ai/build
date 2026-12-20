// node -r ts-node/register/transpile-only test/captain-tabs.test.ts
import assert from 'node:assert/strict';
import { EMPTY_CAPTAIN_TABS, FACTORY_TAB, closeCaptainTab, openCaptainTab, pruneCaptainTabs } from '../src/renderer/utils/captain-tabs';

let s = openCaptainTab(EMPTY_CAPTAIN_TABS, 'a');
assert.deepEqual(s, { tabs: ['a'], active: 'a' });
s = openCaptainTab(s, 'b');
s = openCaptainTab(s, 'c');
assert.deepEqual(s, { tabs: ['a', 'b', 'c'], active: 'c' });
s = openCaptainTab(s, 'a'); // reopening switches, no duplicate
assert.deepEqual(s, { tabs: ['a', 'b', 'c'], active: 'a' });
assert.equal(openCaptainTab(s, FACTORY_TAB).active, FACTORY_TAB);
// closing the active tab moves to the next one, then the previous, then Factory
assert.deepEqual(closeCaptainTab(s, 'a'), { tabs: ['b', 'c'], active: 'b' });
assert.deepEqual(closeCaptainTab({ tabs: ['a', 'b'], active: 'b' }, 'b'), { tabs: ['a'], active: 'a' });
assert.deepEqual(closeCaptainTab({ tabs: ['a'], active: 'a' }, 'a'), { tabs: [], active: FACTORY_TAB });
// closing a background tab keeps the active one
assert.deepEqual(closeCaptainTab({ tabs: ['a', 'b'], active: 'a' }, 'b'), { tabs: ['a'], active: 'a' });
// deleted sessions disappear
assert.deepEqual(pruneCaptainTabs({ tabs: ['a', 'b'], active: 'b' }, (id) => id === 'a'), { tabs: ['a'], active: FACTORY_TAB });
const same = { tabs: ['a'], active: 'a' };
assert.equal(pruneCaptainTabs(same, () => true), same);
console.log('captain-tabs: 10 checks passed');
