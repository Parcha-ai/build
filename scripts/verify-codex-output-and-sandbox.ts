import assert from 'assert';
import fs from 'fs';
import path from 'path';

const root = path.resolve(__dirname, '..');
const codexService = fs.readFileSync(path.join(root, 'src/main/services/codex.service.ts'), 'utf8');
const claudeService = fs.readFileSync(path.join(root, 'src/main/services/claude.service.ts'), 'utf8');
const sshService = fs.readFileSync(path.join(root, 'src/main/services/ssh.service.ts'), 'utf8');

assert.match(
  codexService,
  /yield \{ type: 'text_delta', content: textFor\(event\.item\.id, event\.item\.text\) \};/,
  'Codex commentary and final answer must both stream as chat text',
);
assert.doesNotMatch(
  codexService,
  /phase === 'final_answer' \? 'text_delta' : 'thinking_delta'/,
  'Codex commentary must not be hidden in the thinking row',
);
assert.match(
  claudeService,
  /return sdkPermissionMode === 'bypassPermissions' \? 'bypassPermissions' : 'dontAsk';/,
  'Read-only Auto Build stages must preserve explicit bypass permission',
);
assert.match(
  claudeService,
  /detectRemoteCodexSandbox\(sessionId, session\.sshConfig\)/,
  'Sandboxed SSH verification must preflight Codex command execution',
);
assert.match(
  sshService,
  /codex sandbox -- \/bin\/true/,
  'Remote sandbox preflight must exercise Codex without making a model request',
);
assert.match(
  sshService,
  /REMOTE_CODEX_SANDBOX_TTL/,
  'Remote sandbox capability must be cached',
);
assert.match(
  claudeService,
  /Auto Build.*route cannot use sandboxed Codex on SSH[\s\S]*?falling back to/,
  'Auto Build must route away from sandboxed Codex when the SSH host cannot run Bubblewrap',
);
assert.match(
  claudeService,
  /routerConfig\.fallbackModel,\s*tierFallbackModel,\s*'claude-sonnet-5-5'/,
  'SSH sandbox failure must prefer a compatible configured fallback and then Sonnet',
);
assert.doesNotMatch(
  claudeService,
  /const fallbackModel = \[\s*routerConfig\.prePlanModel/,
  'SSH sandbox failure must not silently reuse the Fable pre-plan model',
);

console.log('Codex output and sandbox verifier passed');
