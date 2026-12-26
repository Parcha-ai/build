import assert from 'node:assert/strict';
import { formatCaptainKickoff, formatCaptainPromotion } from '../src/shared/utils/captain';
import { titleSourceText } from '../src/shared/utils/title-source';

assert.equal(titleSourceText('**Captain (AgentRun):** Rebase onto main and rerun CI.'), 'Rebase onto main and rerun CI.');
assert.equal(titleSourceText('The current turn is not in PLAN mode. Any earlier instruction to remain in PLAN mode or return only a plan no longer applies. Follow the current request within the active sandbox and approval policy.\n\nship the deploy button'), 'ship the deploy button');
assert.equal(titleSourceText('<selected-element index="1" selector="#cta">x</selected-element>\n\nmake it green'), 'make it green');
assert.equal(titleSourceText(formatCaptainPromotion('Console')), '', 'Make Captain never titles the chat');
assert.equal(titleSourceText(formatCaptainKickoff('Console')), '');
console.log('session title source: 5 checks pass');
