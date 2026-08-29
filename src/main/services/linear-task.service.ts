import type { FocusTask } from '../../shared/types';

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
  priorityLabel?: string;
  state: LinearState;
  team: { id: string; key: string; name: string };
  project?: { id: string; name: string } | null;
  labels?: { nodes: Array<{ id: string; name: string; color?: string }> };
  cycle?: { id: string; name?: string | null; number: number; startsAt?: string | null; endsAt?: string | null } | null;
  children?: { nodes: LinearIssue[] };
}

const API_URL = 'https://api.linear.app/graphql';

class LinearTaskService {
  private apiKey = '';
  private teamId = '';
  private teamKey = '';
  private viewerId = '';
  private statesByTeam = new Map<string, LinearState[]>();

  private async query<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    if (!this.apiKey) throw new Error('Linear tasks are not configured');
    const response = await fetch(API_URL, {
      method: 'POST',
      headers: { Authorization: this.apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, variables }),
    });
    const payload = await response.json() as { data?: T; errors?: Array<{ message: string }> };
    if (!response.ok || payload.errors?.length) {
      throw new Error(payload.errors?.map(error => error.message).join('; ') || `Linear returned HTTP ${response.status}`);
    }
    if (!payload.data) throw new Error('Linear returned no data');
    return payload.data;
  }

  async configure(apiKey: string, requestedTeam = ''): Promise<{ teamId: string; teamKey: string; teamName: string }> {
    if (!apiKey.trim()) throw new Error('Linear personal API key is required');
    this.apiKey = apiKey.trim();
    const data = await this.query<{ viewer: { id: string }; teams: { nodes: Array<{ id: string; key: string; name: string; states: { nodes: LinearState[] } }> } }>(`
      query BuildTaskTeams { viewer { id } teams(first: 100) { nodes { id key name states { nodes { id name type } } } } }
    `);
    const teams = data.teams.nodes;
    if (!teams.length) throw new Error('This Linear account has no accessible teams');
    // This setting chooses where Build-created issues go. It never limits the
    // assigned-to-me query. Accept a comma-separated legacy value and treat the
    // first entry as the default creation team.
    const requestedTeams = requestedTeam.split(',').map(value => value.trim()).filter(Boolean);
    const needle = (requestedTeams[0] || '').toLowerCase();
    const team = needle
      ? teams.find(candidate => candidate.id.toLowerCase() === needle || candidate.key.toLowerCase() === needle || candidate.name.toLowerCase() === needle)
      : teams[0];
    if (!team) throw new Error(`Linear team “${requestedTeam}” was not found. Available: ${teams.map(item => item.key).join(', ')}`);
    this.teamId = team.id;
    this.teamKey = team.key;
    this.viewerId = data.viewer.id;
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
      externalTeamId: issue.team?.id,
      externalTeamKey: issue.team?.key,
      externalTeamName: issue.team?.name,
      externalProjectId: issue.project?.id,
      externalProjectName: issue.project?.name,
      externalPriority: issue.priority,
      externalPriorityLabel: issue.priorityLabel,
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

  async listTasks(): Promise<FocusTask[]> {
    const data = await this.query<{ viewer: { assignedIssues: { nodes: LinearIssue[] } } }>(`
      query BuildAssignedTasks {
        viewer {
          assignedIssues(first: 250, filter: { parent: { null: true } }) {
            nodes {
              id identifier title url createdAt completedAt canceledAt dueDate priority priorityLabel sortOrder
              state { id name type }
              team { id key name }
              project { id name }
              labels(first: 50) { nodes { id name color } }
              cycle { id name number startsAt endsAt }
              children(first: 100) { nodes { id identifier title url createdAt completedAt canceledAt dueDate state { id name type } } }
            }
          }
        }
      }
    `);
    return data.viewer.assignedIssues.nodes
      .filter(issue => !issue.canceledAt && issue.state?.type !== 'completed')
      .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0))
      .map((issue, index) => this.toTask(issue, index));
  }

  async createTask(title: string, _reason = 'Created in Build'): Promise<FocusTask> {
    if (!title.trim()) throw new Error('Task title is required');
    const data = await this.query<{ issueCreate: { success: boolean; issue: LinearIssue } }>(`
      mutation BuildCreateTask($input: IssueCreateInput!) {
        issueCreate(input: $input) { success issue { id identifier title url createdAt completedAt dueDate priority priorityLabel sortOrder state { id name type } team { id key name } project { id name } labels(first: 50) { nodes { id name color } } cycle { id name number startsAt endsAt } } }
      }
    `, { input: { teamId: this.teamId, assigneeId: this.viewerId, title: title.trim(), stateId: this.stateFor('pending').id } });
    if (!data.issueCreate.success) throw new Error('Linear did not create the task');
    return this.toTask(data.issueCreate.issue, 0);
  }

  async updateTask(task: FocusTask, updates: Partial<FocusTask>, _reason = 'Updated in Build'): Promise<FocusTask> {
    const input: Record<string, unknown> = {};
    if (updates.title !== undefined) input.title = updates.title;
    if (updates.status !== undefined) input.stateId = this.stateFor(updates.status, task.externalTeamId).id;
    if (updates.externalPriority !== undefined) input.priority = updates.externalPriority;
    if ('dueAt' in updates) input.dueDate = updates.dueAt ? updates.dueAt.slice(0, 10) : null;
    if (!Object.keys(input).length) return { ...task, ...updates };
    const data = await this.query<{ issueUpdate: { success: boolean; issue: LinearIssue } }>(`
      mutation BuildUpdateTask($id: String!, $input: IssueUpdateInput!) {
        issueUpdate(id: $id, input: $input) { success issue { id identifier title url createdAt completedAt dueDate priority priorityLabel sortOrder state { id name type } team { id key name } project { id name } labels(first: 50) { nodes { id name color } } cycle { id name number startsAt endsAt } children(first: 100) { nodes { id title createdAt state { id name type } } } } }
      }
    `, { id: task.id, input });
    if (!data.issueUpdate.success) throw new Error('Linear did not update the task');
    return { ...this.toTask(data.issueUpdate.issue, task.order), sessionId: updates.sessionId ?? task.sessionId };
  }

  async updateTaskById(taskId: string, updates: Partial<FocusTask>, reason: string): Promise<FocusTask> {
    const task = (await this.listTasks()).find(candidate => candidate.id === taskId || candidate.externalIdentifier === taskId);
    if (!task) throw new Error(`Linear task ${taskId} was not found`);
    return this.updateTask(task, updates, reason);
  }

  async reorderTasks(tasks: FocusTask[]): Promise<void> {
    await Promise.all(tasks.map(task => this.query<{ issueUpdate: { success: boolean } }>(`
      mutation BuildReorderTask($id: String!, $input: IssueUpdateInput!) {
        issueUpdate(id: $id, input: $input) { success }
      }
    `, { id: task.id, input: { sortOrder: task.order } }).then(data => {
      if (!data.issueUpdate.success) throw new Error(`Linear did not reorder ${task.externalIdentifier || task.id}`);
    })));
  }

  async archiveTask(task: FocusTask, _reason = 'Archived in Build'): Promise<void> {
    const data = await this.query<{ issueArchive: { success: boolean } }>(`
      mutation BuildArchiveTask($id: String!) { issueArchive(id: $id) { success } }
    `, { id: task.id });
    if (!data.issueArchive.success) throw new Error('Linear did not archive the task');
  }

  async archiveTaskById(taskId: string, reason: string): Promise<void> {
    const task = (await this.listTasks()).find(candidate => candidate.id === taskId || candidate.externalIdentifier === taskId);
    if (!task) throw new Error(`Linear task ${taskId} was not found`);
    await this.archiveTask(task, reason);
  }

  async createStep(taskId: string, title: string): Promise<void> {
    await this.query(`mutation BuildCreateStep($input: IssueCreateInput!) { issueCreate(input: $input) { success } }`, {
      input: { teamId: this.teamId, assigneeId: this.viewerId, parentId: taskId, title: title.trim(), stateId: this.stateFor('pending').id },
    });
  }

  async toggleStep(taskId: string, stepId: string): Promise<void> {
    const parent = (await this.listTasks()).find(task => task.id === taskId);
    const step = parent?.subtasks?.find(candidate => candidate.id === stepId);
    if (!step) throw new Error('Linear sub-issue was not found');
    await this.query(`mutation BuildToggleStep($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success } }`, {
      id: stepId, input: { stateId: this.stateFor(step.done ? 'pending' : 'done', parent?.externalTeamId).id },
    });
  }

  async deleteStep(_taskId: string, stepId: string): Promise<void> {
    await this.query(`mutation BuildArchiveStep($id: String!) { issueArchive(id: $id) { success } }`, { id: stepId });
  }

  disconnect(): void { this.apiKey = ''; this.teamId = ''; this.teamKey = ''; this.viewerId = ''; this.statesByTeam.clear(); }
}

export const linearTaskService = new LinearTaskService();
