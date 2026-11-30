import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  PolicyBundlePayloadSchema,
  type PolicyEnforcementMode,
  SecurityPolicySchema,
} from '@chrome-browser-mcp/protocol';
import { loadPersistedPolicy, resolveDataDir, savePersistedPolicy } from './config.js';
import {
  applyPolicyBundle,
  clearActivePolicyBundle,
  computeKeyId,
  generatePolicySigningKeyPair,
  loadActivePolicyBundle,
  loadTrustedSigners,
  saveActivePolicyBundle,
  saveTrustedSigners,
  signPolicyBundle,
  verifyPolicyBundle,
} from './policy-bundle.js';

function readFlag(args: string[], name: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === `--${name}` && args[i + 1]) return args[i + 1];
    if (a.startsWith(`--${name}=`)) return a.slice(name.length + 3);
  }
  return undefined;
}

export async function runPolicyCli(subArgs: string[], dataDir?: string): Promise<void> {
  const sub = subArgs[0] || 'status';
  const rest = subArgs.slice(1);
  const dir = resolveDataDir(dataDir);

  if (sub === 'keygen') {
    const outDir = resolve(readFlag(rest, 'out-dir') || join(dir, 'policy-keys'));
    mkdirSync(outDir, { recursive: true, mode: 0o700 });
    const { keyId, publicKeyPem, privateKeyPem } = generatePolicySigningKeyPair();
    const privPath = join(outDir, `team-${keyId}.private.pem`);
    const pubPath = join(outDir, `team-${keyId}.public.pem`);
    writeFileSync(privPath, privateKeyPem, { encoding: 'utf8', mode: 0o600 });
    writeFileSync(pubPath, publicKeyPem, { encoding: 'utf8', mode: 0o644 });
    try {
      chmodSync(privPath, 0o600);
    } catch {
      // ignore on unsupported platforms
    }
    console.log('Generated Ed25519 policy signing keypair:');
    console.log(`  Key ID:      ${keyId}`);
    console.log(`  Private key: ${privPath} (keep secret — never commit)`);
    console.log(`  Public key:  ${pubPath} (distribute to team members)`);
    return;
  }

  if (sub === 'trust-key') {
    const pubPath = readFlag(rest, 'pub') || rest.find((a) => !a.startsWith('-'));
    const label = readFlag(rest, 'label') || 'Team Security Key';
    if (!pubPath) {
      throw new Error('Usage: policy trust-key --pub=<public.pem> [--label="Team Name"]');
    }
    const publicKeyPem = readFileSync(resolve(pubPath), 'utf8');
    const keyId = computeKeyId(publicKeyPem);
    const signers = loadTrustedSigners(dir).filter((s) => s.keyId !== keyId);
    signers.push({ keyId, label, publicKeyPem, addedAt: Date.now() });
    saveTrustedSigners(dir, signers);
    console.log(`Trusted signer added: ${label} (keyId=${keyId})`);
    return;
  }

  if (sub === 'sign') {
    const inPath = readFlag(rest, 'in');
    const keyPath = readFlag(rest, 'key');
    const outPath = readFlag(rest, 'out');
    const teamName = readFlag(rest, 'team') || 'Security Team';
    const bundleId = readFlag(rest, 'id') || 'team-default';
    const bundleVersion = Number(readFlag(rest, 'bundle-version') || '1');
    const enforcement = (readFlag(rest, 'enforcement') || 'merge-strict') as PolicyEnforcementMode;
    const expiresAt = readFlag(rest, 'expires-at');
    const description = readFlag(rest, 'description');

    if (!inPath || !keyPath) {
      throw new Error(
        'Usage: policy sign --in=<policy.json> --key=<private.pem> --team="Acme" [--enforcement=merge-strict|locked|defaults] [--bundle-version=1] [--out=<bundle.cbmcp-policy.json>]',
      );
    }

    const rawPolicy = JSON.parse(readFileSync(resolve(inPath), 'utf8'));
    const partialPolicy = SecurityPolicySchema.partial().parse(rawPolicy);
    const privateKeyPem = readFileSync(resolve(keyPath), 'utf8');
    const payload = PolicyBundlePayloadSchema.parse({
      schemaVersion: 1,
      bundleId,
      bundleVersion,
      teamName,
      description,
      issuedAt: new Date().toISOString(),
      expiresAt,
      enforcement,
      policy: partialPolicy,
    });
    const signed = signPolicyBundle(payload, privateKeyPem);
    const jsonText = `${JSON.stringify(signed, null, 2)}\n`;
    if (outPath) {
      writeFileSync(resolve(outPath), jsonText, 'utf8');
      console.log(
        `Signed policy bundle "${bundleId}" v${bundleVersion} (keyId=${signed.signature.keyId}) -> ${resolve(outPath)}`,
      );
    } else {
      process.stdout.write(jsonText);
    }
    return;
  }

  if (sub === 'verify') {
    const bundlePath = readFlag(rest, 'in') || rest.find((a) => !a.startsWith('-'));
    if (!bundlePath) {
      throw new Error('Usage: policy verify <bundle.cbmcp-policy.json>');
    }
    const rawBundle = JSON.parse(readFileSync(resolve(bundlePath), 'utf8'));
    const signers = loadTrustedSigners(dir);
    const current = loadActivePolicyBundle(dir);
    const result = verifyPolicyBundle(rawBundle, signers, current);
    if (!result.valid || !result.bundle) {
      throw new Error(result.error || 'Verification failed');
    }
    console.log(
      `VALID — bundle="${result.bundle.payload.bundleId}" v${result.bundle.payload.bundleVersion} team="${result.bundle.payload.teamName}" enforcement=${result.bundle.payload.enforcement} signer="${result.signer?.label}" (${result.bundle.signature.keyId})`,
    );
    return;
  }

  if (sub === 'import') {
    const bundlePath = readFlag(rest, 'in') || rest.find((a) => !a.startsWith('-'));
    if (!bundlePath) {
      throw new Error('Usage: policy import <bundle.cbmcp-policy.json>');
    }
    const rawBundle = JSON.parse(readFileSync(resolve(bundlePath), 'utf8'));
    const signers = loadTrustedSigners(dir);
    const current = loadActivePolicyBundle(dir);
    const result = verifyPolicyBundle(rawBundle, signers, current);
    if (!result.valid || !result.bundle) {
      throw new Error(result.error || 'Verification failed');
    }
    const localPolicy = loadPersistedPolicy(dir);
    const applied = applyPolicyBundle(localPolicy, result.bundle);
    saveActivePolicyBundle(dir, result.bundle);
    savePersistedPolicy(dir, applied.policy);
    console.log(
      `Imported signed policy bundle "${result.bundle.payload.bundleId}" v${result.bundle.payload.bundleVersion} (${result.bundle.payload.enforcement}, ${applied.lockedFields.length} locked field(s)). Restart the local broker if running.`,
    );
    return;
  }

  if (sub === 'clear') {
    clearActivePolicyBundle(dir);
    console.log('Cleared active signed policy bundle. Restart the local broker if running.');
    return;
  }

  if (sub === 'status') {
    const bundle = loadActivePolicyBundle(dir);
    const signers = loadTrustedSigners(dir);
    console.log(
      JSON.stringify(
        {
          trustedSigners: signers.map((s) => ({ keyId: s.keyId, label: s.label, addedAt: s.addedAt })),
          activeBundle: bundle
            ? {
                bundleId: bundle.payload.bundleId,
                bundleVersion: bundle.payload.bundleVersion,
                teamName: bundle.payload.teamName,
                enforcement: bundle.payload.enforcement,
                keyId: bundle.signature.keyId,
                issuedAt: bundle.payload.issuedAt,
                expiresAt: bundle.payload.expiresAt,
              }
            : null,
        },
        null,
        2,
      ),
    );
    return;
  }

  throw new Error(
    `Unknown policy subcommand "${sub}". Use: keygen | trust-key | sign | verify | import | status | clear`,
  );
}
