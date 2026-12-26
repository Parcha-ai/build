export interface CaptainLeaseRecord {
  pid: number;
  packaged: boolean;
  at: number;
}

/**
 * Whether this process should hold the Captain lease, given the live holder
 * (another process still running), if any. The installed app always wins;
 * among equals the live holder keeps it.
 */
export function decideCaptainLease(input: { packaged: boolean; holder: CaptainLeaseRecord | null }): boolean {
  const { packaged, holder } = input;
  if (!holder) return true;
  if (packaged && !holder.packaged) return true;
  return false;
}

/**
 * True when the lease's pid now belongs to another program. A real holder
 * started before it wrote the lease; after a reboot macOS can hand the same
 * pid to anything, and that process started later. `startedAt` has whole seconds.
 */
export function leasePidWasReused(lease: CaptainLeaseRecord, startedAt: number | null): boolean {
  return startedAt !== null && Number.isFinite(startedAt) && startedAt > lease.at + 1000;
}
