# Privacy Policy — Chrome Browser MCP

Last Updated: 2026-11-30

Chrome Browser MCP is a **100% local-first** browser extension and companion MCP server.

## 1. Data Collection & Telemetry

- Chrome Browser MCP collects **zero analytics, zero telemetry, and zero tracking data**.
- No browsing history, page content, cookies, credentials, or screenshots are ever sent to the authors of this extension or any remote servers operated by us.

## 2. Local Communication Only

- The extension communicates exclusively with your own locally running companion daemon on `127.0.0.1` (loopback interface), protected by a locally generated pairing token.
- Any page content, accessibility snapshots, console/network diagnostics, or screenshots requested by your local AI agent stay strictly on your machine and are governed by the privacy policy of the AI client you explicitly connect.
- **Manual update checks only:** There are zero background or automatic update checks. Only if you explicitly click **Check Updates** (or run `chrome-browser-mcp check-update`), the local companion daemon sends a single anonymous, unauthenticated `GET` request to GitHub Releases (`api.github.com/repos/szybnev/chrome-browser-mcp/releases/latest`) to compare the latest release version. The Chrome extension itself never connects to external hosts.

## 3. Permissions & User Control

- By default, connected AI agents can only access tabs inside the dedicated **AI Agent** tab group (or tabs you explicitly attach).
- Sensitive domains (such as banking portals and password managers) are blocked by default via an editable domain blocklist.
- Sensitive actions (such as password entry, payment submission, or script evaluation) can require explicit confirmation before execution.
- Workflow recordings mask password inputs automatically and are stored locally in `chrome.storage.local`.

## 4. Local Storage

- Extension settings, pairing token, domain rules, recorded workflows (including optional Playwright visual diff baselines), and signed team security policy bundles are stored locally on your device using browser extension storage (`storage.local` / `storage.session` across Chrome, Firefox, and Safari) and `~/.chrome-browser-mcp` (`0o600`). Ed25519 policy signature verification runs 100% offline with zero network calls. You can clear all stored state at any time by resetting or removing the extension.

## 5. Contact

Questions or security reports: https://github.com/szybnev/chrome-browser-mcp/issues
