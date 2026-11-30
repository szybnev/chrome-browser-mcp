#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { resolve } from 'node:path';

const rootDir = resolve(import.meta.dirname, '..');
const firefoxDistDir = resolve(rootDir, 'packages/extension/dist-firefox');
const releaseDir = resolve(rootDir, 'release');
const zipPath = resolve(releaseDir, 'chrome-browser-mcp-firefox.zip');

if (!existsSync(firefoxDistDir)) {
  console.error(
    '[pack-firefox] packages/extension/dist-firefox not found. Run `pnpm build:extension:all` first.',
  );
  process.exit(1);
}

const manifest = JSON.parse(readFileSync(resolve(firefoxDistDir, 'manifest.json'), 'utf8'));
if (!manifest.browser_specific_settings?.gecko?.id) {
  console.error('[pack-firefox] Invalid Firefox manifest: missing browser_specific_settings.gecko.id');
  process.exit(1);
}

mkdirSync(releaseDir, { recursive: true });
rmSync(zipPath, { force: true });

execFileSync('zip', ['-r', '-q', zipPath, '.'], { cwd: firefoxDistDir, stdio: 'inherit' });
const sizeKb = (statSync(zipPath).size / 1024).toFixed(1);
console.log(`[pack-firefox] Packaged Firefox WebExtension v${manifest.version} -> ${zipPath} (${sizeKb} KB)`);
