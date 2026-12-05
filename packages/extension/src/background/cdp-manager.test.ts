import { afterEach, describe, expect, it, vi } from 'vitest';
import { CdpManager, type ScreencastFrameEvent } from './cdp-manager.js';

describe('CdpManager screencast support', () => {
  const originalChrome = (globalThis as Record<string, unknown>).chrome;

  afterEach(() => {
    (globalThis as Record<string, unknown>).chrome = originalChrome;
  });

  it('starts screencast, acks frames, protects from idle detach, and stops cleanly', async () => {
    type DebugEventFn = (
      source: { tabId?: number },
      method: string,
      params?: Record<string, unknown>,
    ) => void;
    const listeners: DebugEventFn[] = [];
    const sentCommands: Array<{ tabId?: number; method: string; params?: Record<string, unknown> }> = [];
    const detachSpy = vi.fn(async () => {});

    (globalThis as Record<string, unknown>).chrome = {
      debugger: {
        onEvent: {
          addListener: (fn: DebugEventFn) => {
            listeners.push(fn);
          },
        },
        onDetach: {
          addListener: () => {},
        },
        attach: vi.fn(async () => {}),
        detach: detachSpy,
        sendCommand: vi.fn(
          async (target: { tabId?: number }, method: string, params?: Record<string, unknown>) => {
            sentCommands.push({ tabId: target.tabId, method, params });
            return {};
          },
        ),
      },
    };

    const frames: ScreencastFrameEvent[] = [];
    const manager = new CdpManager({
      onConsole: () => {},
      onNetwork: () => {},
      onDetachChange: () => {},
      onScreencastFrame: (_tabId, frame) => frames.push(frame),
    });
    manager.initListeners();

    const started = await manager.startScreencast(42, {
      format: 'jpeg',
      quality: 80,
      maxWidth: 1280,
      maxHeight: 720,
      everyNthFrame: 2,
    });
    expect(started).toBe(true);
    expect(manager.isScreencasting(42)).toBe(true);

    expect(sentCommands.some((c) => c.method === 'Page.startScreencast' && c.params?.quality === 80)).toBe(
      true,
    );

    // Emit a screencast frame event
    listeners[0]?.({ tabId: 42 }, 'Page.screencastFrame', {
      data: 'QUJD',
      sessionId: 99,
      metadata: { timestamp: 1732780000.5, deviceWidth: 1280, deviceHeight: 720 },
    });

    expect(frames).toHaveLength(1);
    expect(frames[0]?.data).toBe('QUJD');
    expect(frames[0]?.timestamp).toBe(1732780000500);
    expect(frames[0]?.width).toBe(1280);
    expect(frames[0]?.height).toBe(720);
    expect(
      sentCommands.some((c) => c.method === 'Page.screencastFrameAck' && c.params?.sessionId === 99),
    ).toBe(true);

    // Idle detach MUST NOT detach a tab while screencasting
    await manager.detachIdleTabs(-1);
    expect(detachSpy).not.toHaveBeenCalled();

    // Stop screencast and verify idle detach is now permitted
    await manager.stopScreencast(42);
    expect(manager.isScreencasting(42)).toBe(false);
    expect(sentCommands.some((c) => c.method === 'Page.stopScreencast')).toBe(true);

    await manager.detachIdleTabs(-1);
    expect(detachSpy).toHaveBeenCalledTimes(1);
  });

  it('clears device metrics and flushes compositor frame on emulation reset', async () => {
    const sentCommands: Array<{ tabId?: number; method: string; params?: Record<string, unknown> }> = [];

    (globalThis as Record<string, unknown>).chrome = {
      debugger: {
        onEvent: { addListener: () => {} },
        onDetach: { addListener: () => {} },
        attach: vi.fn(async () => {}),
        detach: vi.fn(async () => {}),
        sendCommand: vi.fn(
          async (target: { tabId?: number }, method: string, params?: Record<string, unknown>) => {
            sentCommands.push({ tabId: target.tabId, method, params });
            return {};
          },
        ),
      },
    };

    const manager = new CdpManager({
      onConsole: () => {},
      onNetwork: () => {},
      onDetachChange: () => {},
    });

    const result = await manager.setEmulation(77, { preset: 'reset' });
    expect(result).toEqual({ applied: ['reset'] });

    const methods = sentCommands.map((c) => c.method);
    expect(methods).toContain('Emulation.clearDeviceMetricsOverride');
    expect(methods).toContain('Emulation.setEmulatedMedia');
    expect(methods).toContain('Network.emulateNetworkConditions');
    expect(methods).toContain('Emulation.clearGeolocationOverride');

    const flushCmd = sentCommands.find((c) => c.method === 'Page.captureScreenshot');
    expect(flushCmd).toBeDefined();
    expect(flushCmd?.params).toEqual({
      format: 'jpeg',
      quality: 10,
      clip: { x: 0, y: 0, width: 1, height: 1, scale: 1 },
    });

    const clearIdx = methods.indexOf('Emulation.clearDeviceMetricsOverride');
    const flushIdx = methods.indexOf('Page.captureScreenshot');
    expect(clearIdx).toBeLessThan(flushIdx);
  });
});
