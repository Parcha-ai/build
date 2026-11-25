import assert from 'node:assert/strict';
import { formatCaptainMessage, parseRelayedMessage } from '../src/shared/utils/captain';
import { formatHqMessage } from '../src/shared/utils/build-hq';

assert.deepEqual(parseRelayedMessage(formatCaptainMessage('AgentRun Console', 'Rebase onto main.')), { sender: 'Captain · AgentRun Console', body: 'Rebase onto main.' });
assert.deepEqual(parseRelayedMessage(formatHqMessage('Status on the deploy PR?')), { sender: 'Q · via Build HQ', body: 'Status on the deploy PR?' });
assert.equal(parseRelayedMessage('Please fix the **Captain (x):** thing'), null, 'only a leading tag counts');
assert.equal(parseRelayedMessage('plain message'), null);
assert.equal(parseRelayedMessage(undefined), null);
console.log('relayed-message: 5 checks passed');
