import assert from 'assert';
import Module from 'module';

const settings = {
  autoRouterConfig: {
    prePlanEnabled: false,
    buildWorkflow: 'manager-workers',
    categories: [
      { id: 'plan', label: 'Planning', model: 'claude-opus-4-7' },
      { id: 'build', label: 'Execution', model: 'codex:gpt-5.5', workflow: 'manager-workers' },
      { id: 'verify', label: 'Verification', model: 'codex:gpt-5.5' },
      { id: 'refine', label: 'Refinement', model: 'cursor:composer-2.5' },
    ],
    costAware: true,
  },
  cursorApiKey: 'test-cursor-key',
  cerebrasApiKey: '',
};

class MockStore {
  get(key: string, defaultValue?: unknown): unknown {
    if (key === 'settings') return settings;
    if (key === 'openAiApiKey' || key === 'openaiApiKey') return 'test-openai-key';
    return defaultValue;
  }
}

type ModuleWithLoad = typeof Module & {
  _load: (request: string, parent: unknown, isMain: boolean) => unknown;
};

const moduleWithLoad = Module as unknown as ModuleWithLoad;
const originalLoad = moduleWithLoad._load;
moduleWithLoad._load = function patchedLoad(this: unknown, request: string, parent: unknown, isMain: boolean): unknown {
  if (request === 'electron-store') {
    return { __esModule: true, default: MockStore };
  }
  if (request === './analytics.service') {
    return {
      analyticsService: {
        getHarnessInsightsForTier: () => [],
        getHarnessInsights: () => [],
      },
    };
  }
  return originalLoad.call(this, request, parent, isMain);
};

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { autoRouterService } = require('../src/main/services/auto-router.service');

const cliCapabilities = {
  claude: true,
  codex: true,
  cursor: true,
  gemini: true,
  opencode: true,
};

async function main(): Promise<void> {
  const options = { isSSH: true, remoteCliCapabilities: cliCapabilities, skipMetaController: true };
  const decision = await autoRouterService.classifyAndRoute('native-manager', 'implement this UI', options);
  assert.equal(decision.workflow, 'manager-workers');
  assert.equal(decision.missionControl.workflow, 'manager-workers');
  assert.equal(decision.orchestration.mode, 'manager-workers');
  assert.equal(decision.orchestration.stages.length, 1, 'native manager must not launch duplicate post-lead stages');
  assert.equal(decision.orchestration.stages[0].workflow, 'manager-workers');
  assert.equal(decision.orchestration.handoffPrompt, '', 'stage execution instructions must not compete with native delegation');
  assert.equal(autoRouterService.getConfig().buildWorkflow, 'manager-workers');
  settings.autoRouterConfig.buildWorkflow = 'single';
  settings.autoRouterConfig.categories[1].workflow = 'single';
  const single = await autoRouterService.classifyAndRoute('single-agent', 'implement this UI', options);
  assert.notEqual(single.orchestration.mode, 'manager-workers', 'mode is opt-in');
  console.log('Native manager routing: config persistence, manager ownership and single-mode isolation passed.');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
