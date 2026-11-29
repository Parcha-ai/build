import type { ForgeConfig } from '@electron-forge/shared-types';
import { MakerSquirrel } from '@electron-forge/maker-squirrel';
import { MakerZIP } from '@electron-forge/maker-zip';
import { MakerDMG } from '@electron-forge/maker-dmg';
import { MakerDeb } from '@electron-forge/maker-deb';
import { MakerRpm } from '@electron-forge/maker-rpm';
import { AutoUnpackNativesPlugin } from '@electron-forge/plugin-auto-unpack-natives';
import { WebpackPlugin } from '@electron-forge/plugin-webpack';
import { FusesPlugin } from '@electron-forge/plugin-fuses';
import { FuseV1Options, FuseVersion } from '@electron/fuses';
import { execFile } from 'child_process';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';

import { mainConfig } from './webpack.main.config';
import { rendererConfig } from './webpack.renderer.config';

// Get version for output directory
// eslint-disable-next-line @typescript-eslint/no-var-requires
const packageJson = require('./package.json');
const version = packageJson.version || '0.0.0';
const offlineElectronZipDir = process.env.GREP_ELECTRON_ZIP_DIR || null;
const offlineElectronCacheRoot = process.env.GREP_ELECTRON_CACHE_ROOT || path.join(os.homedir(), 'Library', 'Caches', 'electron');
const skipElectronChecksums = process.env.GREP_SKIP_ELECTRON_CHECKSUMS === '1';
const skipNotarization = process.env.GREP_SKIP_NOTARIZE === '1';

// App identity. AgentRun Desktop is its own app (own bundle id and data
// folder), so it installs beside Build without either touching the other.
const APP_NAME = 'AgentRun Desktop';
const APP_BUNDLE = `${APP_NAME}.app`;

const config: ForgeConfig = {
  // Output to versioned folder
  outDir: `./out/v${version}`,
  packagerConfig: {
    asar: true,
    name: APP_NAME,
    executableName: 'agentrun-desktop',
    appBundleId: 'com.parcha.agentrun-desktop',
    // macOS icon - AgentRun chevron on a dark squircle
    icon: './assets/agentrun-desktop-icon',
    // macOS specific
    darwinDarkModeSupport: true,
    appCategoryType: 'public.app-category.developer-tools',
    // Disable signing during packaging - the postPackage hook copies
    // additional files which would invalidate the signature.
    // For development builds, adhoc signing is sufficient.
    // For distribution, sign manually after postPackage completes.
    osxSign: false as any,
    ...(offlineElectronZipDir ? { electronZipDir: offlineElectronZipDir } : {}),
    ...(skipElectronChecksums ? {
      download: {
        cacheRoot: offlineElectronCacheRoot,
        unsafelyDisableChecksums: true,
      },
    } : {}),
  },
  rebuildConfig: {},
  hooks: {
    postPackage: async (forgeConfig, options) => {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const fs = require('fs-extra');
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const path = require('path');

      for (const outputPath of options.outputPaths) {
        let resourcesPath;
        if (options.platform === 'darwin') {
          resourcesPath = path.join(outputPath, APP_BUNDLE, 'Contents', 'Resources');
        } else {
          resourcesPath = path.join(outputPath, 'resources');
        }

        // Copy to Resources/node_modules (one level up from app.asar)
        const nodeModulesPath = path.join(resourcesPath, 'node_modules');
        await fs.ensureDir(nodeModulesPath);

        // Recursively resolve and copy a package and all its production dependencies
        const copied = new Set<string>();
        const copyWithDeps = async (pkgName: string, parentSourcePath?: string): Promise<void> => {
          if (copied.has(pkgName)) return;

          const packagePathParts = pkgName.startsWith('@') ? pkgName.split('/') : [pkgName];
          const sourceCandidates = [
            ...(parentSourcePath
              ? [path.join(parentSourcePath, 'node_modules', ...packagePathParts)]
              : []),
            path.join(__dirname, 'node_modules', ...packagePathParts),
          ];
          const sourcePath = sourceCandidates.find((candidate: string) => fs.existsSync(candidate));
          const destPath = pkgName.startsWith('@')
            ? path.join(nodeModulesPath, ...pkgName.split('/'))
            : path.join(nodeModulesPath, pkgName);

          if (!sourcePath) {
            console.log(`[Packaging] Warning: ${pkgName} not found in ${sourceCandidates.join(', ')}, skipping`);
            return;
          }

          copied.add(pkgName);
          await fs.ensureDir(path.dirname(destPath));
          await fs.copy(sourcePath, destPath);
          console.log(`[Packaging] Copied ${pkgName}`);

          // Recurse into production dependencies
          const pkgJsonPath = path.join(sourcePath, 'package.json');
          if (fs.existsSync(pkgJsonPath)) {
            const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
            for (const dep of Object.keys(pkgJson.dependencies || {})) {
              await copyWithDeps(dep, sourcePath);
            }
          }
        };

        // Externalized packages (must match webpack.main.config.ts externals)
        const externalPackages = [
          'node-pty',
          '@anthropic-ai/claude-agent-sdk',
          '@anthropic-ai/claude-agent-sdk-darwin-arm64',
          '@anthropic-ai/sdk',
          // Codex is spawned directly; ship its platform binary with the harness.
          '@openai/codex',
          `@openai/codex-${options.platform}-${options.arch}`,
          '@cursor/sdk',
          '@cursor/sdk-darwin-arm64',
          '@flue/runtime',
          'fast-uri',
          'valibot',
          'docx',
          'monaco-editor',
          // Chrome extensions in the in-app browser (chrome-extensions.service).
          // Loaded with the real require and ship their own preload scripts;
          // electron-chrome-extensions carries patches/ (native messaging).
          'electron-chrome-extensions',
          'electron-chrome-web-store',
        ];

        for (const pkg of externalPackages) {
          await copyWithDeps(pkg);
        }

        // Copy bundled QMD (semantic codebase search)
        const platformKey = `${options.platform}-${options.arch}`;
        const qmdSourceDir = path.join(__dirname, 'resources', 'qmd', platformKey);
        const qmdDestDir = path.join(resourcesPath, 'qmd');

        if (fs.existsSync(qmdSourceDir)) {
          await fs.copy(qmdSourceDir, qmdDestDir);
          // Remove Bun cache symlinks and macOS archive artifacts — they break code signing
          for (const junk of ['.bun-cache', '__MACOSX']) {
            const junkPath = path.join(qmdDestDir, junk);
            if (fs.existsSync(junkPath)) {
              await fs.remove(junkPath);
              console.log(`[Packaging] Removed ${junk} from QMD bundle`);
            }
          }
          console.log(`[Packaging] Copied QMD for ${platformKey} to ${qmdDestDir}`);
        } else {
          console.log(`[Packaging] Warning: QMD not found for ${platformKey}. Run 'npx ts-node scripts/setup-qmd.ts ${platformKey}' to set up.`);
        }

        // Bundle the upstream Parable skill and dispatcher. Parable mode refreshes
        // its managed copy in ~/.claude/skills so Claude Code can act as the
        // meta-harness while Build remains the host UI/session runtime.
        const parableSourceDir = path.join(__dirname, 'resources', 'parable');
        const parableDestDir = path.join(resourcesPath, 'parable');
        if (fs.existsSync(parableSourceDir)) {
          await fs.copy(parableSourceDir, parableDestDir);
          console.log(`[Packaging] Copied Parable skill to ${parableDestDir}`);
        } else {
          console.log('[Packaging] Warning: bundled Parable skill not found');
        }

        // Cascade is a separate, single-harness workflow mode. Bundle its
        // upstream playbook and templates without tying it to Parable's cast.
        const cascadeSourceDir = path.join(__dirname, 'resources', 'cascade');
        const cascadeDestDir = path.join(resourcesPath, 'cascade');
        if (fs.existsSync(cascadeSourceDir)) {
          await fs.copy(cascadeSourceDir, cascadeDestDir);
          console.log(`[Packaging] Copied Cascade skill to ${cascadeDestDir}`);
        } else {
          console.log('[Packaging] Warning: bundled Cascade skill not found');
        }

        // Auto Build's lightweight scope gate uses an app-owned skill. Keep it
        // in Resources and inject it into every harness at runtime; do not add
        // it to the host project's or user's skill directories.
        const eightyTwentySourceDir = path.join(__dirname, 'resources', '80-20');
        const eightyTwentyDestDir = path.join(resourcesPath, '80-20');
        if (fs.existsSync(eightyTwentySourceDir)) {
          await fs.copy(eightyTwentySourceDir, eightyTwentyDestDir);
          console.log(`[Packaging] Copied 80/20 skill to ${eightyTwentyDestDir}`);
        } else {
          console.log('[Packaging] Warning: bundled 80/20 skill not found');
        }

        // Every user-facing harness gets the same app-owned, ADHD-friendly
        // response contract. Bundle its source and MIT attribution without
        // writing anything into the user's project or agent skill folders.
        const adhdOutputSourceDir = path.join(__dirname, 'resources', 'i-have-adhd');
        const adhdOutputDestDir = path.join(resourcesPath, 'i-have-adhd');
        if (fs.existsSync(adhdOutputSourceDir)) {
          await fs.copy(adhdOutputSourceDir, adhdOutputDestDir);
          console.log(`[Packaging] Copied ADHD-friendly output skill to ${adhdOutputDestDir}`);
        } else {
          console.log('[Packaging] Warning: bundled ADHD-friendly output skill not found');
        }

        if (options.platform === 'darwin') {
          const appPath = path.join(outputPath, APP_BUNDLE);

          // Sign with Developer ID certificate (after all file copies)
          if (process.env.GREP_SKIP_SIGNING !== '1' && process.env.APPLE_ID && process.env.APPLE_PASSWORD && process.env.APPLE_TEAM_ID) {
            // eslint-disable-next-line @typescript-eslint/no-var-requires
            const { signAsync } = require('@electron/osx-sign');
            // eslint-disable-next-line @typescript-eslint/no-var-requires
            const { notarize } = require('@electron/notarize');

            // Electron Forge can reuse the versioned output directory. Remove
            // any ticket left by an earlier stapling pass before signing. The
            // stapler creates this special file after notarization; sealing a
            // stale copy and then replacing it invalidates the app signature.
            await fs.remove(path.join(appPath, 'Contents', 'CodeResources'));
            const execFileAsync = promisify(execFile);
            const lsregister = '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';
            if (fs.existsSync(lsregister)) {
              // macOS adds protected provenance metadata asynchronously when
              // it first scans a new app. Force that scan before signing; if
              // it happens after signing, every nested Electron signature is
              // reported as modified several seconds later.
              await execFileAsync(lsregister, ['-f', appPath]).catch(() => undefined);
              await new Promise((resolve) => setTimeout(resolve, 10_000));
            }
            console.log('[Packaging] Signing app with Developer ID certificate...');
            const signOptions = {
              app: appPath,
              identity: `Developer ID Application: Ajmal Asver (${process.env.APPLE_TEAM_ID})`,
              platform: 'darwin',
              hardenedRuntime: true,
              entitlements: path.join(__dirname, 'entitlements.plist'),
              'entitlements-inherit': path.join(__dirname, 'entitlements.plist'),
            } as const;
            await signAsync(signOptions);
            await execFileAsync('codesign', ['--verify', '--deep', '--strict', appPath]);
            console.log('[Packaging] App signed with Developer ID');

            if (skipNotarization) {
              console.log('[Packaging] Skipping Apple notarization because GREP_SKIP_NOTARIZE=1');
            } else {
              console.log('[Packaging] Submitting for Apple notarization (this may take several minutes)...');
              await notarize({
                appPath,
                appleId: process.env.APPLE_ID,
                appleIdPassword: process.env.APPLE_PASSWORD,
                teamId: process.env.APPLE_TEAM_ID,
              });
              await execFileAsync('codesign', ['--verify', '--deep', '--strict', appPath]);
              await new Promise((resolve) => setTimeout(resolve, 60_000));
              try {
                await execFileAsync('codesign', ['--verify', '--deep', '--strict', appPath]);
              } catch {
                // macOS can add protected provenance metadata several seconds
                // after the first notarization scan. Sign and notarize that
                // final state once more so the installed app remains valid.
                console.log('[Packaging] macOS updated provenance metadata; signing and notarizing the final bundle state...');
                await fs.remove(path.join(appPath, 'Contents', 'CodeResources'));
                await signAsync(signOptions);
                await execFileAsync('codesign', ['--verify', '--deep', '--strict', appPath]);
                await notarize({
                  appPath,
                  appleId: process.env.APPLE_ID,
                  appleIdPassword: process.env.APPLE_PASSWORD,
                  teamId: process.env.APPLE_TEAM_ID,
                });
                await new Promise((resolve) => setTimeout(resolve, 60_000));
                await execFileAsync('codesign', ['--verify', '--deep', '--strict', appPath]);
              }
              console.log('[Packaging] App notarized and stapled successfully');
            }
          } else {
            // eslint-disable-next-line @typescript-eslint/no-var-requires
            const { execSync } = require('child_process');
            console.log(process.env.GREP_SKIP_SIGNING === '1'
              ? '[Packaging] Developer ID signing disabled — using adhoc signature'
              : '[Packaging] No Apple credentials — falling back to adhoc signature');
            try {
              execSync(`codesign --force --deep --sign - "${appPath}"`, { stdio: 'inherit' });
            } catch (err) {
              console.error('[Packaging] Warning: Failed to sign app:', err);
            }
          }

          if (process.env.GREP_SKIP_INSTALL === '1') {
            console.log('[Packaging] Skipping /Applications install because GREP_SKIP_INSTALL=1');
            continue;
          }

          // Copy to /Applications
          const applicationsPath = `/Applications/${APP_BUNDLE}`;
          console.log(`[Packaging] Copying to ${applicationsPath}...`);
          try {
            await fs.remove(applicationsPath);
            await fs.copy(appPath, applicationsPath);
            const execFileAsync = promisify(execFile);
            await execFileAsync('codesign', ['--verify', '--deep', '--strict', applicationsPath]);
            await new Promise((resolve) => setTimeout(resolve, 60_000));
            await execFileAsync('codesign', ['--verify', '--deep', '--strict', applicationsPath]);
            console.log(`[Packaging] Installed to ${applicationsPath}`);
          } catch (err) {
            console.error('[Packaging] Failed to install a valid /Applications build:', err);
            throw err;
          }
        }
      }
    },
  },
  makers: [
    new MakerSquirrel({}),
    new MakerZIP({}, ['darwin']),
    new MakerDMG({
      format: 'ULFO',
    }),
    new MakerRpm({}),
    new MakerDeb({}),
  ],
  plugins: [
    new AutoUnpackNativesPlugin({}),
    new WebpackPlugin({
      mainConfig,
      port: parseInt(process.env.DEV_WEBPACK_PORT || '3000', 10),
      loggerPort: parseInt(process.env.DEV_WEBPACK_LOGGER_PORT || '9000', 10),
      devServer: {
        port: parseInt(process.env.DEV_WEBPACK_PORT || '3000', 10),
        // Filter out Monaco editor disposal errors from the error overlay
        // These are harmless race conditions in @monaco-editor/react
        client: {
          overlay: {
            runtimeErrors: (error: Error) => {
              const suppressPatterns = [
                'TextModel got disposed before DiffEditorWidget model got reset',
                'no diff result available',
                'Diff editor requires a model',
                'Cannot read properties of disposed',
                'DISPOSED',
              ];
              const errorMessage = error?.message || '';
              return !suppressPatterns.some(pattern => errorMessage.includes(pattern));
            },
          },
        },
      },
      renderer: {
        config: rendererConfig,
        entryPoints: [
          {
            html: './src/renderer/index.html',
            js: './src/renderer/index.tsx',
            name: 'main_window',
            preload: {
              js: './src/main/preload.ts',
            },
          },
        ],
      },
      // Include externalized dependencies in node_modules
      packageSourceMaps: false,
    }),
    // Fuses are used to enable/disable various Electron functionality
    // at package time, before code signing the application
    new FusesPlugin({
      version: FuseVersion.V1,
      [FuseV1Options.RunAsNode]: false,
      // Disable Chromium safe storage for local packaged builds to avoid repeated
      // macOS Keychain/password prompts on launch.
      [FuseV1Options.EnableCookieEncryption]: false,
      [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
      [FuseV1Options.EnableNodeCliInspectArguments]: false,
      [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
      [FuseV1Options.OnlyLoadAppFromAsar]: true,
    }),
  ],
};

export default config;
