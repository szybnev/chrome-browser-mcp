const FOCUS_WITHOUT_USER_ACTIVATION_FEATURE = 'focus-without-user-activation';

interface PolicyLike {
  allowsFeature?: (feature: string) => boolean;
  features?: () => string[];
}

interface DocumentWithPolicy {
  activeElement?: Element | null;
  defaultView?: {
    navigator?: {
      userActivation?: {
        isActive?: boolean;
      };
    };
  } | null;
  permissionsPolicy?: PolicyLike;
  featurePolicy?: PolicyLike;
}

export interface FocusableElementLike {
  focus: (options?: FocusOptions) => void;
  ownerDocument?: DocumentWithPolicy | null;
}

export interface SafeFocusEnv {
  doc?: DocumentWithPolicy | null;
  userActivationActive?: boolean;
}

/**
 * Checks whether the given document's Permissions Policy allows programmatic
 * `element.focus()` without transient user activation.
 *
 * Calling `el.focus()` when `Permissions-Policy: focus-without-user-activation=()`
 * is active (for example on Cloudflare Dashboard worker editors or sandboxed
 * iframes) does not throw in JS, but Blink logs a Permissions Policy violation
 * error that Chrome records in `chrome://extensions -> Errors`.
 */
export function canFocusWithoutUserActivation(doc: DocumentWithPolicy | null | undefined): boolean {
  if (!doc) return true;
  try {
    const policy = doc.permissionsPolicy ?? doc.featurePolicy;
    if (!policy || typeof policy.allowsFeature !== 'function') {
      return true;
    }
    if (typeof policy.features === 'function') {
      const supported = policy.features();
      if (Array.isArray(supported) && !supported.includes(FOCUS_WITHOUT_USER_ACTIVATION_FEATURE)) {
        return true;
      }
    }
    return policy.allowsFeature(FOCUS_WITHOUT_USER_ACTIVATION_FEATURE) !== false;
  } catch {
    return true;
  }
}

/**
 * Focuses an element only when permitted by the document's Permissions Policy
 * (or when transient user activation is active), avoiding Chrome extension
 * `Permissions policy violation: focus-without-user-activation` errors.
 *
 * Returns `true` if the element is already focused or `.focus()` was invoked,
 * and `false` if focus was skipped or failed.
 */
export function safeFocus(el: FocusableElementLike, options?: FocusOptions, env?: SafeFocusEnv): boolean {
  const doc =
    env?.doc ??
    el.ownerDocument ??
    (typeof document !== 'undefined' ? (document as unknown as DocumentWithPolicy) : null);

  if (doc && doc.activeElement === (el as unknown as Element)) {
    return true;
  }

  const hasUserActivation =
    env?.userActivationActive ??
    doc?.defaultView?.navigator?.userActivation?.isActive ??
    (typeof navigator !== 'undefined'
      ? (navigator as Navigator & { userActivation?: { isActive?: boolean } }).userActivation?.isActive
      : false) ??
    false;

  if (!hasUserActivation && !canFocusWithoutUserActivation(doc)) {
    return false;
  }

  try {
    if (options !== undefined) {
      el.focus(options);
    } else {
      el.focus();
    }
    return true;
  } catch {
    return false;
  }
}
