import { type IpcMain } from 'electron';
import { spawn } from 'child_process';
import { CachedStore } from '../cached-store';
import { getSessionStoreName } from '../store-names';
import type { Session } from '../../shared/types';
import { hostFor } from '../services/hosts/workspace-host';
import { extensionService } from '../services/extension.service';
import { sshService } from '../services/ssh.service';
import { IPC_CHANNELS } from '../../shared/constants/channels';

interface ExtensionOptions {
  sessionId: string;
  projectPath?: string;
}

// Only the stored chat can select a host or project. A missing or stale ID
// must never expose user commands, even when the renderer supplies a path.
function extensionSession(options: ExtensionOptions, capability: 'files.read' | 'exec' = 'files.read') {
  const id = options?.sessionId;
  // A miss in SessionService.getSession can start local transcript discovery.
  const store = new CachedStore({ name: getSessionStoreName() });
  const session = (store.get(`sessions.${id}`) ?? store.get(`discoveredSessions.${id}`)) as Session | undefined;
  if (!id || !session || session.id !== id) throw new Error('Chat not found. Extension access is disabled.');
  const host = hostFor(session);
  // Extension discovery and installation only have local and SSH implementations.
  if (host.kind === 'agentrun') throw new Error('AgentRun chats do not support desktop extensions.');
  host.require(capability);
  return session;
}

async function scanCommands(options: ExtensionOptions) {
  const session = extensionSession(options);
  return session.sshConfig
    ? sshService.scanRemoteCommands(session.id, session.sshConfig, session.worktreePath || session.sshConfig.remoteWorkdir)
    : extensionService.scanCommands(session.worktreePath || session.repoPath, session);
}

interface SkillInstallResult {
  success: boolean;
  output: string;
  error?: string;
}

interface AvailableSkill {
  name: string;
  description?: string;
}

export function registerExtensionHandlers(ipcMain: IpcMain): void {
  ipcMain.handle(IPC_CHANNELS.EXTENSION_SCAN_COMMANDS, (_event, options: ExtensionOptions) => scanCommands(options));
  ipcMain.handle(IPC_CHANNELS.EXTENSION_SCAN_SKILLS, async (_event, options: ExtensionOptions) => {
    const session = extensionSession(options);
    return session.sshConfig
      ? sshService.scanRemoteSkills(session.id, session.sshConfig, session.worktreePath || session.sshConfig.remoteWorkdir)
      : extensionService.scanSkills(session.worktreePath || session.repoPath, session);
  });
  ipcMain.handle(IPC_CHANNELS.EXTENSION_SCAN_AGENTS, async (_event, options: ExtensionOptions) => {
    const session = extensionSession(options);
    return session.sshConfig
      ? sshService.scanRemoteAgents(session.id, session.sshConfig, session.worktreePath || session.sshConfig.remoteWorkdir)
      : extensionService.scanAgents(session.worktreePath || session.repoPath, session);
  });

  ipcMain.handle(IPC_CHANNELS.EXTENSION_GET_COMMAND, async (_event, commandName: string, options: ExtensionOptions) => {
    const commands = await scanCommands(options);
    return commands.find(command => command.name === commandName)?.content ?? null;
  });

  // Install a skill using npx skills add (supports SSH sessions via sessionId)
  ipcMain.handle(
    IPC_CHANNELS.EXTENSION_INSTALL_SKILL,
    async (_event, source: string, options: ExtensionOptions & { global?: boolean; skills?: string[] }): Promise<SkillInstallResult> => {
      try {
        const session = extensionSession(options, 'exec');
        if (session.sshConfig) {
          return await sshService.installRemoteSkill(
            session.id, session.sshConfig, session.sshConfig.remoteWorkdir, source,
            { global: options.global, skills: options.skills }
          );
        }

        // Local installation
        return new Promise((resolve) => {
          const args = ['skills', 'add', source];

          // Add --yes flag for non-interactive mode
          args.push('-y');

          // Add global flag if specified
          if (options?.global) {
            args.push('-g');
          }

          // Add specific skills if provided
          if (options?.skills && options.skills.length > 0) {
            for (const skill of options.skills) {
              args.push('--skill', skill);
            }
          }

          // Target claude-code agent
          args.push('-a', 'claude-code');

          console.log('[Extension IPC] Running: npx', args.join(' '));

          const cwd = session.worktreePath || session.repoPath;
          let output = '';
          let errorOutput = '';

          const child = spawn('npx', args, {
            cwd,
            shell: process.platform === 'darwin' ? '/bin/zsh' : true,
            env: { ...process.env, FORCE_COLOR: '0' }, // Disable colors for cleaner output
          });

          child.stdout?.on('data', (data: Buffer) => {
            const text = data.toString();
            output += text;
            console.log('[Extension IPC] stdout:', text);
          });

          child.stderr?.on('data', (data: Buffer) => {
            const text = data.toString();
            errorOutput += text;
            console.log('[Extension IPC] stderr:', text);
          });

          child.on('close', (code) => {
            if (code === 0) {
              resolve({
                success: true,
                output: output || 'Skill installed successfully',
              });
            } else {
              resolve({
                success: false,
                output,
                error: errorOutput || `Process exited with code ${code}`,
              });
            }
          });

          child.on('error', (err) => {
            resolve({
              success: false,
              output: '',
              error: err.message,
            });
          });
        });
      } catch (error) {
        console.error('[Extension IPC] Error installing skill:', error);
        return {
          success: false,
          output: '',
          error: (error as Error).message,
        };
      }
    }
  );

  // List available skills from a source
  ipcMain.handle(
    IPC_CHANNELS.EXTENSION_LIST_AVAILABLE_SKILLS,
    async (_event, source: string, options: ExtensionOptions): Promise<{ success: boolean; skills?: AvailableSkill[]; error?: string }> => {
      const session = extensionSession(options, 'exec');
      if (session.sshConfig) return { success: false, error: 'Skill listing is unavailable over SSH.' };
      return new Promise((resolve) => {
        const args = ['skills', 'list', source];

        console.log('[Extension IPC] Running: npx', args.join(' '));

        let output = '';
        let errorOutput = '';

        const child = spawn('npx', args, {
          shell: process.platform === 'darwin' ? '/bin/zsh' : true,
          env: { ...process.env, FORCE_COLOR: '0' },
        });

        child.stdout?.on('data', (data: Buffer) => {
          output += data.toString();
        });

        child.stderr?.on('data', (data: Buffer) => {
          errorOutput += data.toString();
        });

        child.on('close', (code) => {
          if (code === 0) {
            // Parse the output to extract skill names
            // The output format varies, but typically lists skills line by line
            const lines = output.split('\n').filter(line => line.trim());
            const skills: AvailableSkill[] = [];

            for (const line of lines) {
              // Try to parse skill entries (format varies by tool version)
              // Common formats: "- skill-name: description" or just "skill-name"
              const match = line.match(/^\s*[-•]\s*(\S+)(?:\s*[-:]\s*(.*))?$/);
              if (match) {
                skills.push({
                  name: match[1],
                  description: match[2]?.trim(),
                });
              } else if (line.trim() && !line.includes('Available skills') && !line.includes('---')) {
                // Fallback: treat the whole line as a skill name
                skills.push({ name: line.trim() });
              }
            }

            resolve({
              success: true,
              skills,
            });
          } else {
            resolve({
              success: false,
              error: errorOutput || `Process exited with code ${code}`,
            });
          }
        });

        child.on('error', (err) => {
          resolve({
            success: false,
            error: err.message,
          });
        });
      });
    }
  );
}
