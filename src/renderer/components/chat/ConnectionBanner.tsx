import React, { useEffect, useMemo, useState } from 'react';
import { Loader2, WifiOff } from 'lucide-react';
import { useSessionStore } from '../../stores/session.store';
import { useWorkspaceStore, machineForSession, machineState, isRemoteMachine, projectForSession } from '../../stores/workspace.store';

/**
 * Slim banner above the composer when the chat's remote machine isn't
 * connected: "Connecting to {name}…" / "Couldn't reach {name}" [Reconnect].
 * Renders nothing for local chats or connected / unknown machines.
 */
export default function ConnectionBanner({ sessionId }: { sessionId: string | null | undefined }) {
  const session = useSessionStore((s) => (sessionId ? s.sessions.find((x) => x.id === sessionId) : undefined));
  const parent = useSessionStore((s) => (session?.parentSessionId ? s.sessions.find((x) => x.id === session.parentSessionId) : undefined));
  const snapshot = useWorkspaceStore((s) => s.snapshot);
  const connectMachine = useWorkspaceStore((s) => s.connectMachine);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => { useWorkspaceStore.getState().init(); }, []);

  const machine = useMemo(() => {
    if (!session || !snapshot) return undefined;
    // Prefer the registry project's machine (chats created in a project carry projectId).
    const project = projectForSession(session, snapshot);
    if (project) return snapshot.machines.find((m) => m.id === project.machineId);
    const target = session.agentrunConfig || session.sshConfig ? session : parent?.agentrunConfig || parent?.sshConfig ? parent : undefined;
    return target ? machineForSession(target, snapshot.machines) : undefined;
  }, [session, parent, snapshot]);

  if (!machine || !isRemoteMachine(machine)) return null;
  const state = machineState(snapshot, machine.id);
  if (state === 'connected' || state === 'unknown') return null;
  const needsAuth = state === 'signed-out' || state === 'refused';

  const statusError = snapshot?.statuses?.[machine.id]?.error || machine.lastError;
  const connecting = state === 'connecting';
  const text = connecting
    ? `Connecting to ${machine.displayName}…`
    : state === 'signed-out' ? `Signed out of ${machine.displayName}`
    : state === 'refused' ? `${machine.displayName} refused access (403)`
    : state === 'error' || state === 'unreachable'
      ? `Couldn't reach ${machine.displayName}`
      : `Disconnected from ${machine.displayName}`;

  return (
    <div
      role="status"
      className={`mb-2 h-8 px-3 flex items-center gap-2 rounded-lg text-[12.5px] ${
        connecting
          ? 'bg-ink-1 text-fg-3 shadow-[inset_0_0_0_1px_rgba(255,255,255,0.08)]'
          : 'bg-[rgba(240,180,41,0.08)] text-fg-2 shadow-[inset_0_0_0_1px_rgba(240,180,41,0.35)]'
      }`}
      title={error || statusError || undefined}
    >
      {connecting
        ? <Loader2 size={13} className="flex-shrink-0 animate-spin text-fg-4" />
        : <WifiOff size={13} className="flex-shrink-0 text-amber" />}
      <span className="flex-shrink-0">{text}</span>
      {!connecting && (error || statusError) && (
        <span className="min-w-0 truncate font-mono text-[11px] text-fg-5">{error || statusError}</span>
      )}
      <span className="flex-1" />
      {!connecting && (
        <button
          onClick={() => {
            setError(null);
            if (needsAuth) { useWorkspaceStore.getState().editConnection(null); return; }
            connectMachine(machine.id).catch((e) => setError(e instanceof Error ? e.message : String(e)));
          }}
          className="h-6 px-2.5 rounded-md text-[12px] text-fg shadow-[inset_0_0_0_1px_rgba(255,255,255,0.14)] hover:bg-claude-surface-hover"
        >
          {needsAuth ? 'Open Connections' : 'Reconnect'}
        </button>
      )}
    </div>
  );
}
