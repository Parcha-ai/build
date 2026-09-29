// Opt-in native smoke in a synthetic empty temporary workspace.
// No project files or prompts are sent to a provider.
import assert from 'assert';
import { spawn } from 'child_process';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { claudeManagerAgents, codexManagerConfigArgs } from '../src/main/services/native-manager-workers';
const prompt = 'Harness smoke test with synthetic data only. Invoke exactly one native subagent to compute 2 + 2. Wait for its result, then return 4. Do not read or write files, run commands, or use external tools. Native delegation is required.';
async function main() {
  if (process.env.BUILD_NATIVE_MANAGER_LIVE !== '1') throw new Error('Opt in with BUILD_NATIVE_MANAGER_LIVE=1.');
  const workspace = mkdtempSync(path.join(tmpdir(), 'build-native-smoke-'));
  try {
    if (process.env.BUILD_NATIVE_MANAGER_PROVIDER === 'claude') {
      const abortController = new AbortController();
      const timer = setTimeout(() => abortController.abort(), 90_000);
      let delegated = false;
      let completed = false;
      try {
        for await (const message of query({ prompt: `${prompt} Invoke build-worker.`, options: {
          cwd: workspace, model: 'claude-sonnet-5', abortController, maxTurns: 6,
          agents: { 'build-worker': { ...claudeManagerAgents()['build-worker'], tools: [] } },
          tools: ['Agent'], allowedTools: ['Agent'], settingSources: [],
          permissionMode: 'default', persistSession: false,
        } })) {
          const event = message as any;
          if (event.type === 'assistant') for (const item of event.message.content || []) if (item.type === 'tool_use' && ['Agent', 'Task'].includes(item.name)) delegated = true;
          if (event.type === 'result' && !event.is_error) completed = true;
        }
        assert(delegated && completed, 'Claude must actually invoke a worker and complete.');
        console.log('Claude synthetic native worker invocation and completion passed.');
      } finally { clearTimeout(timer); }
      return;
    }
    const binary = path.resolve('node_modules/@openai/codex-darwin-arm64/vendor/aarch64-apple-darwin/bin/codex');
    const child = spawn(binary, ['exec', '--json', '--sandbox', 'read-only', '--skip-git-repo-check', ...codexManagerConfigArgs('manager-workers'), '--model', 'gpt-6-sol', prompt], { cwd: workspace, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    let output = '';
    let errorOutput = '';
    const stop = () => { try { process.kill(-child.pid!, 'SIGTERM'); } catch { /* exited */ } };
    const timer = setTimeout(stop, 90_000);
    child.stdout.on('data', data => { output += data.toString(); });
    child.stderr.on('data', data => { errorOutput += data.toString(); });
    try {
      const exitCode = await new Promise<number | null>((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
      assert.equal(exitCode, 0, `Codex smoke did not complete (exit ${exitCode}; diagnostics ${errorOutput.length} bytes).`);
      assert(/spawn_agent|collab_tool_call|collabAgentSpawn/.test(output), 'Codex must emit a native delegation event.');
      assert(/turn.completed|turn\/completed/.test(output), 'Codex must finish the manager turn.');
      console.log('Codex synthetic native worker invocation and completion passed.');
    } finally { clearTimeout(timer); stop(); }
  } finally { rmSync(workspace, { recursive: true, force: true }); }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
