/**
 * Build HQ: pure helpers for the boss-level MCP tools that let ChatGPT's Dot
 * (Q) run every project through its Captain. Kept free of Electron imports so
 * test/build-hq.test.ts can run them with tsx.
 */
export const HQ_SERVER_NAME = 'build-hq';
export const HQ_TAG = 'Q';
export const HQ_WAIT_MAX_SECONDS = 300;

export interface HqProjectRef {
  id: string;
  name: string;
  machineId: string;
  machineName?: string;
  hidden?: boolean;
}

/**
 * Resolve a project the way a person names it: id, exact name, name@machine,
 * or a unique case-insensitive name / prefix. Returns an error string when
 * nothing or several projects match.
 */
export function resolveHqProject<T extends HqProjectRef>(projects: T[], query: unknown): T | string {
  const visible = projects.filter((p) => !p.hidden);
  const q = typeof query === 'string' ? query.trim() : '';
  if (!q) return 'project is required (a name from build_overview)';
  const byId = visible.find((p) => p.id === q);
  if (byId) return byId;
  const [namePart, machinePart] = q.includes('@') ? [q.slice(0, q.lastIndexOf('@')), q.slice(q.lastIndexOf('@') + 1)] : [q, ''];
  const lc = (v: string | undefined) => (v || '').toLowerCase();
  const onMachine = (p: T) => !machinePart || lc(p.machineName) === lc(machinePart) || lc(p.machineId).endsWith(lc(machinePart));
  const exact = visible.filter((p) => lc(p.name) === lc(namePart) && onMachine(p));
  if (exact.length === 1) return exact[0];
  const pool = exact.length ? exact : visible.filter((p) => lc(p.name).startsWith(lc(namePart)) && onMachine(p));
  if (pool.length === 1) return pool[0];
  if (!pool.length) return `No project matches "${q}". Call build_overview for names.`;
  return `"${q}" matches ${pool.length} projects: ${pool.map(hqProjectLabel).join(', ')}. Use name@machine.`;
}

export function hqProjectLabel(p: HqProjectRef): string {
  return `${p.name}@${p.machineName || p.machineId}`;
}

/** Tag a message from Q so the Captain (and AJ reading the chat) knows who sent it. */
export function formatHqMessage(text: string): string {
  return `**${HQ_TAG} (via Build HQ):** ${text.trim()}`;
}

export function clampWaitSeconds(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(HQ_WAIT_MAX_SECONDS, Math.floor(n));
}

export const HQ_TOOLS = [
  {
    name: 'build_overview',
    description: 'Every project in Build (AJ\'s agent workspace) with its machine, whether it has a Captain, how many chats are working / waiting on AJ / ready to merge, and what needs AJ. Start here.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'build_project_status',
    description: 'One project in detail: each active chat with state, branch and GitHub PR (checks, review, mergeability), plus the Captain\'s saved plan and its latest report.',
    inputSchema: {
      type: 'object',
      properties: { project: { type: 'string', description: 'Project name (or name@machine) from build_overview.' } },
      required: ['project'],
      additionalProperties: false,
    },
  },
  {
    name: 'build_ask_captain',
    description: 'Give a project\'s Captain an instruction or question. The Captain runs the project: it messages its chats, starts new chats for new work, and reports back. Creates the Captain if the project has none. With wait_seconds, waits for the Captain to finish its turn and returns its reply.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Project name (or name@machine) from build_overview.' },
        message: { type: 'string', description: 'What the Captain should do or answer. Self-contained.' },
        wait_seconds: { type: 'integer', description: `Wait up to this long for the reply (max ${HQ_WAIT_MAX_SECONDS}). 0 = don't wait.` },
      },
      required: ['project', 'message'],
      additionalProperties: false,
    },
  },
  {
    name: 'build_captain_reports',
    description: 'Latest reports from every Captain (what needs AJ, what finished, what is in progress), newest first. Pass since to see only newer ones.',
    inputSchema: {
      type: 'object',
      properties: { since: { type: 'string', description: 'ISO timestamp; only reports after it.' } },
      additionalProperties: false,
    },
  },
];
