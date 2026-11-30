import { describe, expect, it, vi } from 'vitest';
import { canFocusWithoutUserActivation, safeFocus } from './safe-focus.js';

describe('safe-focus', () => {
  it('skips el.focus() when focus-without-user-activation is disallowed and no user activation is active', () => {
    const focus = vi.fn();
    const allowsFeature = vi.fn((feature: string) => feature !== 'focus-without-user-activation');
    const doc = {
      activeElement: null,
      defaultView: { navigator: { userActivation: { isActive: false } } },
      featurePolicy: {
        features: () => ['focus-without-user-activation', 'camera'],
        allowsFeature,
      },
    };

    const focused = safeFocus({ focus, ownerDocument: doc }, { preventScroll: true });

    expect(focused).toBe(false);
    expect(focus).not.toHaveBeenCalled();
    expect(allowsFeature).toHaveBeenCalledWith('focus-without-user-activation');
  });

  it('calls el.focus() when focus-without-user-activation is disallowed but user activation is active', () => {
    const focus = vi.fn();
    const allowsFeature = vi.fn(() => false);
    const doc = {
      activeElement: null,
      defaultView: { navigator: { userActivation: { isActive: true } } },
      featurePolicy: {
        features: () => ['focus-without-user-activation'],
        allowsFeature,
      },
    };

    const focused = safeFocus({ focus, ownerDocument: doc }, { preventScroll: true });

    expect(focused).toBe(true);
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
    expect(allowsFeature).not.toHaveBeenCalled();
  });

  it('calls el.focus() when permissionsPolicy allows focus-without-user-activation', () => {
    const focus = vi.fn();
    const doc = {
      activeElement: null,
      defaultView: { navigator: { userActivation: { isActive: false } } },
      permissionsPolicy: {
        features: () => ['focus-without-user-activation'],
        allowsFeature: () => true,
      },
    };

    const focused = safeFocus({ focus, ownerDocument: doc });

    expect(focused).toBe(true);
    expect(focus).toHaveBeenCalledWith();
  });

  it('does not call allowsFeature if feature list does not include focus-without-user-activation', () => {
    const allowsFeature = vi.fn(() => false);
    const doc = {
      featurePolicy: {
        features: () => ['camera', 'microphone'],
        allowsFeature,
      },
    };

    expect(canFocusWithoutUserActivation(doc)).toBe(true);
    expect(allowsFeature).not.toHaveBeenCalled();
  });

  it('returns true without calling el.focus() if element is already activeElement', () => {
    const focus = vi.fn();
    const el = { focus, ownerDocument: null as unknown as Record<string, unknown> };
    const doc = {
      activeElement: el as unknown as Element,
      featurePolicy: {
        features: () => ['focus-without-user-activation'],
        allowsFeature: () => false,
      },
    };
    el.ownerDocument = doc;

    const focused = safeFocus(el);

    expect(focused).toBe(true);
    expect(focus).not.toHaveBeenCalled();
  });

  it('falls back safely when policy API is missing or throws', () => {
    expect(canFocusWithoutUserActivation(null)).toBe(true);
    expect(
      canFocusWithoutUserActivation({
        featurePolicy: {
          allowsFeature: () => {
            throw new Error('blocked');
          },
        },
      }),
    ).toBe(true);

    const throwingFocus = vi.fn(() => {
      throw new Error('cannot focus');
    });
    expect(safeFocus({ focus: throwingFocus }, undefined, { doc: {} })).toBe(false);
  });
});
