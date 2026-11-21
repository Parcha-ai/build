import * as path from 'path';

/** Native layouts from the Codex CLI launcher; retain GNU paths for older installs. */
export function codexBinaryCandidates(platform: string, arch: string, nodeModulesRoots: string[]): string[] {
  const targets: Record<string, string[]> = {
    'darwin-arm64': ['aarch64-apple-darwin'],
    'darwin-x64': ['x86_64-apple-darwin'],
    'linux-arm64': ['aarch64-unknown-linux-musl', 'aarch64-unknown-linux-gnu'],
    'linux-x64': ['x86_64-unknown-linux-musl', 'x86_64-unknown-linux-gnu'],
    'win32-arm64': ['aarch64-pc-windows-msvc'],
    'win32-x64': ['x86_64-pc-windows-msvc'],
  };
  const triples = targets[`${platform}-${arch}`] || [];
  const packageName = `codex-${platform}-${arch}`;
  const binaryName = platform === 'win32' ? 'codex.exe' : 'codex';
  return nodeModulesRoots.flatMap((root) => {
    const bases = [
      path.join(root, '@openai', packageName),
      path.join(root, '@openai', 'codex', 'node_modules', '@openai', packageName),
    ];
    return bases.flatMap((base) => triples.flatMap((triple) => [
      path.join(base, 'vendor', triple, 'bin', binaryName),
      path.join(base, 'vendor', triple, 'codex', binaryName),
    ]));
  });
}
