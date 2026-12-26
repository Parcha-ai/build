import { decideCaptainLease, leasePidWasReused } from '../src/shared/utils/captain-lease';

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
const lease = { pid: 677, packaged: true, at: 1_797_054_895_691 };
check('pid handed to a program started after the lease', leasePidWasReused(lease, lease.at + 19 * 60_000), true);
check('real holder started before its lease', leasePidWasReused(lease, lease.at - 5000), false);
check('unknown start time keeps the holder', leasePidWasReused(lease, null), false);
if (failed) process.exit(1);
