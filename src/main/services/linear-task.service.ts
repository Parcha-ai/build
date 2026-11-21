import type { FocusTask } from '../../shared/types';
import { compareLinearFocusTasks, getLinearFocusGroup } from '../../shared/utils/linear-focus';
import { EventEmitter } from 'events';

interface LinearState { id: string; name: string; type: string }
interface LinearIssue {
  id: string;
  identifier: string;
  title: string;
  url: string;
  createdAt: string;
  completedAt?: string | null;
  canceledAt?: string | null;
  dueDate?: string | null;
  priority?: number;
  sortOrder?: number;
  prioritySortOrder?: number;
  parent?: { id: string; identifier: string; title: string; url: string; priority?: number; createdAt?: string; state?: LinearState } | null;
  priorityLabel?: string;
  state: LinearState;
  team: { id: string; key: string; name: string };
  project?: { id: string; name: string } | null;
  labels?: { nodes: Array<{ id: string; name: string; color?: string }> };
  cycle?: { id: string; name?: string | null; number: number; isActive?: boolean; startsAt?: string | null; endsAt?: string | null } | null;
  children?: { nodes: LinearIssue[] };
}

const API_URL = 'https://api.linear.app/graphql';

export class LinearTaskService extends EventEmitter {
  private apiKey = '';
  private teamId = '';
  private teamKey = '';
  private viewerId = '';
  private statesByTeam = new Map<string, LinearState[]>();
  private configurationVersion = 0;
  private configureAttempt = 0;
  private configuredTeamRequest = '';
  private configuredTeamName = '';
  private pendingConfiguration?: { key: string; team: string; promise: Promise<{ teamId: string; teamKey: string; teamName: string }> };

  constructor(private readonly request: typeof fetch = fetch, private readonly timeoutMs = 15_000) { super(); }

  private async query<T>(query: string, variables: Record<string, unknown> = {}, apiKey = this.apiKey, checkVersion = true): Promise<T> {
    if (!apiKey) throw new Error('Linear tasks are not configured');
    const version = this.configurationVersion;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.request(API_URL, {
        method: 'POST',
        signal: controller.signal,
        headers: { Authorization: apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ query, variables }),
      });
      const payload = await response.json() as { data?: T; errors?: Array<{ message: string }> };
      if (!response.ok || payload.errors?.length) {
        throw new Error(payload.errors?.map(error => error.message).join('; ') || `Linear returned HTTP ${response.status}`);
      }
      if (!payload.data) throw new Error('Linear returned no data');
      if (checkVersion && version !== this.configurationVersion) throw new Error('Linear connection changed while the request was running; refresh and retry.');
      return payload.data;
    } catch (error) {
      if (controller.signal.aborted) throw new Error('Linear request timed out. Refresh before retrying a change.');
      throw error;
    } finally { clearTimeout(timer); }
  }

  async configure(apiKey: string, requestedTeam = ''): Promise<{ teamId: string; teamKey: string; teamName: string }> {
    const key = apiKey.trim();
    const team = requestedTeam.trim();
    if (this.pendingConfiguration?.key === key && this.pendingConfiguration.team === team) return this.pendingConfiguration.promise;
    if (this.isConfigured() && this.apiKey === key && this.configuredTeamRequest === team) {
      // Supersede a different in-flight connection without invalidating active reads.
      this.configureAttempt++;
      this.pendingConfiguration = undefined;
      return { teamId: this.teamId, teamKey: this.teamKey, teamName: this.configuredTeamName };
    }
    const promise = this.configureConnection(key, team);
    const pending = { key, team, promise };
    this.pendingConfiguration = pending;
    try { return await promise; }
    finally { if (this.pendingConfiguration === pending) this.pendingConfiguration = undefined; }
  }

  private async configureConnection(apiKey: string, requestedTeam: string): Promise<{ teamId: string; teamKey: string; teamName: string }> {
    if (!apiKey.trim()) throw new Error('Linear personal API key is required');
    const attempt = ++this.configureAttempt;
    const teams: Array<{ id: string; key: string; name: string; states: { nodes: LinearState[] } }> = [];
    let viewerId = '';
    let after: string | null = null;
    const cursors = new Set<string>();
    do {
      const data: { viewer: { id: string }; teams: { nodes: typeof teams; pageInfo: { hasNextPage: boolean; endCursor: string | null } } } = await this.query(`
        query BuildTaskTeams($after: String) { viewer { id } teams(first: 100, after: $after) { nodes { id key name states { nodes { id name type } } } pageInfo { hasNextPage endCursor } } }
      `, { after }, apiKey.trim(), false);
      viewerId = data.viewer.id;
      teams.push(...data.teams.nodes);
      after = this.nextCursor(data.teams.pageInfo, cursors);
    } while (after);
    if (!teams.length) throw new Error('This Linear account has no accessible teams');
    // The selected team scopes My Issues and receives newly created issues.
    // Accept the first team from a legacy comma-separated setting.
    const requestedTeams = requestedTeam.split(',').map(value => value.trim()).filter(Boolean);
    const needle = (requestedTeams[0] || '').toLowerCase();
    const team = needle
      ? teams.find(candidate => candidate.id.toLowerCase() === needle || candidate.key.toLowerCase() === needle || candidate.name.toLowerCase() === needle)
      : teams[0];
    if (!team) throw new Error(`Linear team “${requestedTeam}” was not found. Available: ${teams.map(item => item.key).join(', ')}`);
    if (attempt !== this.configureAttempt) throw new Error('A newer Linear connection request replaced this one.');
    this.apiKey = apiKey.trim();
    this.configurationVersion++;
    this.teamId = team.id;
    this.teamKey = team.key;
    this.configuredTeamRequest = requestedTeam;
    this.configuredTeamName = team.name;
    this.viewerId = viewerId;
    this.statesByTeam = new Map(teams.map(candidate => [candidate.id, candidate.states.nodes]));
    return { teamId: team.id, teamKey: team.key, teamName: team.name };
  }

  isConfigured(): boolean { return !!this.apiKey && !!this.teamId; }

  private stateFor(status: FocusTask['status'], teamId = this.teamId): LinearState {
    const types = status === 'done' ? ['completed'] : status === 'active' ? ['started'] : ['unstarted', 'backlog', 'triage'];
    const states = this.statesByTeam.get(teamId) || [];
    const state = types.map(type => states.find(candidate => candidate.type === type)).find(Boolean);
    if (!state) throw new Error(`The selected Linear team has no workflow state for ${status}`);
    return state;
  }

  private toTask(issue: LinearIssue, order: number): FocusTask {
    const stateType = issue.state?.type;
    return {
      id: issue.id,
      title: issue.title,
      order,
      status: stateType === 'completed' ? 'done' : stateType === 'started' ? 'active' : 'pending',
      createdAt: issue.createdAt,
      completedAt: issue.completedAt || undefined,
      dueAt: issue.dueDate || undefined,
      responsibility: 'mine',
      externalIdentifier: issue.identifier,
      externalUrl: issue.url,
      externalStateType: issue.state?.type,
      externalStateName: issue.state?.name,
      externalTeamId: issue.team?.id,
      externalTeamKey: issue.team?.key,
      externalTeamName: issue.team?.name,
      externalProjectId: issue.project?.id,
      externalProjectName: issue.project?.name,
      externalPriority: issue.priority,
      externalPriorityLabel: issue.priorityLabel,
      externalPrioritySortOrder: issue.prioritySortOrder,
      externalSortOrder: issue.sortOrder,
      externalParent: issue.parent ? {
        id: issue.parent.id, identifier: issue.parent.identifier, title: issue.parent.title, url: issue.parent.url,
        priority: issue.parent.priority, createdAt: issue.parent.createdAt, stateType: issue.parent.state?.type,
      } : undefined,
      externalCycleIsActive: issue.cycle?.isActive,
      externalLabels: issue.labels?.nodes || [],
      externalCycleId: issue.cycle?.id,
      externalCycleName: issue.cycle?.name || (issue.cycle ? `Cycle ${issue.cycle.number}` : undefined),
      externalCycleNumber: issue.cycle?.number,
      externalCycleStartsAt: issue.cycle?.startsAt || undefined,
      externalCycleEndsAt: issue.cycle?.endsAt || undefined,
      subtasks: (issue.children?.nodes || []).map(child => ({
        id: child.id,
        title: child.title,
        done: child.state?.type === 'completed',
      })),
    };
  }

  private nextCursor(page: { hasNextPage: boolean; endCursor: string | null }, seen: Set<string>): string | null {
    if (!page.hasNextPage) return null;
    if (!page.endCursor || seen.has(page.endCursor)) throw new Error('Linear returned an invalid pagination cursor');
    seen.add(page.endCursor);
    return page.endCursor;
  }

  async listTasks(): Promise<FocusTask[]> {
    const version = this.configurationVersion;
    const issues = new Map<string, LinearIssue>();
    const cursors = new Set<string>();
    let after: string | null = null;
    do {
      const data: { viewer: { assignedIssues: { nodes: LinearIssue[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } } } } = await this.query(`
        query BuildAssignedTasks($after: String, $teamId: ID!) {
          viewer { assignedIssues(first: 100, after: $after, filter: { team: { id: { eq: $teamId } }, state: { type: { nin: ["canceled", "duplicate"] } } }) {
            nodes {
              id identifier title url createdAt completedAt canceledAt dueDate priority priorityLabel sortOrder prioritySortOrder parent { id identifier title url priority createdAt state { id name type } }
              state { id name type } team { id key name } project { id name }
              labels(first: 50) { nodes { id name color } }
              cycle { id name number startsAt endsAt isActive }
              children(first: 100) { nodes { id title state { id name type } } }
            }
            pageInfo { hasNextPage endCursor }
          } }
        }
      `, { after, teamId: this.teamId });
      if (version !== this.configurationVersion) throw new Error('Linear connection changed; refresh the task list.');
      for (const issue of data.viewer.assignedIssues.nodes) issues.set(issue.id, issue);
      after = this.nextCursor(data.viewer.assignedIssues.pageInfo, cursors);
    } while (after);
    return [...issues.values()]
      .filter(issue => issue.team.id === this.teamId && !issue.canceledAt && !['canceled', 'duplicate'].includes(issue.state?.type)
        && (issue.state?.type !== 'completed' || Boolean(issue.completedAt && Date.parse(issue.completedAt) >= Date.now() - 86_400_000)))
      .map((issue, index) => this.toTask(issue, index))
      .sort(compareLinearFocusTasks)
      .map((task, order) => ({ ...task, order, externalFocusGroup: getLinearFocusGroup(task) }));
  }

  private async getIssue(id: string): Promise<LinearIssue & { parent?: { id: string } | null }> {
    const data = await this.query<{ issue: LinearIssue & { parent?: { id: string } | null } }>(`
      query BuildTaskIssue($id: String!) { issue(id: $id) { id title state { id name type } team { id key name } parent { id } } }
    `, { id });
    if (!data.issue) throw new Error('Linear issue was not found');
    return data.issue;
  }

  async createTask(title: string, _reason = 'Created in Build'): Promise<FocusTask> {
    if (!title.trim()) throw new Error('Task title is required');
    const data = await this.query<{ issueCreate: { success: boolean; issue: LinearIssue } }>(`
      mutation BuildCreateTask($input: IssueCreateInput!) {
        issueCreate(input: $input) { success issue { id identifier title url createdAt completedAt dueDate priority priorityLabel sortOrder prioritySortOrder parent { id identifier title url priority createdAt state { id name type } } state { id name type } team { id key name } project { id name } labels(first: 50) { nodes { id name color } } cycle { id name number startsAt endsAt isActive } } }
      }
    `, { input: { teamId: this.teamId, assigneeId: this.viewerId, title: title.trim(), stateId: this.stateFor('pending').id } });
    if (!data.issueCreate.success) throw new Error('Linear did not create the task');
    this.emit('changed');
    return this.toTask(data.issueCreate.issue, 0);
  }

  async updateTask(task: FocusTask, updates: Partial<FocusTask>, _reason = 'Updated in Build'): Promise<FocusTask> {
    const input: Record<string, unknown> = {};
    if (updates.title !== undefined) {
      if (!updates.title.trim()) throw new Error('Task title is required');
      input.title = updates.title.trim();
    }
    if (updates.status !== undefined) input.stateId = this.stateFor(updates.status, task.externalTeamId).id;
    if (updates.externalPriority !== undefined) input.priority = updates.externalPriority;
    if ('dueAt' in updates) input.dueDate = updates.dueAt ? updates.dueAt.slice(0, 10) : null;
    if (!Object.keys(input).length) return { ...task, ...updates };
    const data = await this.query<{ issueUpdate: { success: boolean; issue: LinearIssue } }>(`
      mutation BuildUpdateTask($id: String!, $input: IssueUpdateInput!) {
        issueUpdate(id: $id, input: $input) { success issue { id identifier title url createdAt completedAt dueDate priority priorityLabel sortOrder prioritySortOrder parent { id identifier title url priority createdAt state { id name type } } state { id name type } team { id key name } project { id name } labels(first: 50) { nodes { id name color } } cycle { id name number startsAt endsAt isActive } children(first: 100) { nodes { id title createdAt state { id name type } } } } }
      }
    `, { id: task.id, input });
    if (!data.issueUpdate.success) throw new Error('Linear did not update the task');
    this.emit('changed');
    return { ...this.toTask(data.issueUpdate.issue, task.order), sessionId: updates.sessionId ?? task.sessionId };
  }

  async updateTaskById(taskId: string, updates: Partial<FocusTask>, reason: string): Promise<FocusTask> {
    const task = (await this.listTasks()).find(candidate => candidate.id === taskId || candidate.externalIdentifier === taskId);
    if (!task) throw new Error(`Linear task ${taskId} was not found`);
    return this.updateTask(task, updates, reason);
  }

  async reorderTasks(_tasks: FocusTask[]): Promise<void> {
    // View indexes are not Linear's global manual/priority ordering values.
    throw new Error('My Issues follows Linear focus and priority order. Change an issue priority or reorder it in Linear.');
  }

  async archiveTask(task: FocusTask, _reason = 'Archived in Build'): Promise<void> {
    const data = await this.query<{ issueArchive: { success: boolean } }>(`
      mutation BuildArchiveTask($id: String!) { issueArchive(id: $id) { success } }
    `, { id: task.id });
    if (!data.issueArchive.success) throw new Error('Linear did not archive the task');
    this.emit('changed');
  }

  async archiveTaskById(taskId: string, reason: string): Promise<void> {
    const task = (await this.listTasks()).find(candidate => candidate.id === taskId || candidate.externalIdentifier === taskId);
    if (!task) throw new Error(`Linear task ${taskId} was not found`);
    await this.archiveTask(task, reason);
  }

  async createStep(taskId: string, title: string): Promise<void> {
    if (!title.trim()) throw new Error('Sub-issue title is required');
    const parent = await this.getIssue(taskId);
    const data = await this.query<{ issueCreate: { success: boolean } }>(`mutation BuildCreateStep($input: IssueCreateInput!) { issueCreate(input: $input) { success } }`, {
      input: { teamId: parent.team.id, assigneeId: this.viewerId, parentId: taskId, title: title.trim(), stateId: this.stateFor('pending', parent.team.id).id },
    });
    if (!data.issueCreate.success) throw new Error('Linear did not create the sub-issue');
    this.emit('changed');
  }

  async toggleStep(taskId: string, stepId: string): Promise<void> {
    const step = await this.getIssue(stepId);
    if (step.parent?.id !== taskId) throw new Error('Linear sub-issue does not belong to this task');
    const data = await this.query<{ issueUpdate: { success: boolean } }>(`mutation BuildToggleStep($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success } }`, {
      id: stepId, input: { stateId: this.stateFor(step.state.type === 'completed' ? 'pending' : 'done', step.team.id).id },
    });
    if (!data.issueUpdate.success) throw new Error('Linear did not update the sub-issue');
    this.emit('changed');
  }

  async deleteStep(taskId: string, stepId: string): Promise<void> {
    const step = await this.getIssue(stepId);
    if (step.parent?.id !== taskId) throw new Error('Linear sub-issue does not belong to this task');
    const data = await this.query<{ issueArchive: { success: boolean } }>(`mutation BuildArchiveStep($id: String!) { issueArchive(id: $id) { success } }`, { id: stepId });
    if (!data.issueArchive.success) throw new Error('Linear did not archive the sub-issue');
    this.emit('changed');
  }

  disconnect(): void {
    this.configureAttempt++;
    this.configurationVersion++;
    this.pendingConfiguration = undefined;
    this.configuredTeamRequest = ''; this.configuredTeamName = '';
    this.apiKey = ''; this.teamId = ''; this.teamKey = ''; this.viewerId = ''; this.statesByTeam.clear();
  }
}

export const linearTaskService = new LinearTaskService();
