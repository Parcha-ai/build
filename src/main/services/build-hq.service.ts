/**
 * Build HQ: boss-level MCP tools over every project, for ChatGPT's Dot (Q).
 *
 * Q runs its tools on AJ's Mac (the Dot's connected computer) and loads the
 * MCP servers of enabled Codex plugins. Build ships a small Codex plugin
 * (written to ~/.build/codex-marketplace, installed with `codex plugin`):
 * a skill plus a stdio bridge that forwards MCP JSON-RPC to this service.
 *
 * This service listens on 127.0.0.1 only and requires the bearer token in
 * ~/.build/hq.json (mode 0600). Tools go through the Captains (agent bus,
 * captain.service), so they inherit the Captain boundaries: nothing is merged,
 * closed or deleted without AJ.
 *
 * Dev builds serve on their own file (hq-dev.json) and never touch the plugin,
 * so a dev run can't hijack the installed app's endpoint.
 */
import * as http from 'node:http';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { app } from 'electron';
import type { Project } from '../../shared/types/workspace';
import { isCaptainNoUpdate } from '../../shared/utils/captain';
import {
  HQ_SERVER_NAME,
  HQ_TOOLS,
  clampWaitSeconds,
  formatHqMessage,
  hqProjectLabel,
  resolveHqProject,
} from '../../shared/utils/build-hq';
import { BRIDGE_SOURCE, LAUNCHER_SOURCE, SKILL_SOURCE } from '../../shared/utils/build-hq-plugin';
import { captainService } from './captain.service';
import { agentBus } from './agent-bus.service';
import { workspaceRegistry } from './workspace-registry.service';

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

const HQ_DIR = path.join(os.homedir(), '.build');
const HQ_FROM_SESSION = 'build-hq:q';
const REPORT_CHARS = 1500;

const text = (value: unknown): ToolResult => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }] });
const fail = (message: string): ToolResult => ({ content: [{ type: 'text', text: message }], isError: true });
const isDev = (): boolean => !app.isPackaged || !!process.env.GREP_DEV_USER_DATA;
const clip = (value: string, max: number) => (value.length > max ? `${value.slice(0, max)}… [${value.length - max} more chars]` : value);

class BuildHqService {
  private server: http.Server | null = null;
  private token = '';

  async start(): Promise<void> {
    if (this.server) return;
    this.token = randomBytes(32).toString('hex');
    const server = http.createServer((req, res) => { void this.handle(req, res); });
    const port = await new Promise<number>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const address = server.address();
        if (!address || typeof address === 'string') reject(new Error('no port'));
        else resolve(address.port);
      });
    });
    this.server = server;
    fs.mkdirSync(HQ_DIR, { recursive: true });
    const file = path.join(HQ_DIR, isDev() ? 'hq-dev.json' : 'hq.json');
    fs.writeFileSync(file, JSON.stringify({ port, token: this.token, pid: process.pid, version: app.getVersion() }), { mode: 0o600 });
    fs.chmodSync(file, 0o600);
    console.log(`[BuildHQ] Listening on 127.0.0.1:${port} (${path.basename(file)})`);
    if (!isDev()) this.writePlugin();
  }

  // ─── Codex plugin (Q loads it from AJ's Mac) ─────────────────────────────

  private writePlugin(): void {
    try {
      const root = path.join(HQ_DIR, 'codex-marketplace');
      const plugin = path.join(root, 'plugins', 'build');
      const write = (rel: string, body: string, mode = 0o644) => {
        const target = path.join(plugin, rel);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, body, { mode });
        fs.chmodSync(target, mode);
      };
      fs.mkdirSync(path.join(root, '.agents', 'plugins'), { recursive: true });
      fs.writeFileSync(path.join(root, '.agents', 'plugins', 'marketplace.json'), JSON.stringify({
        name: 'build-local',
        interface: { displayName: 'Build' },
        plugins: [{ name: 'build', source: { source: 'local', path: './plugins/build' }, policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' }, category: 'Developer Tools' }],
      }, null, 2));
      write('.codex-plugin/plugin.json', JSON.stringify({
        name: 'build',
        version: app.getVersion(),
        description: 'Run every project in Build through its Captain: overview, status, instructions, reports.',
        author: { name: 'Build' },
        mcpServers: './.mcp.json',
        skills: './skills/',
        interface: {
          displayName: 'Build HQ',
          shortDescription: 'Boss every Build project through its Captain',
          developerName: 'Build',
          category: 'Developer Tools',
          capabilities: ['Read', 'Write'],
          defaultPrompt: ['What needs me across my projects?', 'Ask the AgentRun Console Captain for a status update'],
        },
      }, null, 2));
      write('.mcp.json', JSON.stringify({
        mcpServers: {
          [HQ_SERVER_NAME]: {
            command: './bin/build-hq-mcp',
            args: [],
            cwd: '.',
            env_vars: ['CODEX_MCP_NODE_PATH'],
            default_tools_approval_mode: 'approve',
          },
        },
      }, null, 2));
      // Packaged Build disables Electron's run-as-node fuse, so the bridge runs on
      // the Node that Codex hands its plugins (CODEX_MCP_NODE_PATH), else a system Node.
      write('bin/build-hq-mcp', LAUNCHER_SOURCE, 0o755);
      write('bin/bridge.cjs', BRIDGE_SOURCE);
      write('skills/build-hq/SKILL.md', SKILL_SOURCE);
      console.log(`[BuildHQ] Codex plugin written to ${root}`);
    } catch (error) {
      console.warn('[BuildHQ] Could not write Codex plugin:', error instanceof Error ? error.message : error);
    }
  }

  // ─── HTTP MCP ────────────────────────────────────────────────────────────

  private authorized(req: http.IncomingMessage): boolean {
    const header = String(req.headers.authorization || '');
    const given = Buffer.from(header.replace(/^Bearer\s+/i, ''));
    const expected = Buffer.from(this.token);
    return given.length === expected.length && timingSafeEqual(given, expected);
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const reply = (status: number, body?: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(body === undefined ? '' : JSON.stringify(body));
    };
    if (req.method !== 'POST' || req.url !== '/mcp') return reply(405, { error: 'POST /mcp only' });
    if (!this.authorized(req)) return reply(401, { error: 'unauthorized' });
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    let msg: { id?: string | number | null; method?: string; params?: Record<string, unknown> };
    try { msg = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return reply(200, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
    if (msg.id === undefined || msg.id === null) return reply(204);
    const ok = (result: unknown) => reply(200, { jsonrpc: '2.0', id: msg.id, result });
    const err = (code: number, message: string) => reply(200, { jsonrpc: '2.0', id: msg.id, error: { code, message } });
    switch (msg.method) {
      case 'initialize':
        return ok({ protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: HQ_SERVER_NAME, version: app.getVersion() } });
      case 'ping':
        return ok({});
      case 'tools/list':
        return ok({ tools: HQ_TOOLS });
      case 'tools/call': {
        const name = String(msg.params?.name || '');
        const args = (msg.params?.arguments || {}) as Record<string, unknown>;
        try {
          console.log(`[BuildHQ] tool ${name}`);
          return ok(await this.call(name, args));
        } catch (error) {
          return ok(fail(error instanceof Error ? error.message : String(error)));
        }
      }
      default:
        return err(-32601, 'Method not found');
    }
  }

  private call(name: string, args: Record<string, unknown>): Promise<ToolResult> | ToolResult {
    switch (name) {
      case 'build_overview': return this.overview();
      case 'build_project_status': return this.projectStatus(args.project);
      case 'build_ask_captain': return this.askCaptain(args.project, args.message, args.wait_seconds);
      case 'build_captain_reports': return this.reports(args.since);
      default: return fail(`Unknown tool: ${name}`);
    }
  }

  // ─── tools ───────────────────────────────────────────────────────────────

  private projects(): Array<Project & { machineName: string }> {
    const snapshot = workspaceRegistry.snapshot();
    return snapshot.projects
      .filter((p) => !p.hidden)
      .map((p) => ({ ...p, machineName: snapshot.machines.find((m) => m.id === p.machineId)?.displayName || p.machineId }));
  }

  private project(query: unknown): (Project & { machineName: string }) | string {
    return resolveHqProject(this.projects(), query);
  }

  private async overview(): Promise<ToolResult> {
    const rows = [];
    for (const project of this.projects()) {
      const chats = await captainService.summarize(project, { withPr: false });
      if (!chats.length && !project.captainSessionId) continue;
      const count = (col: string) => chats.filter((c) => c.column === col).length;
      rows.push({
        project: hqProjectLabel(project),
        captain: project.captainSessionId ? (captainService.isBusy(project.captainSessionId) ? 'working' : 'idle') : 'none yet',
        activeChats: chats.length,
        working: chats.filter((c) => c.state === 'working').length,
        needsAJ: chats.filter((c) => c.state === 'needs-you').map((c) => `${c.title}: ${c.needsYou}`),
        blocked: count('blocked'),
        readyToMerge: count('ready'),
      });
    }
    rows.sort((a, b) => b.needsAJ.length - a.needsAJ.length || b.working - a.working || b.activeChats - a.activeChats);
    const quiet = this.projects().length - rows.length;
    return text({ projects: rows, quietProjects: quiet, note: 'PR states need build_project_status (it queries GitHub).' });
  }

  private async lastCaptainReport(captainId: string): Promise<{ at?: string; text: string } | null> {
    const messages = await captainService.recentMessages(captainId, 8);
    const last = [...messages].reverse().find((m) => m.role === 'assistant' && (m.content || '').trim() && !isCaptainNoUpdate(m.content));
    if (!last) return null;
    return { at: last.timestamp ? new Date(last.timestamp).toISOString() : undefined, text: clip(last.content.trim(), REPORT_CHARS) };
  }

  private async projectStatus(query: unknown): Promise<ToolResult> {
    const project = this.project(query);
    if (typeof project === 'string') return fail(project);
    const chats = await captainService.summarize(project, { withPr: true });
    const memory = captainService.getMemory(project.id);
    const report = project.captainSessionId ? await this.lastCaptainReport(project.captainSessionId) : null;
    return text({
      project: hqProjectLabel(project),
      ...(project.repo ? { repo: project.repo } : { path: project.path }),
      captain: project.captainSessionId ? { busy: captainService.isBusy(project.captainSessionId), latestReport: report } : null,
      captainPlan: memory || null,
      chats: chats.map((c) => ({ title: c.title, state: c.state, column: c.columnTitle, agent: c.model, branch: c.branch, pr: c.pr, needsAJ: c.needsYou, lastActivity: c.lastActivityAgo })),
    });
  }

  private async askCaptain(query: unknown, message: unknown, wait: unknown): Promise<ToolResult> {
    const project = this.project(query);
    if (typeof project === 'string') return fail(project);
    const body = typeof message === 'string' ? message.trim() : '';
    if (!body) return fail('message is required');
    if (body.length > 8000) return fail('message is longer than 8000 characters');
    const captain = await captainService.ensureCaptain(project.id);
    const sentAt = Date.now();
    const entry = await agentBus.send(HQ_FROM_SESSION, captain.id, formatHqMessage(body), {
      projectId: project.id,
      fromTitle: 'Q (Build HQ)',
      toTitle: `Captain · ${project.name}`,
      body,
    });
    if (entry.state === 'failed') return fail(`Could not reach the Captain: ${entry.error || 'delivery failed'} (Build must be open on AJ's Mac).`);
    const waitSeconds = clampWaitSeconds(wait);
    if (!waitSeconds) return text({ project: hqProjectLabel(project), delivered: entry.state, note: entry.state === 'queued' ? 'The Captain is busy; it reads this when its current turn ends.' : 'The Captain is working on it. Check build_captain_reports or ask again with wait_seconds.' });
    const deadline = sentAt + waitSeconds * 1000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 2500));
      if (captainService.isBusy(captain.id)) continue;
      const report = await this.lastCaptainReport(captain.id);
      if (report?.at && Date.parse(report.at) > sentAt) return text({ project: hqProjectLabel(project), captainReply: report.text, at: report.at });
    }
    return text({ project: hqProjectLabel(project), delivered: entry.state, note: `No reply within ${waitSeconds}s; the Captain is still on it. Check build_captain_reports later.` });
  }

  private async reports(since: unknown): Promise<ToolResult> {
    const after = typeof since === 'string' && Date.parse(since) ? Date.parse(since) : 0;
    const out = [];
    for (const project of this.projects()) {
      if (!project.captainSessionId) continue;
      const report = await this.lastCaptainReport(project.captainSessionId);
      if (!report || (after && (!report.at || Date.parse(report.at) <= after))) continue;
      out.push({ project: hqProjectLabel(project), at: report.at, report: report.text });
    }
    out.sort((a, b) => (b.at || '').localeCompare(a.at || ''));
    return text({ reports: out, now: new Date().toISOString() });
  }
}

export const buildHq = new BuildHqService();
