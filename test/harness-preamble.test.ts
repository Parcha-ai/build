import assert from 'node:assert/strict';
import { stripHarnessPreamble } from '../src/shared/utils/harness-preamble';

const sent = `<mission_control_policy>
Harness: codex
- Effort: high. Match reasoning depth to this setting.
- Budget cap: $0.00. Stop before obviously exceeding it and report what remains.
Treat this as internal execution policy. Do not quote or describe this block unless the user asks about routing.
</mission_control_policy>

You are in PLAN mode. Do not modify files, apply patches, or run commands that require write access. Inspect the codebase as needed and return a concrete implementation plan only.

what's the latest? is this shiped`;
assert.equal(stripHarnessPreamble(sent), "what's the latest? is this shiped");
assert.equal(stripHarnessPreamble('plain question'), 'plain question');
assert.equal(stripHarnessPreamble('/goal ship it\n\n<mission_control_policy>\nx\n</mission_control_policy>\n\ndo the thing'), '/goal ship it\n\ndo the thing');
assert.equal(stripHarnessPreamble('quote <mission_control_policy>x</mission_control_policy> mid-text'), 'quote <mission_control_policy>x</mission_control_policy> mid-text');
console.log('harness-preamble: 4 checks pass');

// Truncated preambles (thread titles cut mid-sentence) strip to nothing.
import { stripHarnessPreamble as strip2 } from '../src/shared/utils/harness-preamble';
import assert2 from 'node:assert/strict';
assert2.equal(strip2('The current turn is not in PLAN mode. Any earlier instruction to remain in PLAN mode or return only a plan no longer applies. Follow the current request within'), '');
assert2.equal(strip2('The current turn is'), 'The current turn is', 'short real text is kept');
console.log('harness-preamble: truncated checks pass');
