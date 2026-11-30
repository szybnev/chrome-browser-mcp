#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';

const rootDir = resolve(import.meta.dirname, '..');
const safariDistDir = resolve(rootDir, 'packages/extension/dist-safari');
const releaseDir = resolve(rootDir, 'release');
const stagedDir = resolve(releaseDir, 'chrome-browser-mcp-safari');
const xcodeDir = resolve(releaseDir, 'safari-xcode');
const noXcode = process.argv.includes('--no-xcode');

if (!existsSync(safariDistDir)) {
  console.error(
    '[pack-safari] packages/extension/dist-safari not found. Run `pnpm build:extension:all` first.',
  );
  process.exit(1);
}

const manifest = JSON.parse(readFileSync(resolve(safariDistDir, 'manifest.json'), 'utf8'));
mkdirSync(releaseDir, { recursive: true });
rmSync(stagedDir, { recursive: true, force: true });
cpSync(safariDistDir, stagedDir, { recursive: true });
console.log(`[pack-safari] Staged Safari WebExtension v${manifest.version} -> ${stagedDir}`);

if (noXcode || process.platform !== 'darwin') {
  console.log(
    '[pack-safari] Skipping Xcode conversion (--no-xcode or non-macOS host). On macOS with Xcode, run without --no-xcode.',
  );
  process.exit(0);
}

try {
  execFileSync('xcrun', ['--find', 'safari-web-extension-converter'], { stdio: 'ignore' });
} catch {
  console.log(
    '[pack-safari] Xcode safari-web-extension-converter not found; staged WebExtension directory is ready at release/chrome-browser-mcp-safari.',
  );
  process.exit(0);
}

rmSync(xcodeDir, { recursive: true, force: true });
execFileSync(
  'xcrun',
  [
    'safari-web-extension-converter',
    stagedDir,
    '--project-location',
    xcodeDir,
    '--app-name',
    'Chrome Browser MCP for Safari',
    '--bundle-identifier',
    'dev.szybnev.chrome-browser-mcp.safari',
    '--macos-only',
    '--no-open',
    '--no-prompt',
    '--force',
  ],
  { stdio: 'inherit' },
);
console.log(`[pack-safari] Generated Xcode Safari WebExtension project -> ${xcodeDir}`);
