import { describe, expect, it, vi } from 'vitest';
import { waitForPaintFrame } from './paint-frame.js';

describe('waitForPaintFrame', () => {
  it('skips requestAnimationFrame when document is hidden', async () => {
    const raf = vi.fn(() => 1);
    const setTimeoutSpy = vi.fn((cb: () => void) => {
      cb();
      return 1 as unknown as ReturnType<typeof setTimeout>;
    });

    await waitForPaintFrame(80, 16, {
      hidden: true,
      requestAnimationFrame: raf,
      setTimeout: setTimeoutSpy,
    });

    expect(raf).not.toHaveBeenCalled();
    expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), 16);
  });

  it('resolves immediately when document is hidden and hiddenFallbackMs is 0', async () => {
    const raf = vi.fn(() => 1);
    const setTimeoutSpy = vi.fn(() => 1 as unknown as ReturnType<typeof setTimeout>);

    await waitForPaintFrame(80, 0, {
      hidden: true,
      requestAnimationFrame: raf,
      setTimeout: setTimeoutSpy,
    });

    expect(raf).not.toHaveBeenCalled();
    expect(setTimeoutSpy).not.toHaveBeenCalled();
  });

  it('uses requestAnimationFrame on visible tabs and cancels the fallback timer', async () => {
    const clearTimeoutSpy = vi.fn();
    const cancelRafSpy = vi.fn();
    const setTimeoutSpy = vi.fn(() => 42 as unknown as ReturnType<typeof setTimeout>);
    const rafSpy = vi.fn((cb: () => void) => {
      cb();
      return 7;
    });

    await waitForPaintFrame(80, 16, {
      hidden: false,
      requestAnimationFrame: rafSpy,
      cancelAnimationFrame: cancelRafSpy,
      setTimeout: setTimeoutSpy,
      clearTimeout: clearTimeoutSpy,
    });

    expect(rafSpy).toHaveBeenCalledTimes(1);
    expect(clearTimeoutSpy).toHaveBeenCalledWith(42);
    expect(cancelRafSpy).not.toHaveBeenCalled();
  });

  it('falls back to timeout and cancels stalled requestAnimationFrame on visible occluded tabs', async () => {
    const clearTimeoutSpy = vi.fn();
    const cancelRafSpy = vi.fn();
    let timerCb: (() => void) | undefined;
    const setTimeoutSpy = vi.fn((cb: () => void) => {
      timerCb = cb;
      return 99 as unknown as ReturnType<typeof setTimeout>;
    });
    const rafSpy = vi.fn(() => 13);

    const pending = waitForPaintFrame(80, 16, {
      hidden: false,
      requestAnimationFrame: rafSpy,
      cancelAnimationFrame: cancelRafSpy,
      setTimeout: setTimeoutSpy,
      clearTimeout: clearTimeoutSpy,
    });

    expect(rafSpy).toHaveBeenCalledTimes(1);
    timerCb?.();
    await pending;

    expect(cancelRafSpy).toHaveBeenCalledWith(13);
    expect(clearTimeoutSpy).not.toHaveBeenCalled();
  });
});
