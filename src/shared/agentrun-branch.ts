// Short branch names supported for AgentRun repository checkouts and sync.
export function isCheckoutBranch(value: unknown): value is string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9._/-]{1,255}$/.test(value)) return false;
  if (value === 'HEAD' || value.startsWith('-') || value.startsWith('refs/') || value.endsWith('.') || value.includes('..')) return false;
  return value.split('/').every(part => part && !part.startsWith('.') && !part.endsWith('.lock'));
}
