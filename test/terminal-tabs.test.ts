// node -r ts-node/register/transpile-only test/terminal-tabs.test.ts
import assert from 'node:assert/strict';
import { EMPTY_TERMINALS, addTerminal, removeTerminal } from '../src/renderer/utils/terminal-tabs';

const three = ['a', 'b', 'c'].reduce(addTerminal, { ...EMPTY_TERMINALS, front: false });
assert.deepEqual(three.tabs.map((t) => t.name), ['Terminal', 'Terminal 2', 'Terminal 3']);
assert.equal(three.activeId, 'c');
assert.equal(three.front, true, 'a new terminal comes to the front');
const active = { ...three, activeId: 'b' };
assert.equal(removeTerminal(active, 'b').activeId, 'c', 'closing the active tab moves to its neighbour');
assert.equal(removeTerminal(active, 'a').activeId, 'b', 'closing another tab keeps the active one');
assert.equal(removeTerminal(three, 'c').activeId, 'b');
assert.deepEqual(addTerminal(removeTerminal(three, 'b'), 'd').tabs.map((t) => t.name), ['Terminal', 'Terminal 3', 'Terminal 2']);
assert.equal(['a', 'b', 'c'].reduce(removeTerminal, three).activeId, null);
assert.equal(removeTerminal(three, 'nope'), three);
console.log('terminal-tabs: ok');
