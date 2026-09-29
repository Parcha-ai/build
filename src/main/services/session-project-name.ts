import type { Session } from '../../shared/types';

/** Project labels survive conversation title changes; imported titles are not labels. */
export function preservedProjectName(session: Session, discovered = false): string | undefined {
  const explicit = session.projectName?.trim();
  if (explicit) return explicit;
  if (!session.parentSessionId && session.manualName?.trim()) return session.manualName.trim();
  // Orphaned child records can become sidebar roots: never use their chat title.
  if (!discovered && !session.parentSessionId) {
    const savedName = session.name?.trim();
    const isGeneratedTitle = Boolean(session.autoTitleGeneratedAt || (session.aiGeneratedName && session.aiGeneratedName === savedName));
    if (savedName && !isGeneratedTitle) return savedName;
  }
  const directory = session.sshConfig?.remoteWorkdir || session.worktreePath || session.repoPath || '';
  return directory.replace(/\/+$/, '').split('/').filter(Boolean).pop() || undefined;
}
