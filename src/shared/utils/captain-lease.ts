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
