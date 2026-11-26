import { decideCaptainLease } from '../src/shared/utils/captain-lease';

let failed = 0;
function check(name: string, actual: boolean, expected: boolean) {
  if (actual !== expected) { failed++; console.error(`FAIL ${name}: got ${actual}`); } else console.log(`ok ${name}`);
}
const app = { pid: 1, packaged: true, at: 0 };
const dev = { pid: 2, packaged: false, at: 0 };
check('no live holder: take it (app)', decideCaptainLease({ packaged: true, holder: null }), true);
check('no live holder: take it (dev)', decideCaptainLease({ packaged: false, holder: null }), true);
check('dev yields to live installed app', decideCaptainLease({ packaged: false, holder: app }), false);
check('installed app takes over from dev', decideCaptainLease({ packaged: true, holder: dev }), true);
check('second dev yields to live dev', decideCaptainLease({ packaged: false, holder: dev }), false);
check('second app yields to live app', decideCaptainLease({ packaged: true, holder: app }), false);
if (failed) process.exit(1);
