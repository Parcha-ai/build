/** The bits of ChildProcess / SSH SpawnedProcess this needs. */
export interface ExitingProcess {
  once(event: 'exit', listener: (code: number | null) => void): unknown;
  once(event: 'error', listener: (error: Error) => void): unknown;
  exitCode?: number | null;
}

/**
 * Resolves with the exit code once a child process is finished, or null when
 * it never started. A spawn or SSH start failure emits only 'error', never
 * 'exit'; waiting on 'exit' alone hangs the turn forever (seen as
 * "reply was never sent" and a chat stuck streaming with its queue held).
 */
export function waitForProcessEnd(child: ExitingProcess): Promise<number | null> {
  return new Promise((resolve) => {
    let settled = false;
    const settle = (code: number | null) => {
      if (settled) return;
      settled = true;
      resolve(code);
    };
    child.once('exit', (code: number | null) => settle(code));
    child.once('error', () => settle(null));
    if (child.exitCode !== null && child.exitCode !== undefined) settle(child.exitCode);
  });
}
