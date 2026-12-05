export interface PaintFrameEnv {
  hidden?: boolean;
  requestAnimationFrame?: (cb: () => void) => number;
  cancelAnimationFrame?: (id: number) => void;
  setTimeout?: (cb: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeout?: (id: ReturnType<typeof setTimeout>) => void;
}

/**
 * Waits for the next compositor frame on visible documents, or falls back to a
 * bounded timeout when `document.hidden` is true or `requestAnimationFrame` is
 * throttled (for example in background or occluded Chrome tabs).
 */
export function waitForPaintFrame(
  fallbackMs = 80,
  hiddenFallbackMs = 16,
  env?: PaintFrameEnv,
): Promise<void> {
  const hidden = env?.hidden ?? (typeof document !== 'undefined' ? document.hidden : false);
  const scheduleTimeout = env?.setTimeout ?? globalThis.setTimeout.bind(globalThis);
  const cancelTimeout = env?.clearTimeout ?? globalThis.clearTimeout.bind(globalThis);
  const raf =
    env?.requestAnimationFrame ??
    (typeof globalThis.requestAnimationFrame === 'function'
      ? globalThis.requestAnimationFrame.bind(globalThis)
      : undefined);
  const cancelRaf =
    env?.cancelAnimationFrame ??
    (typeof globalThis.cancelAnimationFrame === 'function'
      ? globalThis.cancelAnimationFrame.bind(globalThis)
      : undefined);

  if (hidden || !raf) {
    if (hiddenFallbackMs <= 0) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      scheduleTimeout(resolve, hiddenFallbackMs);
    });
  }

  return new Promise<void>((resolve) => {
    let settled = false;
    let rafId: number | undefined;
    let timerId: ReturnType<typeof setTimeout> | undefined;

    const finish = (source: 'raf' | 'timer') => {
      if (settled) return;
      settled = true;
      if (source === 'raf' && timerId !== undefined) cancelTimeout(timerId);
      if (source === 'timer' && rafId !== undefined && cancelRaf) cancelRaf(rafId);
      resolve();
    };

    timerId = scheduleTimeout(() => finish('timer'), fallbackMs);
    rafId = raf(() => finish('raf'));
  });
}
