/** GitHub coordinates are case insensitive. Never accept a path or a URL here. */
export function normalizeGitHubRepo(value: string): string | undefined {
  if (typeof value !== 'string') return undefined;
  const repo = value.trim().toLowerCase();
  const match = /^([a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?)\/([a-z0-9._-]{1,100})$/.exec(repo);
  if (!match || match[1].includes('--') || match[2] === '.' || match[2] === '..') return undefined;
  return repo;
}

export const agentRunMachineId = (serverId: string): string => `agentrun:${serverId}`;
