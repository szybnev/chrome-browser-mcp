import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { transformManifest } from '../packages/extension/scripts/generate-manifest.mjs';

describe('Multi-Browser WebExtension Manifest Parity', () => {
  const chromeManifest = JSON.parse(
    readFileSync(resolve(import.meta.dirname, '../packages/extension/manifest.json'), 'utf8'),
  ) as Record<string, unknown>;

  it('transforms Chrome MV3 manifest into valid Firefox and Safari manifests without mutating Chrome', () => {
    const firefox = transformManifest(chromeManifest, 'firefox');
    expect(firefox.manifest_version).toBe(3);
    expect(firefox.side_panel).toBeUndefined();
    expect(firefox.sidebar_action?.default_panel).toBe('sidepanel.html');
    expect(firefox.background?.scripts).toEqual(['service-worker.js']);
    expect(firefox.browser_specific_settings?.gecko?.id).toBe('chrome-browser-mcp@szybnev.dev');
    expect(firefox.permissions).not.toContain('debugger');
    expect(firefox.permissions).not.toContain('sidePanel');
    expect(firefox.permissions).toContain('tabs');

    const safari = transformManifest(chromeManifest, 'safari');
    expect(safari.manifest_version).toBe(3);
    expect(safari.side_panel).toBeUndefined();
    expect(safari.action?.default_popup).toBe('sidepanel.html');
    expect(safari.background?.persistent).toBe(false);
    expect(safari.permissions).not.toContain('debugger');
    expect(safari.permissions).not.toContain('sidePanel');
    expect(safari.permissions).not.toContain('tabGroups');
    expect(safari.permissions).toContain('scripting');

    // Original Chrome manifest remains untouched
    expect(chromeManifest.side_panel).toBeDefined();
    expect(chromeManifest.permissions).toContain('debugger');
  });
});
