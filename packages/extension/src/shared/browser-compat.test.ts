import { describe, expect, it } from 'vitest';
import { CdpManager } from '../background/cdp-manager.js';
import { detectBrowserDisplayName, detectBrowserKind } from './browser-compat.js';

describe('Firefox & Safari WebExtension Parity (Runtime)', () => {
  it('detects Chrome, Firefox, and Safari from user-agent strings', () => {
    expect(
      detectBrowserKind(
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36',
      ),
    ).toBe('chrome');
    expect(
      detectBrowserKind(
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:136.0) Gecko/20100101 Firefox/136.0',
      ),
    ).toBe('firefox');
    expect(
      detectBrowserKind(
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
      ),
    ).toBe('safari');
    expect(detectBrowserDisplayName('Firefox/136.0')).toBe('Firefox');
  });

  it('degrades CdpManager gracefully when chrome.debugger is unavailable (Firefox/Safari)', async () => {
    const prevChrome = (globalThis as Record<string, unknown>).chrome;
    (globalThis as Record<string, unknown>).chrome = {};
    try {
      const cdp = new CdpManager({
        onConsole: () => {},
        onNetwork: () => {},
        onDetachChange: () => {},
      });
      expect(() => cdp.initListeners()).not.toThrow();
      const attached = await cdp.ensureAttached(42);
      expect(attached).toBe(false);
      expect(cdp.getLastAttachError(42)).toContain('UNSUPPORTED_ON_BROWSER');
    } finally {
      (globalThis as Record<string, unknown>).chrome = prevChrome;
    }
  });
});
