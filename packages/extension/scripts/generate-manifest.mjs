/**
 * Generates target-specific WebExtension manifests from the Chrome MV3 source manifest.
 * Chrome manifest.json remains untouched (preserving Chrome Web Store permission parity).
 *
 * @param {Record<string, any>} chromeManifest
 * @param {'chrome' | 'firefox' | 'safari'} target
 * @returns {Record<string, any>}
 */
export function transformManifest(chromeManifest, target) {
  const base = structuredClone(chromeManifest);

  if (target === 'chrome') {
    return base;
  }

  if (target === 'firefox') {
    const { side_panel: _sidePanel, ...rest } = base;
    const permissions = (base.permissions ?? []).filter((p) => p !== 'sidePanel' && p !== 'debugger');
    return {
      ...rest,
      permissions,
      background: {
        scripts: ['service-worker.js'],
        type: 'module',
      },
      sidebar_action: {
        default_title: 'Chrome Browser MCP Control HUD',
        default_panel: 'sidepanel.html',
        default_icon: base.icons,
      },
      browser_specific_settings: {
        gecko: {
          id: 'chrome-browser-mcp@szybnev.dev',
          strict_min_version: '128.0',
        },
      },
    };
  }

  if (target === 'safari') {
    const { side_panel: _sidePanel, ...rest } = base;
    const permissions = (base.permissions ?? []).filter(
      (p) => p !== 'sidePanel' && p !== 'tabGroups' && p !== 'debugger',
    );
    return {
      ...rest,
      permissions,
      action: {
        ...(base.action ?? {}),
        default_popup: 'sidepanel.html',
      },
      background: {
        service_worker: 'service-worker.js',
        type: 'module',
        persistent: false,
      },
    };
  }

  throw new Error(`Unsupported extension manifest target: "${target}"`);
}
