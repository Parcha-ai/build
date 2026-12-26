/**
 * Only one Build process may drive the Captains.
 *
 * Dev and the installed app share ~/.build/transcripts, and dev's workspace is a
 * copy of the real one, so both see the same projects and Captain sessions. With
 * both watching, every crew event woke the same Captain twice (two crew updates
 * 2s apart, two near-identical nudges to the same chat), and each process kept
 * its own bus log, so the repeat-nudge guard could not see the other's sends.
 *
 * The lease lives in ~/.build/captain-lease.json as { pid, packaged, at }. The
 * installed app always wins; a dev build only holds it while no installed app is
 * alive (by lease, or any running /Applications/Build.app, AgentRun Desktop.app or AgentRun Build.app). Dev can still drive throwaway projects listed in
 * BUILD_DEV_CAPTAIN_PROJECTS (comma-separated project ids).
 */
import { app } from 'electron';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { decideCaptainLease, leasePidWasReused, type CaptainLeaseRecord } from '../../shared/utils/captain-lease';

const LEASE_FILE = path.join(os.homedir(), '.build', 'captain-lease.json');

function isAlive(pid: number): boolean {
  if (!pid || pid === process.pid) return pid === process.pid;
  try { process.kill(pid, 0); return true; } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function processStartedAt(pid: number): number | null {
  try {
    const out = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', timeout: 3000, env: { ...process.env, LC_ALL: 'C' } });
    return Date.parse(out.trim()) || null;
  } catch { return null; }
}

function readLease(): CaptainLeaseRecord | null {
  try { return JSON.parse(fs.readFileSync(LEASE_FILE, 'utf8')) as CaptainLeaseRecord; } catch { return null; }
}

/**
 * An installed Build that predates the lease never writes the file, so a dev
 * build also yields to any running /Applications/Build.app, AgentRun Desktop.app or AgentRun Build.app process.
 */
let installedCheck = { at: 0, pid: 0 };
function runningInstalledAppPid(): number {
  if (Date.now() - installedCheck.at < 60_000) return installedCheck.pid;
  let pid = 0;
  try {
    const out = execFileSync('pgrep', ['-f', '/Applications/(Build|AgentRun Desktop|AgentRun Build)\\.app/Contents/MacOS/'], { encoding: 'utf8', timeout: 3000 });
    pid = Number(out.split('\n').map((line) => line.trim()).find(Boolean)) || 0;
  } catch { /* none running */ }
  installedCheck = { at: Date.now(), pid };
  return pid;
}

let lastLogged: boolean | null = null;

/** True when this process may wake Captains. Claims or refreshes the lease as a side effect. */
export function holdsCaptainLease(): boolean {
  const packaged = app.isPackaged;
  const current = readLease();
  let holder = current && current.pid !== process.pid && isAlive(current.pid)
    && !leasePidWasReused(current, processStartedAt(current.pid)) ? current : null;
  if (!packaged && !holder) {
    const pid = runningInstalledAppPid();
    if (pid) holder = { pid, packaged: true, at: Date.now() };
  }
  const mine = decideCaptainLease({ packaged, holder });
  if (mine) {
    try {
      fs.mkdirSync(path.dirname(LEASE_FILE), { recursive: true });
      fs.writeFileSync(LEASE_FILE, JSON.stringify({ pid: process.pid, packaged, at: Date.now() }));
    } catch (error) {
      console.warn('[CaptainLease] could not write lease:', error instanceof Error ? error.message : error);
    }
  }
  if (mine !== lastLogged) {
    lastLogged = mine;
    console.log(mine
      ? `[CaptainLease] This ${packaged ? 'app' : 'dev build'} drives the Captains (pid ${process.pid})`
      : `[CaptainLease] Captains are driven by pid ${holder?.pid} (${holder?.packaged ? 'installed app' : 'another dev build'}); not waking them here`);
  }
  return mine;
}

/** Dev-only allowlist of throwaway projects dev may drive even without the lease. */
export function devCaptainProjectAllowed(projectId: string): boolean {
  if (app.isPackaged) return false;
  return (process.env.BUILD_DEV_CAPTAIN_PROJECTS || '').split(',').map((s) => s.trim()).filter(Boolean).includes(projectId);
}

export function mayDriveCaptain(projectId: string): boolean {
  return holdsCaptainLease() || devCaptainProjectAllowed(projectId);
}
