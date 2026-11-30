import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SecurityPolicySchema } from '@chrome-browser-mcp/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { BrowserBrokerHub } from './hub.js';
import {
  applyPolicyBundle,
  canonicalizeJson,
  generatePolicySigningKeyPair,
  saveTrustedSigners,
  signPolicyBundle,
  verifyPolicyBundle,
} from './policy-bundle.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cbmcp-policy-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Team-Shareable Signed Security Policy Bundles (Ed25519)', () => {
  it('canonicalizes JSON deterministically regardless of key order', () => {
    const a = canonicalizeJson({ b: 1, a: { y: true, x: [3, 2] } });
    const b = canonicalizeJson({ a: { x: [3, 2], y: true }, b: 1 });
    expect(a).toBe(b);
  });

  it('signs, verifies, and rejects tampered, untrusted, expired, or rolled-back bundles', () => {
    const kp = generatePolicySigningKeyPair();
    const otherKp = generatePolicySigningKeyPair();
    const trustedSigners = [
      { keyId: kp.keyId, label: 'SecOps', publicKeyPem: kp.publicKeyPem, addedAt: Date.now() },
    ];

    const v2 = signPolicyBundle(
      {
        schemaVersion: 1,
        bundleId: 'acme-corp',
        bundleVersion: 2,
        teamName: 'Acme SecOps',
        issuedAt: '2026-11-30T00:00:00Z',
        expiresAt: '2099-01-01T00:00:00Z',
        enforcement: 'merge-strict',
        policy: {
          blockedDomains: ['*.internal-hr.acme.com'],
          readOnlyDomains: ['prod.acme.com'],
          requireApprovalForEval: true,
          promptInjectionShield: true,
        },
      },
      kp.privateKeyPem,
    );

    const ok = verifyPolicyBundle(v2, trustedSigners);
    expect(ok.valid).toBe(true);
    expect(ok.signer?.label).toBe('SecOps');

    // Tampered payload must fail
    const tampered = {
      ...v2,
      payload: { ...v2.payload, teamName: 'Evil Corp' },
    };
    expect(verifyPolicyBundle(tampered, trustedSigners).valid).toBe(false);

    // Untrusted signer must fail
    const untrusted = signPolicyBundle(v2.payload, otherKp.privateKeyPem);
    expect(verifyPolicyBundle(untrusted, trustedSigners).valid).toBe(false);

    // Expired bundle must fail
    const expired = signPolicyBundle({ ...v2.payload, expiresAt: '2020-01-01T00:00:00Z' }, kp.privateKeyPem);
    const expCheck = verifyPolicyBundle(expired, trustedSigners);
    expect(expCheck.valid).toBe(false);
    expect(expCheck.error).toContain('expired');

    // Anti-rollback: v1 after v2 must fail
    const v1 = signPolicyBundle({ ...v2.payload, bundleVersion: 1 }, kp.privateKeyPem);
    const rollbackCheck = verifyPolicyBundle(v1, trustedSigners, v2);
    expect(rollbackCheck.valid).toBe(false);
    expect(rollbackCheck.error).toContain('Anti-rollback');
  });

  it('enforces defaults, merge-strict, and locked modes and prevents weakening via hub.updatePolicy', async () => {
    const kp = generatePolicySigningKeyPair();
    const baseLocal = SecurityPolicySchema.parse({
      scopeMode: 'all-tabs',
      blockedDomains: ['custom.local'],
      requireApprovalForEval: false,
      cdpProxyEnabled: true,
    });

    const strictBundle = signPolicyBundle(
      {
        schemaVersion: 1,
        bundleId: 'corp-strict',
        bundleVersion: 1,
        teamName: 'Corp Sec',
        issuedAt: new Date().toISOString(),
        enforcement: 'merge-strict',
        policy: {
          scopeMode: 'agent-group',
          blockedDomains: ['*.vault.corp'],
          readOnlyDomains: ['github.com'],
          requireApprovalForEval: true,
          cdpProxyEnabled: false,
        },
      },
      kp.privateKeyPem,
    );

    const strictApplied = applyPolicyBundle(baseLocal, strictBundle);
    expect(strictApplied.policy.scopeMode).toBe('agent-group');
    expect(strictApplied.policy.blockedDomains).toContain('*.vault.corp');
    expect(strictApplied.policy.blockedDomains).toContain('custom.local');
    expect(strictApplied.policy.requireApprovalForEval).toBe(true);
    expect(strictApplied.policy.cdpProxyEnabled).toBe(false);
    expect(strictApplied.lockedFields).toContain('scopeMode');

    // End-to-end hub enforcement
    const dataDir = makeTempDir();
    saveTrustedSigners(dataDir, [
      { keyId: kp.keyId, label: 'Corp Sec', publicKeyPem: kp.publicKeyPem, addedAt: Date.now() },
    ]);
    const hub = new BrowserBrokerHub(dataDir, 'http://127.0.0.1:43179', 'test-token-1234567890');
    const imported = await hub.importPolicyBundle(strictBundle);
    expect(imported.status.bundleId).toBe('corp-strict');

    // Attempting to weaken policy via updatePolicy must remain locked to team protections
    const afterAttempt = await hub.updatePolicy({
      scopeMode: 'all-tabs',
      blockedDomains: [],
      requireApprovalForEval: false,
      cdpProxyEnabled: true,
    });
    expect(afterAttempt.scopeMode).toBe('agent-group');
    expect(afterAttempt.blockedDomains).toContain('*.vault.corp');
    expect(afterAttempt.requireApprovalForEval).toBe(true);
    expect(afterAttempt.cdpProxyEnabled).toBe(false);

    const deck = await hub.getDeckState();
    expect(deck.activePolicyBundle?.teamName).toBe('Corp Sec');
  });
});
