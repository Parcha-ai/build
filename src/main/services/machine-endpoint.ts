import type { SSHConfig } from '../../shared/types';
import type { Machine, MachineDraft } from '../../shared/types/workspace';
import { expandTilde, resolveAlias, unsupportedProxyReason, type ResolvedSshAlias } from './ssh-config.service';

export function assertSshMachine(machine: Machine | MachineDraft & { id?: string }): void {
  if (machine.kind === 'agentrun' || machine.id?.startsWith('agentrun:')) {
    throw new Error('This operation requires SSH. AgentRun machines do not support SSH.');
  }
  if (machine.kind === 'local') throw new Error('This operation requires an SSH machine.');
}

export async function resolveMachineEndpoint(machine: Machine | MachineDraft & { id?: string }): Promise<SSHConfig> {
  assertSshMachine(machine);
  let resolved: ResolvedSshAlias | undefined;
  if (machine.alias) {
    resolved = await resolveAlias(machine.alias);
    const reason = unsupportedProxyReason(resolved);
    if (reason) throw new Error(reason);
  }
  const host = resolved?.hostname || machine.hostname || machine.alias;
  const username = machine.username || resolved?.username;
  if (!host) throw new Error(`${machine.displayName}: no hostname configured`);
  if (!username) throw new Error(`${machine.displayName}: no SSH user configured`);
  const identityFile = machine.identityFile || resolved?.identityFile;
  const identityAgent = ('identityAgent' in machine ? machine.identityAgent : undefined) || resolved?.identityAgent;
  return {
    host,
    port: machine.port || resolved?.port || 22,
    username,
    remoteWorkdir: '~',
    ...(identityFile
      ? { privateKeyPath: expandTilde(identityFile), authMethod: 'key' as const }
      : { authMethod: 'agent' as const }),
    ...(identityAgent ? { agentSocket: identityAgent } : {}),
    ...('id' in machine && machine.id ? { machineId: machine.id } : {}),
    forwardGitHubCredentials: machine.forwardGitHubCredentials,
  };
}
