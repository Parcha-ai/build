import type { Session } from '../../shared/types';

const BAD_SESSION_NAMES = new Set([
  'chat', 'continue', 'fix', 'help', 'latest', 'new task', 'session', 'stuff',
  'task', 'that', 'the task', 'thing', 'this', 'this task', 'update', 'work',
]);

function isBadSessionName(value: string | undefined): boolean {
  const normalized = (value || '').toLowerCase().replace(/\s+/g, ' ').trim();
  return !normalized || BAD_SESSION_NAMES.has(normalized);
}

function manualSessionName(session: Session): string | null {
  const cleaned = session.manualName?.replace(/\s+/g, ' ').trim();
  return cleaned || null;
}

function titleCaseBranchPart(part: string): string {
  const upper = part.toUpperCase();
  if (part.length <= 3 || ['ui', 'api', 'url', 'ssh', 'mcp', 'pdf'].includes(part.toLowerCase())) return upper;
  return part.charAt(0).toUpperCase() + part.slice(1);
}

function fallbackNameFromBranch(session: Session): string | null {
  const branch = session.branch?.split('/').pop();
  if (!branch) return null;
  const words = branch
    .replace(/[_-]+/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 5)
    .map(titleCaseBranchPart);
  const title = words.join(' ').trim();
  return title && !isBadSessionName(title) ? title : null;
}

function fallbackNameFromPath(session: Session): string | null {
  const rawPath = session.worktreePath || session.repoPath || '';
  const leaf = rawPath.split('/').filter(Boolean).pop();
  if (!leaf) return null;
  const title = leaf
    .replace(/[_-]+/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 5)
    .map(titleCaseBranchPart)
    .join(' ')
    .trim();
  return title && !isBadSessionName(title) ? title : null;
}

export function getSessionDisplayName(session: Session): string {
  const manualName = manualSessionName(session);
  if (manualName) return manualName;

  const candidates = [
    session.aiGeneratedName,
    session.forkName,
    session.name,
    fallbackNameFromBranch(session),
    fallbackNameFromPath(session),
  ];
  return candidates.find((candidate) => candidate && !isBadSessionName(candidate))
    || session.id.slice(0, 8);
}

function asTime(value: Date | string | undefined): number {
  if (!value) return 0;
  const time = typeof value === 'string' ? new Date(value).getTime() : value.getTime();
  return Number.isFinite(time) ? time : 0;
}

function readJsonArray(key: string): string[] {
  if (typeof window === 'undefined') return [];
  try {
    const parsed = JSON.parse(window.localStorage.getItem(key) || '[]');
    return Array.isArray(parsed) ? parsed.filter((value): value is string => typeof value === 'string') : [];
  } catch {
    return [];
  }
}

function getRootSession(session: Session, sessions: Session[]): Session {
  let root = session;
  const seen = new Set<string>([session.id]);
  while (root.parentSessionId && !seen.has(root.parentSessionId)) {
    const parent = sessions.find((candidate) => candidate.id === root.parentSessionId);
    if (!parent) break;
    root = parent;
    seen.add(root.id);
  }
  return root;
}

/** Exact remote endpoint and native project root (or canonical cwd); local paths never share this key. */
export function getRemoteSessionProjectKey(session: Session): string | null {
  const ssh = session.sshConfig;
  const cwd = session.nativeProjectPath?.trim() || ssh?.remoteWorkdir || session.worktreePath || session.repoPath;
  if (!ssh || !cwd) return null;
  const path = cwd.replace(/\/+/g, '/').replace(/\/$/, '') || '/';
  return JSON.stringify([ssh.host.trim().toLowerCase(), ssh.username.trim(), ssh.port || 22, path]);
}

function getNativeSidebarProjectKey(session: Session): string | null {
  const remote = getRemoteSessionProjectKey(session);
  if (remote) return `remote:${remote}`;
  const path = session.nativeProjectPath?.trim().replace(/\/+/g, '/').replace(/\/$/, '') || (session.nativeProjectPath === '/' ? '/' : '');
  return path ? `local:${path}` : null;
}

function hasExplicitProjectName(session: Session): boolean {
  return !!session.projectName?.trim() && (session.projectNameManuallySet === true
    || !!session.remoteImportedProjectName && session.projectName !== session.remoteImportedProjectName);
}

export interface SidebarSessionGroup {
  root: Session;
  tabs: Session[];
  isStarred: boolean;
  projectStarSessionId: string;
}

export function compareSidebarSessionGroups(a: SidebarSessionGroup, b: SidebarSessionGroup): number {
  const starred = Number(b.isStarred) - Number(a.isStarred);
  if (starred) return starred;
  if (a.isStarred && b.isStarred) {
    const order = asTime(a.root.starredAt) - asTime(b.root.starredAt);
    if (order) return order;
  }
  const latest = (group: SidebarSessionGroup) => Math.max(...[group.root, ...group.tabs].map(s => asTime(s.updatedAt)));
  return latest(b) - latest(a);
}

/** Saved native projects aggregate by identity; local sessions without metadata retain their families. */
export function getSidebarSessionGroups(sessions: Session[]): SidebarSessionGroup[] {
  const byId = new Map(sessions.map(session => [session.id, session]));
  const families = new Map<string, { root: Session; tabs: Session[]; preferenceRoots: Set<string> }>();
  const rank = (session: Session) => {
    if (hasExplicitProjectName(session)) return 0;
    if (session.nativeProjectName?.trim()) return 1;
    if (!session.remoteNativeSessionId && !session.parentSessionId) return 2;
    if (session.projectName?.trim()) return 3;
    return 4;
  };
  const preferredRoot = (a: Session, b: Session) => rank(a) - rank(b)
    || asTime(a.createdAt) - asTime(b.createdAt) || a.id.localeCompare(b.id);
  for (const session of sessions) {
    let root = session;
    const chain: Session[] = [];
    const seen = new Map<string, number>();
    const projectKey = getNativeSidebarProjectKey(session);
    for (;;) {
      const cycleIndex = seen.get(root.id);
      if (cycleIndex !== undefined) {
        root = chain.slice(cycleIndex).sort((a, b) => a.id.localeCompare(b.id))[0];
        break;
      }
      seen.set(root.id, chain.length);
      chain.push(root);
      const parent = root.parentSessionId ? byId.get(root.parentSessionId) : undefined;
      if (!parent || getNativeSidebarProjectKey(parent) !== projectKey) break;
      root = parent;
    }
    const key = projectKey || `family:${root.id}`;
    const family = families.get(key) || { root, tabs: [], preferenceRoots: new Set<string>() };
    if (projectKey && preferredRoot(root, family.root) < 0) family.root = root;
    family.preferenceRoots.add(root.id);
    family.tabs.push(session);
    families.set(key, family);
  }
  return [...families.values()].map(({ root, tabs, preferenceRoots }) => {
    const hidden = new Set<string>();
    const orderIds: string[] = [];
    for (const id of [root.id, ...[...preferenceRoots].filter(id => id !== root.id).sort()]) {
      for (const hiddenId of readJsonArray(`grep-overflow-forks-${id}`)) hidden.add(hiddenId);
      orderIds.push(...readJsonArray(`grep-tab-order-${id}`));
    }
    const order = new Map([...new Set(orderIds)].map((id, index) => [id, index]));
    // An override belongs to this project, even if native metadata later changes its representative.
    const override = tabs.filter(tab => typeof tab.projectStarredOverride === 'boolean')
      .sort((a, b) => asTime(b.updatedAt) - asTime(a.updatedAt) || a.id.localeCompare(b.id))[0];
    return {
      root,
      isStarred: override?.projectStarredOverride ?? (tabs.some(tab => tab.nativeProjectPinned === true)
        || [...preferenceRoots].some(id => byId.get(id)?.isStarred === true)),
      projectStarSessionId: override?.id || root.id,
      tabs: tabs.filter(tab => !tab.tabHidden && !hidden.has(tab.id)).sort((a, b) => {
        const managerOrder = Number(b.managedAgentRole === 'manager') - Number(a.managedAgentRole === 'manager');
        if (managerOrder) return managerOrder;
        const aOrder = order.get(a.id) ?? Infinity;
        const bOrder = order.get(b.id) ?? Infinity;
        if (aOrder !== bOrder) return aOrder - bOrder;
        if (getNativeSidebarProjectKey(root)) return asTime(b.updatedAt || b.createdAt) - asTime(a.updatedAt || a.createdAt);
        return asTime(a.forkCreatedAt || a.createdAt) - asTime(b.forkCreatedAt || b.createdAt);
      }),
    };
  });
}

export function getFirstVisibleTabSession(session: Session, sessions: Session[]): Session {
  const root = getRootSession(session, sessions);
  const siblings = [root, ...sessions.filter((candidate) => candidate.parentSessionId === root.id)]
    .sort((a, b) => asTime(a.forkCreatedAt || a.createdAt) - asTime(b.forkCreatedAt || b.createdAt));

  const hiddenIds = new Set(readJsonArray(`grep-overflow-forks-${root.id}`));
  const visible = siblings.filter((candidate) => !candidate.tabHidden && !hiddenIds.has(candidate.id));
  if (visible.length === 0) return root;

  const tabOrder = readJsonArray(`grep-tab-order-${root.id}`);
  if (tabOrder.length === 0) return visible[0];

  const originalIndex = new Map(visible.map((candidate, index) => [candidate.id, index]));
  const orderIndex = new Map(tabOrder.map((id, index) => [id, index]));
  return [...visible].sort((a, b) => {
    const aOrder = orderIndex.get(a.id) ?? Number.POSITIVE_INFINITY;
    const bOrder = orderIndex.get(b.id) ?? Number.POSITIVE_INFINITY;
    if (aOrder !== bOrder) return aOrder - bOrder;
    return (originalIndex.get(a.id) ?? 0) - (originalIndex.get(b.id) ?? 0);
  })[0] || root;
}

/** A chat row's title in the workspace sidebar: manual name, else the first visible tab's title. */
export function getSidebarChatDisplayName(session: Session, sessions: Session[]): string {
  const manualName = manualSessionName(session) || manualSessionName(getRootSession(session, sessions));
  if (manualName) return manualName;
  return getSessionDisplayName(getFirstVisibleTabSession(session, sessions));
}

/** Project labels are stable workspace names; tab ordering and titles cannot rename them. */
export function getProjectDisplayName(session: Session): string {
  return (hasExplicitProjectName(session) ? session.projectName?.trim() : session.nativeProjectName?.trim())
    || session.projectName?.trim() || manualSessionName(session) || session.name?.trim()
    || fallbackNameFromPath(session) || 'Untitled project';
}

export function getSidebarSessionDisplayName(session: Session, sessions: Session[]): string {
  return getProjectDisplayName(getRootSession(session, sessions));
}
