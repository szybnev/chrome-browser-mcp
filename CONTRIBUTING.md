# Contributing to Chrome Browser MCP

Thank you for your interest in contributing! This project is a TypeScript + pnpm monorepo built on **Node 24/26**, **TypeScript 7**, and **Vite 8 (Rolldown)**.

## Local Setup

```bash
pnpm install --frozen-lockfile
pnpm check
pnpm typecheck
pnpm build
pnpm test
pnpm security:check
```

To test the extension locally:

1. **Chrome / Chromium**: Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select `packages/extension/dist`.
2. **Firefox**: Run `pnpm build:extension:all`, open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on…**, and select `packages/extension/dist-firefox/manifest.json`.
3. **Safari (macOS)**: Run `pnpm pack:safari` to stage `release/chrome-browser-mcp-safari` (and generate an Xcode wrapper project when Xcode is installed).
4. Run `node packages/server/dist/cli.js token` (or `pair` for a 6-digit PIN) and pair in the extension's **Pair** tab.

## Workspace Layout

- `packages/protocol` — Shared Zod v4 schemas, RPC envelope, Prompt-Injection Shield (`shield.ts`), Snapshot Diff engine (`diff.ts`), Playwright visual-diff exporter (`workflow-tools.ts`), and version SSOT.
- `packages/server` — Local Broker Daemon (Streamable HTTP `/mcp`, `stdio` shim, WebSocket Hub `/ws`, screen recorder, Ed25519 signed policy bundle manager & CLI).
- `packages/extension` — Multi-browser MV3 Extension (Chrome, Firefox, Safari) with Service Worker, Content Script, On-Demand CDP Manager, and Control HUD.
- `packages/mcp-app` — Unified Browser Control Deck MCP App (`ui://chrome-browser/deck.html`).
- `plugins/{antigravity,codex,openchamber,opencode,claude}` — Desktop harness plugins and Claude `.mcpb` bundle.

## Versioning & Releases

Root `package.json` is the **single source of truth** for the version across all packages, `manifest.json`, `plugin.json`, and `packages/protocol/src/version.ts`. Never edit version numbers manually — use:

```bash
pnpm version:set <next-version>
```

## Quality & Security Guardrails

Git hooks (`.githooks/pre-commit`, `.githooks/pre-push`) run automatically after `pnpm install`:

- Secret & static security scan (`scripts/security-check.mjs`)
- Single-source version sync verification (`pnpm version:check`)
- Lockfile SHA-512 & npm registry supply-chain audit + `pnpm audit --audit-level=moderate`
- Full TypeScript 7 typecheck, Vite 8 build, and Vitest test suite

If your PR changes Chrome Extension permissions, host permissions, privacy behavior, or major UI features, please also update `CHROMEWEBSTORE.md` (and `PRIVACY.md` if applicable).
