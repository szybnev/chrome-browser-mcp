# Changelog

All notable changes to **Chrome Browser MCP** are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/).

## [3.3.1] - 2026-12-20

### Changed

- **Dependency & Bundle Updates**:
  - Merged Dependabot runtime dependency updates (`#6`) and dev-tooling updates (`#4`), rebuilt all tracked desktop plugin bundles (`plugins/{codex,openchamber,opencode,claude}`), and synced `biome.json` schema to `2.6.10`.

## [3.3.0] - 2026-12-20

### Added

- **Per-Session Profile Isolation & `tabId` Auto-Routing**:
  - `browser_profiles(action="select")` now binds the selected browser profile strictly to the calling MCP session (`scope="session"` by default; pass `scope="global"` to update the broker-wide default), preventing concurrent agents across harnesses (Antigravity, OpenCode, Codex, Claude) from hijacking each other's active browser.
  - Upgraded Streamable HTTP `/mcp` to support stateful `mcp-session-id` sessions (with automatic idle cleanup and backward-compatible stateless fallback).
  - Added automatic `tabId -> profileId` ownership routing in `BrowserBrokerHub.resolveProfile()` and `getLiveTabUrl()` so tool calls targeting a specific `tabId` route to the owning browser even when `profileId` is omitted or another agent changed the global default.
  - Included `Profile: <profileId>` in `browser_tabs(action="list")` and `profileId` in `browser_tabs(action="open")` output.
- **Automatic Broker Recovery in `stdio` Shims**:
  - `RemoteBrokerHub` and `cli.ts` now automatically respawn the local broker daemon (single-flight) and retry once on `fetch failed` / `ECONNREFUSED` errors (e.g., after sleep/wake or broker restart) instead of failing permanently.

### Fixed

- **Extension `browser_act` Navigation & UI-Kit Resilience**:
  - Executed `wait` steps directly in the MV3 Service Worker (with navigation/bfcache retry for selector/text waits) so `click` + `wait` batches no longer fail with `message channel closed` / `back/forward cache` errors.
  - Added `document.activeElement` fallback for `type` steps without `ref`/`selector`, and single visible editable descendant unwrapping for `fill`/`type` on composite UI-kit wrappers (`role="textbox"` / `role="combobox"`), while preserving all password approval and Zero-Secret checks.
  - Replaced raw `Frame with ID 0 is showing error page` messages with an actionable error including the tab URL.
- **LLM Tool Schema Friction**:
  - Accepted common parameter aliases (`browser_tabs(action="new")` → `"open"`, `browser_eval({ code })` → `expression`) and clarified `browser_act` `steps[].kind` descriptions.
- **OpenCode Plugin Cleanup**:
  - Removed deprecated `./gui-experimental` (`bundle/gui-experimental.cjs`) export from `plugins/opencode` to eliminate the legacy Electron `.cjs` startup warning while keeping MCP auto-registration (`bundle/server.js`) intact.

## [3.2.0] - 2026-12-01

### Fixed

- **macOS Element Picker Shortcut (`⌘⇧E`)**: updated `commands.toggle-element-picker.suggested_key.mac` in `packages/extension/manifest.json` from `Alt+Shift+E` to `Command+Shift+E`, added `getPickerShortcut()` in `@chrome-browser-mcp/protocol`, and displayed platform-aware `⌘⇧E` / `Alt+Shift+E` hints in Chrome Side Panel and Browser Control Deck.

## [3.1.0] - 2026-11-30

### Added

- **Visual Element Picker (`Alt+Shift+E` / `Pick Element` / `browser_picked_element`)**:
  - DevTools-style hover highlight overlay and floating selector/bounds badge rendered inside the isolated closed Shadow DOM HUD (`content-script.ts`).
  - Clicking any page element intercepts the click cleanly (preventing accidental page navigation/submits), extracts unique CSS selector, Playwright locator (`getByTestId` / `getByRole` / `locator`), XPath, DOM path, snapshot `ref`, open Shadow DOM status, and bounds (never reading `input[type="password"]` values), and **auto-copies a compact agent-ready prompt block** to the clipboard.
  - Triggerable via `Alt+Shift+E`, Chrome Side Panel (**Pick Element** card with Copy Prompt / Copy Selector / Clear), Browser Control Deck (`deck_pick_element`), and Claude Code Mod; agents can also read the latest picked element directly via the new `browser_picked_element` MCP tool.

## [3.0.0] - 2026-11-30

### Added

- **Firefox & Safari WebExtension Parity**:
  - Added browser capability adapter (`packages/extension/src/shared/browser-compat.ts`) with runtime detection (`Chrome`, `Firefox`, `Safari`), unified Control HUD opener (`sidePanel` / Firefox `sidebar_action` / Safari popup HUD), virtual AI Agent tab scope fallback when `tabGroups` is unavailable, and graceful `UNSUPPORTED_ON_BROWSER` degradation in `CdpManager` when `chrome.debugger` is absent.
  - Added target-aware manifest generator (`packages/extension/scripts/generate-manifest.mjs`) and multi-target build/packaging scripts (`pnpm build:extension:all`, `pnpm pack:firefox`, `pnpm pack:safari`) while keeping Chrome MV3 `manifest.json` permissions unchanged.
- **Multi-Step Visual Diff Assertions for Exported Playwright Tests**:
  - Added `VisualAssertionConfigSchema` and `PlaywrightExportOptionsSchema` to `@chrome-browser-mcp/protocol`, plus `exportWorkflowPlaywrightBundle(...)` and `toHaveScreenshot(...)` generation with safe snapshot slugging, `animations`, `fullPage`, `maxDiffPixelRatio`, `maxDiffPixels`, `threshold`, and `mask` selectors.
  - Added `visualDiffMode` / `maxDiffPixelRatio` / `maskSelectors` / `fullPage` options to `browser_workflows(action="export_playwright")`, plus a **Visual Checkpoint** button and Visual Diff mode selector in Chrome Side Panel.
- **Team-Shareable Signed Security Policy Bundles (Ed25519)**:
  - Added zero-dependency Ed25519 signing, canonical JSON serialization, local trusted-signer verification (`trusted-signers.json`), expiration (`expiresAt`), and monotonic `bundleVersion` anti-rollback checks (`packages/server/src/policy-bundle.ts`).
  - Added `defaults`, `merge-strict`, and `locked` enforcement in `BrowserBrokerHub.updatePolicy()`, CLI subcommands (`policy keygen | trust-key | sign | verify | import | status | clear`), and active signed policy badges in Browser Control Deck and Claude Code Mod.

### Changed

- Synchronized `README.md`, `README.ru.md`, and `README.zh-CN.md` (including `browser_record`, multi-browser parity, signed policy bundles, and updated Roadmap), plus updated `SECURITY.md`, `PRIVACY.md`, `CONTRIBUTING.md`, and `CHROMEWEBSTORE.md`.

## [2.4.1] - 2026-11-30

### Added

- **Autonomous Tab Screen Recording (`browser_record`)**: record AI Agent tab activity via CDP `Page.startScreencast` (with `captureVisibleTab` fallback when DevTools is open), exporting local MP4 / WebM / GIF (via `ffmpeg`) or a zero-dependency interactive HTML5 replay player, with live recording controls across Chrome Side Panel and Browser Control Deck (Antigravity, Codex, OpenChamber, OpenCode, Claude Code Mod).

### Fixed

- **Safe Focus (`safe-focus.ts`)**: respect `focus-without-user-activation` Permissions Policy before programmatically focusing elements in Content Script.

## [2.4.0] - 2026-11-27

### Added

- **On-Demand Zero-Telemetry Update Check & Offline Version-Mismatch Detection**:
  - **How it works (strictly zero background network traffic):** Chrome Browser MCP never polls external servers automatically or on a timer. Checking for updates works in two complementary ways:
    1. **Offline version-mismatch detection (zero network requests):** When Chrome Web Store auto-updates the MV3 extension in your browser, the extension reports its `extensionVersion` over local WebSocket (`127.0.0.1:43179`), and the broker reports `brokerVersion` in `broker.welcome`. If the two versions diverge (`extensionVersion > brokerVersion` or vice versa), Browser Control Deck and the Chrome Side Panel immediately surface an offline mismatch banner with no external requests.
    2. **Manual "Check Updates" button (user-initiated only):** Clicking **Check Updates** in **Browser Control Deck** (Google Antigravity, Codex Desktop, OpenChamber Desktop, OpenCode Desktop), in the **Claude Code Mod** (`Pane` button or `/browser-deck update`), in the **Chrome Side Panel** (*Pair/Connect → Updates & Version*), or running `node packages/server/dist/cli.js check-update` triggers a single anonymous, unauthenticated `GET` request from the local broker daemon to GitHub Releases (`api.github.com/repos/szybnev/chrome-browser-mcp/releases/latest`). The Chrome extension itself still communicates strictly with `127.0.0.1` loopback (`sp.checkUpdates` → `/internal/check-updates`), and the app-only `deck_check_updates` MCP tool is capability-gated with `deckSecret` so LLM agents cannot invoke it autonomously.
  - Added full EN / RU / zh-CN localization for update status, release links, and version-mismatch notices, plus updated `PRIVACY.md` to document the manual-only check.

## [2.3.2] - 2026-11-27

### Fixed

- **Claude Code Mod (`plugins/claude`) passes `claude plugin validate`**: removed all `node:*` built-in imports (`node:child_process`, `node:fs`, `node:os`, `node:path`, `node:url`), Node globals, and `npx` fallback from `hooks/register.js`; switched to the sandboxed Claude Code Mods `$` API (`$.env`, `$.fs`, `$.http`, `$.store`, `$.clock`, `$.command`, `$.ui`) with a top-level `register(on)` entrypoint and bundled self-contained `plugins/claude/server/` artifacts.
- **Codex local installer (`scripts/install-local.mjs --codex`)**: now installs and activates `chrome-browser-mcp@chrome-browser-mcp` via `codex plugin marketplace add` + `codex plugin add` (with a direct `config.toml` + versioned cache installer fallback when `codex` CLI is unavailable) instead of leaving the plugin `not installed`.

### Changed

- **Patched LTS Node.js engine range**: updated root `engines.node` to `^22.23.0 || ^24.19.0 || >=26.0.0` (and `.mcpb` runtime to `>=22.23.0`), supporting patched Node 22 LTS, Node 24 LTS, and Node 26 Active LTS while excluding older unpatched 22.x/24.x releases.

## [2.3.1] - 2026-11-25

### Changed

- Added official **Chrome Web Store** badge and 1-click install link (`oahcjchkplfbfhhceojfndnpapgoeche`) across `README.md`, `README.ru.md`, and `README.zh-CN.md`.

## [2.3.0] - 2026-11-25

### Added

- **Collapsible & Clearable Latest Viewport Capture in Browser Control Deck**: fold the viewport screenshot card into a compact single-line header (`<details>` disclosure persisted in `localStorage`) or clear it immediately across all connected Decks (`deck_clear_diagnostics` with `target: "screenshot"`). Supported in Google Antigravity, Codex Desktop, OpenChamber Desktop, OpenCode Desktop, and Claude Desktop Mod.

## [2.2.0] - 2026-11-25

### Added

- **Browser Control Deck for Codex Desktop, OpenCode Desktop, and OpenChamber Desktop**: view connected Chrome profiles and AI Agent tabs in each application's side panel. Codex and OpenChamber also provide a standalone Deck view.

### Fixed

- Desktop plugins load their bundled server from installed copies. OpenCode and OpenChamber report an incompatible running broker when it lacks the Deck endpoint.

## [2.1.1] - 2026-11-25

### Fixed

- **Prevent duplicate context menu ID error on startup/update**: serialized `initializeExtension()` and context menu registration (`createContextMenuRegistrar`) with single-flight deduplication, explicit `chrome.runtime.lastError` handling on `removeAll`/`create`/`update`, and a duplicate-ID fallback to `chrome.contextMenus.update`, eliminating `Unchecked runtime.lastError: Cannot create item with duplicate id chrome-browser-mcp-toggle-tab` when `onInstalled` and `onStartup` race.
- **Consume `chrome.runtime.lastError` on Native Messaging disconnect**: read `chrome.runtime.lastError?.message` in `port.onDisconnect` so failed native host disconnects surface cleanly without logging an unchecked error.

## [2.1.0] - 2026-11-24

### Security

- **Authenticated Streamable HTTP `/mcp` & Capability-Gated Control Deck (`F-01`, `R-04`)**: `POST /mcp` now requires `Authorization: Bearer <token>` or `x-broker-token`; all privileged mutating `deck_*` tools validate a per-server / per-broker `deckSecret` via `timingSafeEqual` so LLM agents cannot mutate policies, approvals, or pause state.
- **Authenticated 6-Digit PIN Minting (`F-02`)**: removed unauthenticated PIN generation from `GET /pair` and `POST /pair/request-pin`; PINs are now minted exclusively via the 1-click **Generate PIN** button in Browser Control Deck (`deck_create_pin`) or CLI (`node packages/server/dist/cli.js pair`), with `X-Frame-Options: DENY`, strict `CSP`, `CORP: same-origin`, and `415` enforcement on non-JSON `/pair/exchange`.
- **Tab-Group & MV3 Isolation Hardening (`F-03`, `F-10`, `R-02`, `R-05`)**: removed `attach` from agent-callable `browser_tabs`, enforced `userInitiated === true` + `isUrlBlocked` in `tabs.attach`, restricted `tabs.detach` to AI Agent group tabs, switched the in-page HUD to a closed Shadow DOM with `ev.isTrusted` on the Pause pill, and enforced extension-origin sender verification on all `sp.*` and `recorder.step` messages (preserving `welcome.html` onboarding).
- **Zero-Secret & Filesystem Upload Protection (`F-04`, `F-08`, `F-09`)**: removed `/internal/resolve-secret` and resolved/scrubbed secrets strictly inside `BrowserBrokerHub`; restricted Zero-Secret autofill to `<input type="password">` targets; defaulted `uploadAllowedDirs` fail-closed to `[~/Downloads]` with an unremovable sensitive path denylist and pre/post-approval `realpathSync` verification.
- **CDP Proxy Allowlist & Scoped Token (`F-05`, `F-17`)**: replaced the narrow CDP denylist with strict `SAFE_CDP_READ_METHODS` / `SAFE_CDP_MUTATE_METHODS` allowlists, domain checks on `Page.navigate` and `/cdp/browser`, and a separate scoped `cdpToken` (never exposing the master broker token).
- **Live Policies, Origin-Bound Approvals & Complete Gate Coverage (`F-06`, `F-16`, `R-01`, `R-03`)**: routed stdio clients to live broker policy and tab URLs (`/internal/policy`, `/internal/tab-url`), split public `ActionStepSchema` from internal `ExtensionActionStepSchema` (stripping caller-supplied `preApproved`/`isSecret`), added fail-closed `expectedOrigin` checks, DOM-level password/payment challenges (including `selector`, `(x, y)`, `Enter`, `Space`, and `forceCdp`), approval gates on `browser_workflows(replay)`, `browser_webmcp_call`, and `dialogPolicy: "approval"`.
- **URL Normalization, Prompt-Injection Shield & ReDoS Hardening (`F-07`, `F-11`–`F-15`, `F-18`–`F-20`)**: expanded default blocked schemes (`file://*`, `javascript:*`, `data:*`, `blob:*`, `view-source:*`), normalized trailing DNS dots, collapsed `//`, `%XX`, and `:port`, enforced post-redirect and iframe domain/read-only checks, added per-call random nonces to `<<<UNTRUSTED_PAGE_CONTENT>>>` across all page-derived tools, stripped Unicode Tag characters & hidden `<pre>`/table/CSS traps, timed out `discoverWebMcp` at 300ms, fixed polynomial ReDoS in `redactSensitiveBody` and wildcard matching, hardened Playwright export escaping, enforced `0o700`/`0o600` file permissions, POSIX-quoted `native-host.sh`, and validated loopback `wsUrl` & `data:image/*` thumbnails.

### Added

- **1-Click Generate PIN & Reliable Sandbox Copy in Browser Control Deck**: generates a 2-minute single-use PIN directly from Antigravity with automatic clipboard copy (`navigator.clipboard` → `execCommand('copy')` → safe 6-digit OS clipboard fallback).
- **Separate Clear Buttons in DevTools Tab**: clear **Console Errors & Warnings** and **Failed Network Requests** independently in Browser Control Deck.
- **Strict Biome 2.6 Checker & Linter**: `pnpm check` (`biome check --error-on-warnings .`) enforced across `package.json`, `.githooks/pre-commit`, `.githooks/pre-push`, and GitHub Actions CI.

### Changed & Fixed

- Moved the Side Panel language selector into the top header next to the theme toggle (matching Browser Control Deck).
- Fixed Browser Control Deck Light/Dark theme toggle overriding host inline `color-scheme` styles.
- Guarded workflow recording against `chrome://` and Chrome Web Store URLs and upgraded `buildSelectorHint` to produce unique Playwright-safe selectors (avoiding ephemeral React `_R_...` IDs).
- Kept file exports (`.spec.ts` / JSON audit reports) in Chrome Side Panel only.

## [2.0.0] - 2026-11-24

### Added

- **Multi-Frame (`iframe`) & Shadow DOM Traversal**: `browser_snapshot` automatically indexes cross-origin and nested iframes (`f<frameId>:e1` refs) + open Shadow DOM, with optional CDP closed Shadow DOM fallback (`includeClosedShadow: true`).
- **File Uploads (`upload` step) & Optional Downloads (`browser_downloads`)**: approval-gated local file upload via on-demand CDP `DOM.setFileInputFiles` (with canonical path & optional directory allowlist checks) and opt-in Chrome `downloads` tracking.
- **Native JavaScript Dialog Handling (`browser_dialog`)**: non-blocking CDP interception for `alert`, `confirm`, `prompt`, and `beforeunload` dialogs, plus Accept/Dismiss controls in Side Panel and Control Deck.
- **Structured Tables & PDF Extraction (`browser_read`)**: new `format: "tables_json" | "tables_csv"` modes and automatic in-tab PDF text extraction.
- **Parameterized Workflows (`{{var}}`) & Playwright Export**: variable interpolation on `browser_workflows(action="replay", variables={...})` and clean Playwright `.spec.ts` export from MCP, Side Panel, and Control Deck.
- **Opt-In Local CDP Proxy**: `--enable-cdp-proxy` / Advanced Settings toggle exposing `/json/version`, `/json/list`, and `/cdp/:tabId` over `127.0.0.1` while enforcing AI Agent Tab Group, `blockedDomains`, `readOnlyDomains`, and Emergency Pause.
- **Network Response Body Inspection**: `browser_network(includeBodyForRequestId=...)` with automatic JWT, Bearer, and JSON secret redaction + Prompt-Injection Shield framing.
- **Device, Viewport, Color Scheme & Network Emulation (`browser_emulate`)**: one-call mobile/desktop presets (`iphone-15`, `pixel-9`, `ipad`, `desktop`, `reset`), `light`/`dark`, `fast-3g`/`slow-3g`/`offline`, and geolocation.
- **Per-Domain Read-Only Mode (`readOnlyDomains`)**: allows reading tools while escalating mutations to explicit Human-in-the-Loop approval, with 1-click presets (`mail.google.com`, `github.com`, `linear.app`, `notion.so`).
- **Zero-Secret Autofill (`secretRef`)**: broker-local resolution for `env:VAR` (`secrets.env` / `CBMCP_SECRET_*`) and macOS `keychain:ACCOUNT` so credentials never enter LLM context or logs.
- **Session Audit & HTML/JSON Replay Export (`browser_audit_export`)**: export self-contained dark/light HTML reports and structured JSON logs from MCP, Side Panel, or Control Deck.
- **1-Click 6-Digit PIN Pairing & Optional Native Messaging Host**: `chrome-browser-mcp pair` (2-minute single-use PIN) and `chrome-browser-mcp install-host --extension-id=<ID>`.
- **Optional Visual Agent Cursor & In-Page HUD**: smooth animated cursor, element spotlight, and clickable in-page `Pause` pill — enabled by default with a clean toggle in Side Panel settings and onboarding.
- **Full UI Localization (`EN` / `RU` / `中文`)**: zero-dependency typed i18n across Side Panel, Welcome Wizard, and Antigravity Control Deck.
- **Interactive First-Install Onboarding Tour**: automatic 4-step `welcome.html` setup wizard on fresh install + in-SidePanel guided spotlight tour (`OnboardingTour.tsx`) and a "Replay Interactive Tour" button.
- **Progressive Disclosure UI**: power-user controls folded cleanly under collapsible **Advanced Settings** / **Advanced Connection** panels.

## [1.0.0] - 2026-11-24

### Added

- **Unified Google Antigravity UI (Dark & Light)** across both Chrome Side Panel and Antigravity Browser Control Deck MCP App, with WCAG 2.1 AA/AAA verified contrast and a persistent, zero-FOUC theme toggle.
- **Bridge Aperture brand icons** (`16/48/128px` 4×4 SSAA PNG + SVG) and Chrome Web Store submission readiness (`CHROMEWEBSTORE.md`, automated Chrome Web Store API v2 publisher in `scripts/publish-cws.mjs`).
- **Automated GitHub Releases & GitHub Packages** publishing on version bumps to `main`, alongside Chrome Web Store API v2 auto-publish.
- **Repository governance & templates**: structured Issue Forms (`bug`, `feat`, `vuln`/hardening, general issue), Pull Request template, `SECURITY.md`, `CONTRIBUTING.md`, `CODEOWNERS`, and Dependabot config.
- **In-browser screenshot downscaling** (`maxWidth` via `OffscreenCanvas`) for faster vision inference.

### Changed

- **Modernized toolchain**: upgraded to **Node 26 LTS** (`engines.node >= 24.0.0`), **TypeScript 7.0** (`tsgo`), and **Vite 8.3** (Rolldown) with single-process 3× parallel extension builds (~100ms).
- **End-to-end runtime performance**:
  - Native `el.checkVisibility()` fast-path and `MutationObserver`-driven `wait` steps in Content Script.
  - Optimistic single-hop Content Script IPC (`injectedTabs` cache), write-through `chrome.storage` caching, and tab-snapshot fingerprint deduplication.
  - Persistent `chrome.runtime.connect` push port in Chrome Side Panel (replacing 3s polling) and visibility-aware adaptive cadence in Browser Control Deck.
  - Single-pass Prompt-Injection Shield pre-filter, cached wildcard `RegExp`s, zero-allocation snapshot diffing, and `perMessageDeflate: false` on loopback WebSocket.

### Fixed

- Removed double accent border on attached tabs inside `AI Agent Tabs`.
- Cleaned stale ZIP entries before packing Chrome Web Store releases (`scripts/pack-cws.mjs`).

## [0.2.0] - 2026-11-23

### Added

- Auto-discovery of manually created `"AI Agent"` Chrome tab groups across browser reloads.
- Dedicated `AI Agent Tabs` card, adaptive full-height virtualized searchable list for 100+ tabs, and top-level `Timeline` tab.
- Paginated `browser_read` (`offset`, `maxChars` up to 200k, `scope: "main" | "body"`, `[TABS: ...]` hints), Shadow DOM / same-origin iframe / rich Markdown tables, and redirect reporting.
- Background `Focus` switching by default (`Shift+Click` to bring browser window to front) and accessible Security `InfoTip` toggletips.
- Single-source-of-truth versioning (`scripts/sync-version.mjs`).

### Fixed

- Replaced deprecated `performance.getEntriesByType` LCP/CLS calls with `PerformanceObserver({ buffered: true })`.

## [0.1.0] - 2026-11-23

### Added

- Initial Chrome MV3 Extension + MCP v2 Local Broker Daemon (Streamable HTTP + auto-spawn `stdio` shim) + Antigravity Browser Control Deck MCP App.
- Hybrid Content Script + On-Demand `chrome.debugger` CDP engine, WebMCP (`navigator.modelContext`) bridge, Prompt-Injection Shield, Workflow Recorder with password masking, and local security/supply-chain git hooks.
