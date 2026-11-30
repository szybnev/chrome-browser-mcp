import { copyFileSync, cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { build } from 'vite';
import { transformManifest } from './generate-manifest.mjs';

const pkgDir = resolve(import.meta.dirname, '..');
process.chdir(pkgDir);
const distDir = resolve(pkgDir, 'dist');
const manifestPath = resolve(pkgDir, 'manifest.json');

const targetArg = process.argv.find((a) => a.startsWith('--target='))?.split('=')[1] ?? 'chrome';
const targets = targetArg === 'all' ? ['chrome', 'firefox', 'safari'] : targetArg.split(',').filter(Boolean);

rmSync(distDir, { recursive: true, force: true });
mkdirSync(distDir, { recursive: true });

const started = performance.now();
await Promise.all([
  build({ configFile: resolve(pkgDir, 'vite.config.ts'), logLevel: 'warn' }),
  build({ configFile: resolve(pkgDir, 'vite.content.config.ts'), logLevel: 'warn' }),
  build({ configFile: resolve(pkgDir, 'vite.sw.config.ts'), logLevel: 'warn' }),
]);
copyFileSync(manifestPath, resolve(distDir, 'manifest.json'));

const chromeManifest = JSON.parse(readFileSync(manifestPath, 'utf8'));

for (const target of targets) {
  if (target === 'chrome') continue;
  const targetDir = resolve(pkgDir, `dist-${target}`);
  rmSync(targetDir, { recursive: true, force: true });
  cpSync(distDir, targetDir, { recursive: true });
  const targetManifest = transformManifest(chromeManifest, target);
  writeFileSync(resolve(targetDir, 'manifest.json'), `${JSON.stringify(targetManifest, null, 2)}\n`, 'utf8');
}

console.log(
  `Built extension [${targets.join(', ')}] (single-process 3x parallel Rolldown) in ${Math.round(performance.now() - started)}ms`,
);
