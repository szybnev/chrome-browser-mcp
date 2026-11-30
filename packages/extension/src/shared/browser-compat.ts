import type { BrowserCapabilities } from '@chrome-browser-mcp/protocol';

interface FirefoxSidebarAction {
  open?: () => Promise<void> | void;
}

interface GlobalWithBrowser {
  browser?: {
    sidebarAction?: FirefoxSidebarAction;
    runtime?: { getBrowserInfo?: () => Promise<{ name?: string }> };
  };
  chrome?: typeof chrome;
}

export function isDebuggerSupported(): boolean {
  return (
    typeof chrome !== 'undefined' &&
    typeof chrome.debugger !== 'undefined' &&
    typeof chrome.debugger.attach === 'function'
  );
}

export function isTabGroupsSupported(): boolean {
  return (
    typeof chrome !== 'undefined' &&
    typeof chrome.tabGroups !== 'undefined' &&
    typeof chrome.tabGroups.query === 'function' &&
    typeof chrome.tabs?.group === 'function'
  );
}

export function isSidePanelSupported(): boolean {
  return (
    typeof chrome !== 'undefined' &&
    typeof chrome.sidePanel !== 'undefined' &&
    typeof chrome.sidePanel.open === 'function'
  );
}

export function isSidebarActionSupported(): boolean {
  const g = globalThis as unknown as GlobalWithBrowser;
  return typeof g.browser?.sidebarAction?.open === 'function';
}

export function detectBrowserKind(
  ua = typeof navigator !== 'undefined' ? navigator.userAgent : '',
): 'chrome' | 'firefox' | 'safari' {
  const lower = ua.toLowerCase();
  if (lower.includes('firefox') || isSidebarActionSupported()) {
    return 'firefox';
  }
  if (
    lower.includes('safari') &&
    !lower.includes('chrome') &&
    !lower.includes('chromium') &&
    !lower.includes('edg') &&
    !lower.includes('opr')
  ) {
    return 'safari';
  }
  return 'chrome';
}

export function detectBrowserDisplayName(ua?: string): 'Chrome' | 'Firefox' | 'Safari' {
  const kind = detectBrowserKind(ua);
  if (kind === 'firefox') return 'Firefox';
  if (kind === 'safari') return 'Safari';
  return 'Chrome';
}

export function detectBrowserCapabilities(ua?: string): BrowserCapabilities {
  return {
    browser: detectBrowserKind(ua),
    debugger: isDebuggerSupported(),
    tabGroups: isTabGroupsSupported(),
    sidePanel: isSidePanelSupported(),
    sidebarAction: isSidebarActionSupported(),
    downloads: typeof chrome !== 'undefined' && typeof chrome.downloads?.search === 'function',
    nativeMessaging: typeof chrome !== 'undefined' && typeof chrome.runtime?.connectNative === 'function',
  };
}

export async function configureActionClickBehavior(): Promise<void> {
  if (isSidePanelSupported() && typeof chrome.sidePanel.setPanelBehavior === 'function') {
    try {
      await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
    } catch {
      // Fallback handled by chrome.action.onClicked
    }
  }
}

export async function openControlHud(windowId?: number): Promise<void> {
  if (isSidePanelSupported() && windowId !== undefined) {
    await chrome.sidePanel.open({ windowId });
    return;
  }
  const g = globalThis as unknown as GlobalWithBrowser;
  if (typeof g.browser?.sidebarAction?.open === 'function') {
    await g.browser.sidebarAction.open();
    return;
  }
  // Safari & fallback: open standalone Control HUD popup window
  if (typeof chrome !== 'undefined' && typeof chrome.windows?.create === 'function') {
    await chrome.windows.create({
      url: chrome.runtime.getURL('sidepanel.html'),
      type: 'popup',
      width: 420,
      height: 760,
    });
  }
}
