import {
  createHash,
  createPrivateKey,
  createPublicKey,
  sign as cryptoSign,
  verify as cryptoVerify,
  generateKeyPairSync,
} from 'node:crypto';
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type ActivePolicyBundleStatus,
  type PolicyBundlePayload,
  PolicyBundlePayloadSchema,
  type SecurityPolicy,
  SecurityPolicySchema,
  type SignedPolicyBundle,
  SignedPolicyBundleSchema,
  type TrustedSigner,
  TrustedSignerSchema,
} from '@chrome-browser-mcp/protocol';
import { z } from 'zod';

const TRUSTED_SIGNERS_FILE = 'trusted-signers.json';
const ACTIVE_POLICY_BUNDLE_FILE = 'policy-bundle.json';

function secureWriteJson(filePath: string, data: unknown): void {
  writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  try {
    chmodSync(filePath, 0o600);
  } catch {
    // Ignore on platforms where chmod is unsupported
  }
}

/**
 * Deterministic canonical JSON serialization (recursive UTF-16 key sort, no whitespace).
 * Prevents signature forgery via JSON key reordering or whitespace manipulation.
 */
export function canonicalizeJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJson(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalizeJson(obj[k])}`).join(',')}}`;
}

export function computeKeyId(publicKeyPem: string): string {
  const keyObj = createPublicKey(publicKeyPem);
  const der = keyObj.export({ type: 'spki', format: 'der' });
  return createHash('sha256').update(der).digest('hex').slice(0, 16);
}

export function generatePolicySigningKeyPair(): {
  keyId: string;
  publicKeyPem: string;
  privateKeyPem: string;
} {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const keyId = computeKeyId(publicKeyPem);
  return { keyId, publicKeyPem, privateKeyPem };
}

export function signPolicyBundle(
  payloadInput: PolicyBundlePayload,
  privateKeyPem: string,
  explicitKeyId?: string,
): SignedPolicyBundle {
  const payload = PolicyBundlePayloadSchema.parse(payloadInput);
  const privKey = createPrivateKey(privateKeyPem);
  const derivedPubPem = createPublicKey(privKey).export({ type: 'spki', format: 'pem' }).toString();
  const keyId = explicitKeyId || computeKeyId(derivedPubPem);
  const canonical = canonicalizeJson(payload);
  const sig = cryptoSign(null, Buffer.from(canonical, 'utf8'), privKey);
  return SignedPolicyBundleSchema.parse({
    payload,
    signature: {
      algorithm: 'ed25519',
      keyId,
      sigBase64: sig.toString('base64'),
    },
  });
}

export interface PolicyVerificationResult {
  valid: boolean;
  bundle?: SignedPolicyBundle;
  signer?: TrustedSigner;
  error?: string;
}

export function verifyPolicyBundle(
  rawBundle: unknown,
  trustedSigners: TrustedSigner[],
  currentBundle?: SignedPolicyBundle | null,
  nowMs = Date.now(),
): PolicyVerificationResult {
  const parsed = SignedPolicyBundleSchema.safeParse(rawBundle);
  if (!parsed.success) {
    return { valid: false, error: `Invalid policy bundle schema: ${parsed.error.issues[0]?.message}` };
  }
  const bundle = parsed.data;

  const signer = trustedSigners.find((s) => s.keyId === bundle.signature.keyId);
  if (!signer) {
    return {
      valid: false,
      error: `Untrusted signer keyId "${bundle.signature.keyId}". Add the team public key via "policy trust-key" first.`,
    };
  }

  // Verify keyId matches the stored public key to prevent keyId spoofing
  try {
    const computedId = computeKeyId(signer.publicKeyPem);
    if (computedId !== signer.keyId) {
      return { valid: false, error: `Trusted signer keyId mismatch for "${signer.label}".` };
    }
    const pubKey = createPublicKey(signer.publicKeyPem);
    const canonical = canonicalizeJson(bundle.payload);
    const sigBuf = Buffer.from(bundle.signature.sigBase64, 'base64');
    const ok = cryptoVerify(null, Buffer.from(canonical, 'utf8'), pubKey, sigBuf);
    if (!ok) {
      return { valid: false, error: 'Ed25519 signature verification failed (bundle may be tampered).' };
    }
  } catch (err) {
    return {
      valid: false,
      error: `Signature verification error: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (bundle.payload.expiresAt) {
    const expMs = Date.parse(bundle.payload.expiresAt);
    if (Number.isNaN(expMs) || expMs <= nowMs) {
      return {
        valid: false,
        error: `Policy bundle "${bundle.payload.bundleId}" expired at ${bundle.payload.expiresAt}.`,
      };
    }
  }

  if (
    currentBundle &&
    currentBundle.payload.bundleId === bundle.payload.bundleId &&
    bundle.payload.bundleVersion < currentBundle.payload.bundleVersion
  ) {
    return {
      valid: false,
      error: `Anti-rollback rejected: incoming bundleVersion ${bundle.payload.bundleVersion} < active ${currentBundle.payload.bundleVersion}.`,
    };
  }

  return { valid: true, bundle, signer };
}

function dedupeStrings(items: string[]): string[] {
  return [...new Set(items)];
}

export function applyPolicyBundle(
  localPolicy: SecurityPolicy,
  bundle: SignedPolicyBundle | null,
): { policy: SecurityPolicy; lockedFields: string[] } {
  const base = SecurityPolicySchema.parse(localPolicy);
  if (!bundle) {
    return { policy: base, lockedFields: [] };
  }

  const team = bundle.payload.policy;
  const mode = bundle.payload.enforcement;

  if (mode === 'defaults') {
    return {
      policy: SecurityPolicySchema.parse({ ...team, ...base }),
      lockedFields: [],
    };
  }

  if (mode === 'locked') {
    const merged = SecurityPolicySchema.parse({ ...base, ...team });
    const lockedFields = Object.keys(team).filter((k) => team[k as keyof typeof team] !== undefined);
    return { policy: merged, lockedFields };
  }

  // merge-strict: local can add restrictions, never weaken team protections
  const lockedFields: string[] = [];
  const next: SecurityPolicy = { ...base };

  if (team.scopeMode === 'agent-group') {
    next.scopeMode = 'agent-group';
    lockedFields.push('scopeMode');
  }
  if (team.blockedDomains && team.blockedDomains.length > 0) {
    next.blockedDomains = dedupeStrings([...team.blockedDomains, ...base.blockedDomains]);
    lockedFields.push('blockedDomains');
  }
  if (team.readOnlyDomains && team.readOnlyDomains.length > 0) {
    next.readOnlyDomains = dedupeStrings([...team.readOnlyDomains, ...base.readOnlyDomains]);
    lockedFields.push('readOnlyDomains');
  }
  if (team.allowedDomains && team.allowedDomains.length > 0) {
    // Allowlist restriction: keep only entries allowed by team if local had a broader list
    next.allowedDomains = dedupeStrings(team.allowedDomains);
    lockedFields.push('allowedDomains');
  }
  if (team.requireApprovalForEval === true) {
    next.requireApprovalForEval = true;
    lockedFields.push('requireApprovalForEval');
  }
  if (team.requireApprovalForPasswords === true) {
    next.requireApprovalForPasswords = true;
    lockedFields.push('requireApprovalForPasswords');
  }
  if (team.requireApprovalForPayments === true) {
    next.requireApprovalForPayments = true;
    lockedFields.push('requireApprovalForPayments');
  }
  if (team.requireApprovalForUploads === true) {
    next.requireApprovalForUploads = true;
    lockedFields.push('requireApprovalForUploads');
  }
  if (team.promptInjectionShield === true) {
    next.promptInjectionShield = true;
    lockedFields.push('promptInjectionShield');
  }
  if (team.cdpProxyEnabled === false) {
    next.cdpProxyEnabled = false;
    lockedFields.push('cdpProxyEnabled');
  }
  if (team.dialogPolicy === 'approval') {
    next.dialogPolicy = 'approval';
    lockedFields.push('dialogPolicy');
  }
  if (team.uploadAllowedDirs && team.uploadAllowedDirs.length > 0) {
    next.uploadAllowedDirs = dedupeStrings(team.uploadAllowedDirs);
    lockedFields.push('uploadAllowedDirs');
  }

  return { policy: SecurityPolicySchema.parse(next), lockedFields };
}

export function buildPolicyBundleStatus(
  bundle: SignedPolicyBundle,
  lockedFields: string[],
  verifiedAt = Date.now(),
): ActivePolicyBundleStatus {
  return {
    bundleId: bundle.payload.bundleId,
    bundleVersion: bundle.payload.bundleVersion,
    teamName: bundle.payload.teamName,
    enforcement: bundle.payload.enforcement,
    keyId: bundle.signature.keyId,
    verifiedAt,
    expiresAt: bundle.payload.expiresAt,
    lockedFields,
  };
}

export function loadTrustedSigners(dataDir: string): TrustedSigner[] {
  const file = join(dataDir, TRUSTED_SIGNERS_FILE);
  if (!existsSync(file)) return [];
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    return z.array(TrustedSignerSchema).parse(raw);
  } catch {
    return [];
  }
}

export function saveTrustedSigners(dataDir: string, signers: TrustedSigner[]): void {
  secureWriteJson(join(dataDir, TRUSTED_SIGNERS_FILE), signers);
}

export function loadActivePolicyBundle(dataDir: string): SignedPolicyBundle | null {
  const file = join(dataDir, ACTIVE_POLICY_BUNDLE_FILE);
  if (!existsSync(file)) return null;
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    return SignedPolicyBundleSchema.parse(raw);
  } catch {
    return null;
  }
}

export function saveActivePolicyBundle(dataDir: string, bundle: SignedPolicyBundle): void {
  secureWriteJson(join(dataDir, ACTIVE_POLICY_BUNDLE_FILE), bundle);
}

export function clearActivePolicyBundle(dataDir: string): void {
  const file = join(dataDir, ACTIVE_POLICY_BUNDLE_FILE);
  if (existsSync(file)) {
    rmSync(file, { force: true });
  }
}
