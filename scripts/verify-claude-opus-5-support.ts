import assert from 'assert';
import fs from 'fs';
import path from 'path';

const root = path.resolve(__dirname, '..');
const claudeService = fs.readFileSync(path.join(root, 'src/main/services/claude.service.ts'), 'utf8');
const sessionStore = fs.readFileSync(path.join(root, 'src/renderer/stores/session.store.ts'), 'utf8');
const analyticsService = fs.readFileSync(path.join(root, 'src/main/services/analytics.service.ts'), 'utf8');
const analyticsIpc = fs.readFileSync(path.join(root, 'src/main/ipc/analytics.ipc.ts'), 'utf8');
const modelPricing = fs.readFileSync(path.join(root, 'src/shared/config/model-pricing.ts'), 'utf8');
const tokenDashboard = fs.readFileSync(path.join(root, 'src/renderer/components/analytics/TokenDashboard.tsx'), 'utf8');
const harnessPolicy = fs.readFileSync(path.join(root, 'src/main/services/harness-policy.service.ts'), 'utf8');
const parableConfig = fs.readFileSync(path.join(root, 'src/shared/config/parable.ts'), 'utf8');
const packageJson = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as {
  dependencies?: Record<string, string>;
};

assert.match(
  claudeService,
  /\{ id: 'claude-opus-5', name: 'Opus 5'/,
  'Claude model picker must expose Opus 5',
);
assert.match(
  claudeService,
  /currentModel\.includes\('opus-5'\)/,
  'Opus 5 must use the native 1M context window size',
);
assert.match(
  claudeService,
  /!selectedModel\.includes\('opus-5'\)/,
  'Opus 5 must skip the legacy 1M context beta flag',
);
assert.match(
  claudeService,
  /supportedModels = \[[\s\S]{0,180}'claude-opus-5'/,
  'Opus 5 must be enabled for the Computer Use API',
);
assert.match(
  claudeService,
  /model\.includes\('opus-5'\)[\s\S]{0,260}return 'computer-use-2025-11-24'/,
  'Opus 5 must use the current Computer Use beta contract',
);
assert.match(
  claudeService,
  /model: this\.resolveCustomModelId\(selectedModel\)/,
  'The selected Opus 5 ID must pass through the shared local and SSH Claude Code launch path',
);

assert.match(
  harnessPolicy,
  /opus-\(\?:5\|4-/,
  'Claude harness policy must enable adaptive thinking for Opus 5',
);
assert.match(
  sessionStore,
  /'claude-opus-5',[\s\S]{0,80}'claude-opus-4-8'/,
  'Renderer fallback model handling must know Opus 5 before prior Opus models',
);
assert.match(
  modelPricing,
  /'claude-opus-5': \{ input: 5, output: 25, cacheRead: 0\.50, cacheWrite: 6\.25 \}/,
  'Analytics pricing must include Opus 5 pricing',
);
assert.match(
  modelPricing,
  /if \(normalized\.includes\('opus'\)\) return MODEL_PRICING\['claude-opus-5-6'\]/,
  'Analytics pricing fallback must prefer the current Opus (5.5) for Opus aliases',
);
assert.match(
  analyticsService,
  /if \(\/\\b\(opus\)\\b\/\.test\(lower\)\) return 'claude-opus-5-6'/,
  'Historical override inference must map Opus requests to the current Opus (5.5)',
);
assert.match(
  analyticsIpc,
  /topModel\(selectedByTier\.plan, 'claude-opus-5-6'\)/,
  'Analytics defaults must report Opus 5.6 as the current Opus planning model',
);
assert.match(
  tokenDashboard,
  /return formatModelLabel\(model\) \|\| model;/,
  'Token dashboard must use the shared model label formatter (verify-model-catalog covers the labels)',
);
assert.match(
  parableConfig,
  /id: 'opus',[\s\S]{0,80}model: 'claude-opus-4-8'/,
  'Parable must use the latest Opus identifier exposed by its subscription proxy catalog',
);

{
  // A floor, not an exact pin: the SDK's bundled CLI must know the Opus 5.6 era models.
  const sdkRange = String(packageJson.dependencies?.['@anthropic-ai/claude-agent-sdk'] || '');
  const minor = Number(/^\^?0\.3\.(\d+)/.exec(sdkRange)?.[1] || 0);
  assert.ok(minor >= 354, `Packaged Claude Code SDK must be >= 0.3.354 (Opus/Sonnet 5.6), got ${sdkRange}`);
}
assert.equal(
  packageJson.dependencies?.['@anthropic-ai/sdk'],
  '^0.128.0',
  'Anthropic TypeScript SDK must include the Opus 5 model definitions',
);

console.log('Claude Opus 5 support verifier passed');
