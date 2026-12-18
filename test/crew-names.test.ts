// node -r ts-node/register/transpile-only test/crew-names.test.ts
import assert from 'node:assert/strict';
import { distinctCrewName } from '../src/shared/utils/captain';

const crew = ['Presentation compare: charts', 'Presentation compare: export to PDF', 'Presentation copy pass', 'OSS Wrapped: stats'];
assert.equal(distinctCrewName(crew[0], crew), 'Charts');
assert.equal(distinctCrewName(crew[1], crew), 'Export to PDF');
assert.equal(distinctCrewName(crew[2], crew), 'Copy pass');
assert.equal(distinctCrewName(crew[3], crew), 'OSS Wrapped: stats'); // shares nothing
assert.equal(distinctCrewName('Fix login bug', ['Fix login bug', 'Fix signup bug']), 'Login bug');
// Never strips to nothing: identical names stay whole.
assert.equal(distinctCrewName('Presentation compare', ['Presentation compare', 'Presentation compare']), 'Presentation compare');
assert.equal(distinctCrewName('Charts', ['Charts', 'Charts page']), 'Charts');
assert.equal(distinctCrewName('Solo task', ['Solo task']), 'Solo task');
console.log('crew-names: 8 checks passed');
