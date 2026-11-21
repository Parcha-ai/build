import type { Configuration } from 'webpack';

import { rules } from './webpack.rules';
import { plugins } from './webpack.plugins';

export const mainConfig: Configuration = {
  /**
   * This is the main entry point for your application, it's the first file
   * that runs in the main process.
   */
  entry: './src/main/index.ts',
  // Put your normal webpack config below here
  module: {
    rules,
  },
  plugins,
  resolve: {
    extensions: ['.js', '.ts', '.jsx', '.tsx', '.css', '.json'],
  },
  // Externalize packages with native modules like pheuter/claude-agent-desktop
  externals: {
    'node-pty': 'commonjs node-pty',
    '@anthropic-ai/claude-agent-sdk': 'commonjs @anthropic-ai/claude-agent-sdk',
    '@anthropic-ai/sdk': 'commonjs @anthropic-ai/sdk',
    '@cursor/sdk': 'commonjs @cursor/sdk',
    'docx': 'commonjs docx',
    // Chrome extension support resolves its own preload files next to its
    // install location, so it must stay a real node_modules package.
    'electron-chrome-extensions': 'commonjs electron-chrome-extensions',
    'electron-chrome-extensions/browser-action': 'commonjs electron-chrome-extensions/browser-action',
    'electron-chrome-web-store': 'commonjs electron-chrome-web-store',
    // codex-sdk not used — binary spawned directly by codex.service.ts
  },
};
