// node -r ts-node/register/transpile-only test/realtime-tts.test.ts
import assert from 'node:assert/strict';
import { pcmToWav, splitForSpeech } from '../src/main/services/realtime-tts';

assert.deepEqual(splitForSpeech('  Short one.  '), ['Short one.']);
assert.deepEqual(splitForSpeech('   '), []);
const long = Array.from({ length: 300 }, (_, i) => `Sentence number ${i} ends here.${i % 7 === 6 ? '\n\n' : ' '}`).join('');
const parts = splitForSpeech(long);
assert.ok(parts.length > 1 && parts.every((p) => p.length <= 1200));
assert.equal(parts.join(' ').replace(/\s+/g, ' '), long.trim().replace(/\s+/g, ' '), 'no text is lost between parts');
assert.ok(parts.every((p) => p.endsWith('.')), 'splits land on sentence ends');
assert.equal(splitForSpeech('x'.repeat(3000)).join('').length, 3000, 'unbroken text still splits');
const wav = pcmToWav(Buffer.alloc(48_000));
assert.equal(wav.length, 48_044);
assert.equal(wav.toString('latin1', 0, 4) + wav.toString('latin1', 8, 12), 'RIFFWAVE');
assert.equal(wav.readUInt32LE(40), 48_000);
console.log('realtime-tts: 9 checks passed');
