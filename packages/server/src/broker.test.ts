import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { APP_VERSION, type BrokerToExtensionMessage } from '@chrome-browser-mcp/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { type BrokerDaemonHandle, startBrokerDaemon } from './broker.js';
import { RemoteBrokerHub } from './remote-hub.js';
import { checkLatestRelease, GITHUB_RELEASES_PAGE_URL } from './update-checker.js';

const cleanupDirs: string[] = [];
let activeBroker: BrokerDaemonHandle | null = null;

afterEach(async () => {
  if (activeBroker) {
    await activeBroker.close();
    activeBroker = null;
  }
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function createTempDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cbmcp-test-'));
  cleanupDirs.push(dir);
  return dir;
}

function connectMockExtension(wsUrl: string, token: string, profileId: string) {
  return new Promise<{ ws: WebSocket; welcome: BrokerToExtensionMessage }>((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    ws.once('open', () => {
      ws.send(
        JSON.stringify({
          type: 'hello',
          token,
          profile: {
            profileId,
            browserName: 'Chrome',
            label: profileId,
            extensionVersion: APP_VERSION,
            connectedAt: Date.now(),
            lastSeenAt: Date.now(),
            tabGroupId: 42,
            allowAllTabs: false,
            paused: false,
            tabCount: 1,
          },
        }),
      );
    });
    ws.once('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8')) as BrokerToExtensionMessage;
      resolve({ ws, welcome: msg });
    });
    ws.once('close', (code) => {
      reject(new Error(`Closed with code ${code}`));
    });
  });
}

describe('Broker Daemon, WebSocket Hub & Streamable HTTP MCP', () => {
  it('exposes /health without leaking token and rejects bad WS tokens', async () => {
    const port = 44000 + Math.floor(Math.random() * 1000);
    activeBroker = await startBrokerDaemon({ port, dataDir: createTempDataDir() });

    const healthRes = await fetch(`${activeBroker.config.brokerUrl}/health`);
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as Record<string, unknown>;
    expect(health.ok).toBe(true);
    expect(JSON.stringify(health)).not.toContain(activeBroker.config.token);

    // Bad pairing token must close with 4001
    await expect(
      connectMockExtension(activeBroker.config.wsUrl, 'wrong-token-1234', 'chrome-bad'),
    ).rejects.toThrow(/4001/);
  });

  it('supports multi-profile routing, pause guard, and approval gates', async () => {
    const port = 45000 + Math.floor(Math.random() * 1000);
    activeBroker = await startBrokerDaemon({ port, dataDir: createTempDataDir() });

    const ext1 = await connectMockExtension(
      activeBroker.config.wsUrl,
      activeBroker.config.token,
      'chrome-work',
    );
    const ext2 = await connectMockExtension(
      activeBroker.config.wsUrl,
      activeBroker.config.token,
      'arc-personal',
    );

    ext1.ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8')) as BrokerToExtensionMessage;
      if (msg.type === 'rpc.request') {
        ext1.ws.send(
          JSON.stringify({
            type: 'rpc.response',
            id: msg.id,
            ok: true,
            result: { pong: true, from: 'chrome-work' },
          }),
        );
      }
    });

    const { profiles, defaultProfileId } = await activeBroker.hub.listProfiles();
    expect(profiles).toHaveLength(2);
    expect(defaultProfileId).toBe('chrome-work');

    const rpcRes = await activeBroker.hub.callExtension<{ from: string }>('ping');
    expect(rpcRes.profileId).toBe('chrome-work');
    expect(rpcRes.data.from).toBe('chrome-work');

    // Pause blocks subsequent RPCs
    await activeBroker.hub.setPaused(true);
    await expect(activeBroker.hub.callExtension('ping')).rejects.toThrow(/PAUSED/);
    await activeBroker.hub.setPaused(false);

    // Risky eval approval pauses until approved
    const approvalPromise = activeBroker.hub.requestApprovalIfNeeded({
      profileId: 'chrome-work',
      tabId: 1,
      origin: 'https://app.example.com',
      action: 'browser_eval',
      reason: 'Evaluate JS',
      risk: 'high',
      preview: 'document.title',
      kind: 'eval',
    });

    const state = await activeBroker.hub.getDeckState();
    expect(state.pendingApprovals).toHaveLength(1);
    await activeBroker.hub.resolveApproval(state.pendingApprovals[0]!.id, 'approved');
    await expect(approvalPromise).resolves.toBeUndefined();

    ext1.ws.close();
    ext2.ws.close();
  });

  it('serves MCP tools and SEP-1865 MCP App resource over authenticated Streamable HTTP /mcp', async () => {
    const port = 46000 + Math.floor(Math.random() * 1000);
    activeBroker = await startBrokerDaemon({ port, dataDir: createTempDataDir() });

    // Unauthenticated /mcp POST must be rejected with 401
    const unauthRes = await fetch(activeBroker.config.mcpUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'tools/list', params: {} }),
    });
    expect(unauthRes.status).toBe(401);

    const mcpPost = async (body: unknown) => {
      const res = await fetch(activeBroker!.config.mcpUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${activeBroker!.config.token}`,
        },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(200);
      const text = await res.text();
      if (res.headers.get('content-type')?.includes('text/event-stream')) {
        const dataLine = text.split('\n').find((l) => l.startsWith('data: '));
        return JSON.parse(dataLine!.slice(6));
      }
      return JSON.parse(text);
    };

    const toolsList = await mcpPost({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      params: {},
    });
    const tools = toolsList.result.tools as Array<{
      name: string;
      inputSchema?: { properties?: Record<string, unknown> };
    }>;
    const toolNames = tools.map((t) => t.name);
    expect(toolNames).toContain('browser_snapshot');
    expect(toolNames).toContain('browser_act');
    expect(toolNames).toContain('browser_webmcp_list');
    expect(toolNames).toContain('browser_workflows');
    expect(toolNames).toContain('browser_deck');

    // browser_tabs must NOT expose 'attach' to LLM agents
    const tabsTool = tools.find((t) => t.name === 'browser_tabs');
    const actionProp = tabsTool?.inputSchema?.properties?.action as { enum?: string[] } | undefined;
    expect(actionProp?.enum).not.toContain('attach');

    const readTool = tools.find((t) => t.name === 'browser_read');
    expect(readTool?.inputSchema?.properties).toHaveProperty('offset');
    expect(readTool?.inputSchema?.properties).toHaveProperty('scope');
    expect(readTool?.inputSchema?.properties).toHaveProperty('format');

    expect(toolNames).toContain('browser_dialog');
    expect(toolNames).toContain('browser_downloads');
    expect(toolNames).toContain('browser_emulate');
    expect(toolNames).toContain('browser_audit_export');
    expect(toolNames).toContain('browser_record');

    // Privileged mutating deck_* tools must reject calls missing deckSecret
    const unauthDeckMut = await mcpPost({
      jsonrpc: '2.0',
      id: 99,
      method: 'tools/call',
      params: { name: 'deck_update_policy', arguments: { scopeMode: 'all-tabs' } },
    });
    expect(unauthDeckMut.result?.isError).toBe(true);
    expect(JSON.stringify(unauthDeckMut.result)).toContain('Unauthorized');

    const resRead = await mcpPost({
      jsonrpc: '2.0',
      id: 2,
      method: 'resources/read',
      params: { uri: 'ui://chrome-browser/deck.html' },
    });
    const contents = resRead.result.contents as Array<{ mimeType: string; text: string }>;
    expect(contents[0]?.mimeType).toBe('text/html;profile=mcp-app');
    expect(contents[0]?.text).toContain('Browser Control Deck');
    expect(contents[0]?.text).toContain('__CBMCP_DECK_SECRET__');

    // Shared HTTP deckSecret allows legitimate Deck UI calls across stateless HTTP /mcp requests
    const secretMatch = /window\.__CBMCP_DECK_SECRET__="([0-9a-f]+)"/.exec(contents[0]?.text ?? '');
    expect(secretMatch?.[1]).toBeTruthy();
    const deckPinRes = await mcpPost({
      jsonrpc: '2.0',
      id: 100,
      method: 'tools/call',
      params: { name: 'deck_create_pin', arguments: { deckSecret: secretMatch![1] } },
    });
    expect(deckPinRes.result?.isError).not.toBe(true);
    expect(deckPinRes.result?.structuredContent?.pin).toMatch(/^\d{6}$/);
  });

  it('supports 6-digit single-use PIN pairing, Zero-Secret env resolution, opt-in CDP proxy & audit export', async () => {
    const port = 47000 + Math.floor(Math.random() * 1000);
    const dataDir = createTempDataDir();
    writeFileSync(join(dataDir, 'secrets.env'), 'STAGING_PASS="s3cr3t-v2-pass"\n', 'utf8');
    activeBroker = await startBrokerDaemon({ port, dataDir });

    // 1. 6-digit PIN pairing flow
    const { pin } = activeBroker.createPairingPin();
    expect(pin).toMatch(/^\d{6}$/);

    const badPin = await fetch(`${activeBroker.config.brokerUrl}/pair/exchange`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pin: '000000' }),
    });
    expect(badPin.status).toBe(401);

    const goodPin = await fetch(`${activeBroker.config.brokerUrl}/pair/exchange`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pin }),
    });
    expect(goodPin.status).toBe(200);
    const pairJson = (await goodPin.json()) as { ok: boolean; data: { token: string } };
    expect(pairJson.data.token).toBe(activeBroker.config.token);

    // Single-use PIN cannot be reused
    const reusePin = await fetch(`${activeBroker.config.brokerUrl}/pair/exchange`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pin }),
    });
    expect(reusePin.status).toBe(401);

    // 1b. Static /pair instructions page (no unauthenticated PIN minting) & strict Content-Type on /pair/exchange
    const pairPage = await fetch(`${activeBroker.config.brokerUrl}/pair`);
    expect(pairPage.status).toBe(200);
    expect(pairPage.headers.get('x-frame-options')).toBe('DENY');
    expect(pairPage.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    const pairHtml = await pairPage.text();
    expect(pairHtml).not.toContain('request-pin');

    const removedEndpointRes = await fetch(`${activeBroker.config.brokerUrl}/pair/request-pin`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nonce: 'anything' }),
    });
    expect(removedEndpointRes.status).toBe(404);

    const textPlainExchange = await fetch(`${activeBroker.config.brokerUrl}/pair/exchange`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: JSON.stringify({ pin: '123456' }),
    });
    expect(textPlainExchange.status).toBe(415);

    // 2. Zero-Secret resolution (broker-local only, /internal/resolve-secret removed)
    const secret = await activeBroker.hub.resolveSecret('env:STAGING_PASS');
    expect(secret.value).toBe('s3cr3t-v2-pass');
    expect(secret.maskedLabel).toBe('[SECRET:env:STAGING_PASS]');

    // 3. Opt-in CDP Proxy (disabled by default -> 403, enabled -> 200 with scoped cdpToken != brokerToken)
    const cdpOff = await fetch(`${activeBroker.config.brokerUrl}/json/version`);
    expect(cdpOff.status).toBe(403);

    await activeBroker.hub.updatePolicy({ cdpProxyEnabled: true });
    const cdpOn = await fetch(
      `${activeBroker.config.brokerUrl}/json/version?token=${encodeURIComponent(activeBroker.config.token)}`,
    );
    expect(cdpOn.status).toBe(200);
    const cdpMeta = (await cdpOn.json()) as { Browser: string; webSocketDebuggerUrl: string };
    expect(cdpMeta.Browser).toContain('Chrome-Browser-MCP');
    expect(cdpMeta.webSocketDebuggerUrl).not.toContain(activeBroker.config.token);

    // 4. Audit Export (JSON + standalone HTML)
    const auditJson = await activeBroker.hub.exportAudit('json');
    expect(auditJson.contentType).toContain('application/json');
    expect(JSON.parse(auditJson.content).policySummary.cdpProxyEnabled).toBe(true);

    const auditHtml = await activeBroker.hub.exportAudit('html');
    expect(auditHtml.contentType).toContain('text/html');
    expect(auditHtml.content).toContain('Session Audit Report');

    // 5. Security regression: reject chrome-extension:// Origin on /mcp, reject evil Origin on /ws & /cdp, 400 on malformed JSON
    const evilExtMcp = await fetch(`${activeBroker.config.brokerUrl}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'chrome-extension://evilunrelatedextensionid',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(evilExtMcp.status).toBe(403);

    const badJsonRes = await fetch(`${activeBroker.config.brokerUrl}/pair/exchange`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{invalid-json',
    });
    expect(badJsonRes.status).toBe(400);

    const wsRejected = await new Promise<boolean>((resolve) => {
      const ws = new WebSocket(activeBroker!.config.wsUrl, {
        headers: { origin: 'https://evil.example' },
      });
      ws.on('open', () => {
        ws.close();
        resolve(false);
      });
      ws.on('error', () => resolve(true));
    });
    expect(wsRejected).toBe(true);
  });

  it('performs strictly on-demand update checks and detects offline extension version mismatch', async () => {
    // 1. Unit-test checkLatestRelease with mocked fetch (zero real internet calls)
    const newerRes = await checkLatestRelease({
      currentVersion: '2.3.2',
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            tag_name: 'v2.4.0',
            html_url: 'https://github.com/szybnev/chrome-browser-mcp/releases/tag/v2.4.0',
            published_at: '2026-12-01T00:00:00Z',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )) as typeof fetch,
    });
    expect(newerRes.updateAvailable).toBe(true);
    expect(newerRes.latestVersion).toBe('2.4.0');
    expect(newerRes.releaseUrl).toBe('https://github.com/szybnev/chrome-browser-mcp/releases/tag/v2.4.0');
    expect(newerRes.source).toBe('github');

    // Untrusted redirect/URL in payload must fall back to canonical GitHub Releases URL
    const upToDateRes = await checkLatestRelease({
      currentVersion: '2.3.2',
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            tag_name: 'v2.3.2',
            html_url: 'https://evil.example/phish',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )) as typeof fetch,
    });
    expect(upToDateRes.updateAvailable).toBe(false);
    expect(upToDateRes.releaseUrl).toBe(GITHUB_RELEASES_PAGE_URL);

    // 2. Broker must make zero background update checks, detect offline newer extension, and honor /internal/check-updates
    let checkCalls = 0;
    const dataDir = createTempDataDir();
    activeBroker = await startBrokerDaemon({
      port: 44199,
      dataDir,
      checkUpdates: async () => {
        checkCalls += 1;
        return {
          currentVersion: APP_VERSION,
          latestVersion: '9.9.9',
          updateAvailable: true,
          releaseUrl: 'https://github.com/szybnev/chrome-browser-mcp/releases/tag/v9.9.9',
          checkedAt: Date.now(),
          source: 'github',
        };
      },
    });

    // Initially null and zero calls made in the background
    const initialState = await activeBroker.hub.getDeckState();
    expect(initialState.updateStatus).toBeNull();
    expect(checkCalls).toBe(0);

    // Connect a mock extension reporting a newer version (offline CWS auto-update scenario)
    const ws = new WebSocket(activeBroker.config.wsUrl);
    await new Promise<void>((resolve, reject) => {
      ws.on('open', () => {
        ws.send(
          JSON.stringify({
            type: 'hello',
            token: activeBroker!.config.token,
            profile: {
              profileId: 'ext-newer',
              browserName: 'Chrome',
              label: 'Newer',
              extensionVersion: '9.8.0',
              connectedAt: Date.now(),
              lastSeenAt: Date.now(),
            },
          }),
        );
      });
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as BrokerToExtensionMessage;
        if (msg.type === 'broker.welcome') resolve();
      });
      ws.on('error', reject);
    });

    const offlineMismatchState = await activeBroker.hub.getDeckState();
    expect(offlineMismatchState.updateStatus?.source).toBe('extension');
    expect(offlineMismatchState.updateStatus?.updateAvailable).toBe(true);
    expect(offlineMismatchState.updateStatus?.latestVersion).toBe('9.8.0');
    expect(checkCalls).toBe(0);

    // Manual on-demand check via authenticated /internal/check-updates
    const manualRes = await fetch(`${activeBroker.config.brokerUrl}/internal/check-updates`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-broker-token': activeBroker.config.token,
      },
      body: '{}',
    });
    expect(manualRes.status).toBe(200);
    const manualJson = (await manualRes.json()) as { ok: boolean; data: { latestVersion: string } };
    expect(manualJson.ok).toBe(true);
    expect(manualJson.data.latestVersion).toBe('9.9.9');
    expect(checkCalls).toBe(1);

    ws.close();
  });

  it('records tab screencast end-to-end via browser_record and deck_stop_recording', async () => {
    const port = 49100 + Math.floor(Math.random() * 500);
    const dataDir = createTempDataDir();
    activeBroker = await startBrokerDaemon({ port, dataDir });

    const ext = await connectMockExtension(
      activeBroker.config.wsUrl,
      activeBroker.config.token,
      'chrome-rec',
    );

    const tinyPng =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

    ext.ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8')) as BrokerToExtensionMessage;
      if (msg.type === 'rpc.request' && msg.method === 'page.recordStart') {
        const recordingId = String(msg.params.recordingId ?? 'rec-test');
        // Emit two frames right away
        ext.ws.send(
          JSON.stringify({
            type: 'event.screencastFrame',
            recordingId,
            tabId: 77,
            data: tinyPng,
            mimeType: 'image/png',
            timestamp: Date.now(),
            width: 1280,
            height: 720,
          }),
        );
        ext.ws.send(
          JSON.stringify({
            type: 'event.screencastFrame',
            recordingId,
            tabId: 77,
            data: tinyPng,
            mimeType: 'image/png',
            timestamp: Date.now() + 180,
            width: 1280,
            height: 720,
          }),
        );
        ext.ws.send(
          JSON.stringify({
            type: 'rpc.response',
            id: msg.id,
            ok: true,
            result: {
              recordingId,
              tabId: 77,
              url: 'https://example.com/demo',
              title: 'Demo Page',
              engine: 'cdp-screencast',
            },
          }),
        );
      } else if (msg.type === 'rpc.request' && msg.method === 'page.recordStop') {
        ext.ws.send(
          JSON.stringify({
            type: 'rpc.response',
            id: msg.id,
            ok: true,
            result: { stopped: true },
          }),
        );
      }
    });

    const mcpPost = async (body: unknown) => {
      const res = await fetch(activeBroker!.config.mcpUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'x-broker-token': activeBroker!.config.token,
        },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      const dataLine = text.split('\n').find((l) => l.startsWith('data: '));
      return JSON.parse(dataLine ? dataLine.slice(6) : text);
    };

    const startRes = await mcpPost({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'browser_record',
        arguments: { action: 'start', tabId: 77, format: 'html' },
      },
    });
    expect(startRes.result?.isError).not.toBe(true);
    const recordingId = startRes.result?.structuredContent?.active?.recordingId as string;
    expect(recordingId).toBeTruthy();

    // Deck state reflects active recording
    const deckStateWhileRec = await activeBroker.hub.getDeckState();
    expect(deckStateWhileRec.activeRecording?.recordingId).toBe(recordingId);
    expect(deckStateWhileRec.activeRecording?.tabId).toBe(77);

    // Stop via browser_record
    const stopRes = await mcpPost({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'browser_record',
        arguments: { action: 'stop', recordingId },
      },
    });
    expect(stopRes.result?.isError).not.toBe(true);
    const saved = stopRes.result?.structuredContent?.recording as {
      outputPath: string;
      format: string;
      frameCount: number;
    };
    expect(saved.format).toBe('html');
    expect(saved.frameCount).toBe(2);
    expect(existsSync(saved.outputPath)).toBe(true);

    // Start second recording and stop via /internal/deck-tool (deck_stop_recording)
    await activeBroker.hub.startScreenRecording({ tabId: 77, format: 'html' });
    const deckStopRes = await fetch(`${activeBroker.config.brokerUrl}/internal/deck-tool`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-broker-token': activeBroker.config.token,
      },
      body: JSON.stringify({ name: 'deck_stop_recording', arguments: {} }),
    });
    expect(deckStopRes.status).toBe(200);
    const deckStopJson = (await deckStopRes.json()) as {
      ok: boolean;
      data: { recording?: { outputPath: string }; state?: { activeRecording: unknown } };
    };
    expect(deckStopJson.ok).toBe(true);
    expect(deckStopJson.data.recording?.outputPath).toBeTruthy();
    expect(existsSync(deckStopJson.data.recording!.outputPath)).toBe(true);
    expect(deckStopJson.data.state?.activeRecording).toBeNull();

    ext.ws.close();
  });

  it('isolates per-session profile selection across concurrent MCP clients and auto-routes by tabId', async () => {
    const port = 51000 + Math.floor(Math.random() * 1000);
    activeBroker = await startBrokerDaemon({ port, dataDir: createTempDataDir() });

    const extA = await connectMockExtension(
      activeBroker.config.wsUrl,
      activeBroker.config.token,
      'chrome-alpha',
    );
    const extB = await connectMockExtension(
      activeBroker.config.wsUrl,
      activeBroker.config.token,
      'chrome-beta',
    );

    // Register distinct tabs per profile
    extA.ws.send(
      JSON.stringify({
        type: 'event.tabs',
        tabGroupId: 10,
        allowAllTabs: true,
        tabs: [
          {
            tabId: 1001,
            windowId: 1,
            url: 'https://alpha.example.test',
            title: 'Alpha',
            active: true,
            inAgentGroup: true,
            cdpAttached: false,
          },
        ],
      }),
    );
    extB.ws.send(
      JSON.stringify({
        type: 'event.tabs',
        tabGroupId: 20,
        allowAllTabs: true,
        tabs: [
          {
            tabId: 2002,
            windowId: 2,
            url: 'https://beta.example.test',
            title: 'Beta',
            active: true,
            inAgentGroup: true,
            cdpAttached: false,
          },
        ],
      }),
    );
    await new Promise((r) => setTimeout(r, 80));

    const wireResponder = (ws: WebSocket, profileId: string, tabId: number, url: string) => {
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as {
          type: string;
          id?: string;
          method?: string;
          params?: Record<string, unknown>;
        };
        if (msg.type !== 'rpc.request' || !msg.id) return;
        if (msg.method === 'tabs.list') {
          ws.send(
            JSON.stringify({
              type: 'rpc.response',
              id: msg.id,
              ok: true,
              result: [
                {
                  tabId,
                  windowId: 1,
                  url,
                  title: profileId,
                  active: true,
                  inAgentGroup: true,
                  cdpAttached: false,
                },
              ],
            }),
          );
        } else if (msg.method === 'tabs.open') {
          ws.send(
            JSON.stringify({
              type: 'rpc.response',
              id: msg.id,
              ok: true,
              result: {
                tabId: tabId + 1,
                windowId: 1,
                url: String(msg.params?.url ?? url),
                title: 'Opened',
                active: true,
                inAgentGroup: true,
                cdpAttached: false,
              },
            }),
          );
        } else if (msg.method === 'page.read') {
          ws.send(
            JSON.stringify({
              type: 'rpc.response',
              id: msg.id,
              ok: true,
              result: {
                tabId: Number(msg.params?.tabId ?? tabId),
                url,
                origin: url,
                title: profileId,
                markdown: `content-from-${profileId}`,
                filteredHiddenCount: 0,
              },
            }),
          );
        } else if (msg.method === 'devtools.eval') {
          ws.send(
            JSON.stringify({
              type: 'rpc.response',
              id: msg.id,
              ok: true,
              result: { value: `eval:${profileId}:${String(msg.params?.expression ?? '')}` },
            }),
          );
        }
      });
    };

    wireResponder(extA.ws, 'chrome-alpha', 1001, 'https://alpha.example.test');
    wireResponder(extB.ws, 'chrome-beta', 2002, 'https://beta.example.test');

    // Disable eval approval for alias test
    await activeBroker.hub.updatePolicy({ requireApprovalForEval: false });

    const initSession = async () => {
      const res = await fetch(activeBroker!.config.mcpUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'x-broker-token': activeBroker!.config.token,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'test-client', version: '1.0.0' },
          },
        }),
      });
      expect(res.status).toBe(200);
      const sid = res.headers.get('mcp-session-id');
      expect(sid).toBeTruthy();
      await res.text();
      return sid!;
    };

    const callTool = async (sid: string | null, name: string, args: Record<string, unknown>) => {
      const headers: Record<string, string> = {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'x-broker-token': activeBroker!.config.token,
      };
      if (sid) headers['mcp-session-id'] = sid;
      const res = await fetch(activeBroker!.config.mcpUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: Math.floor(Math.random() * 10000),
          method: 'tools/call',
          params: { name, arguments: args },
        }),
      });
      expect(res.status).toBe(200);
      const text = await res.text();
      const dataLine = text.split('\n').find((l) => l.startsWith('data: '));
      return JSON.parse(dataLine ? dataLine.slice(6) : text);
    };

    // Session 1 binds to chrome-beta; Session 2 binds to chrome-alpha
    const sid1 = await initSession();
    const sid2 = await initSession();

    const sel1 = await callTool(sid1, 'browser_profiles', {
      action: 'select',
      profileId: 'chrome-beta',
    });
    expect(sel1.result?.isError).not.toBe(true);
    expect(sel1.result?.content?.[0]?.text).toContain('for this agent session');

    const sel2 = await callTool(sid2, 'browser_profiles', {
      action: 'select',
      profileId: 'chrome-alpha',
    });
    expect(sel2.result?.isError).not.toBe(true);

    // Neither session hijacked the other!
    const tabs1 = await callTool(sid1, 'browser_tabs', { action: 'list' });
    const tabs2 = await callTool(sid2, 'browser_tabs', { action: 'list' });
    expect(tabs1.result?.content?.[0]?.text).toContain('Profile: chrome-beta');
    expect(tabs1.result?.content?.[0]?.text).toContain('[2002]');
    expect(tabs2.result?.content?.[0]?.text).toContain('Profile: chrome-alpha');
    expect(tabs2.result?.content?.[0]?.text).toContain('[1001]');

    // Global default stayed on chrome-alpha (first connected)
    const profilesState = await activeBroker.hub.listProfiles();
    expect(profilesState.defaultProfileId).toBe('chrome-alpha');

    // Auto-routing by tabId: stateless call (no session, no profileId) targeting tab 2002 routes to chrome-beta!
    const readBeta = await callTool(null, 'browser_read', { tabId: 2002 });
    expect(readBeta.result?.isError).not.toBe(true);
    expect(readBeta.result?.content?.[0]?.text).toContain('content-from-chrome-beta');

    // Schema aliases: browser_tabs(action="new") -> tabs.open with profileId; browser_eval({ code })
    const openAlias = await callTool(sid1, 'browser_tabs', {
      action: 'new',
      url: 'https://beta.example.test/new',
    });
    expect(openAlias.result?.isError).not.toBe(true);
    expect(openAlias.result?.content?.[0]?.text).toContain('"profileId": "chrome-beta"');

    const evalAlias = await callTool(sid2, 'browser_eval', { code: '1+1', tabId: 1001 });
    expect(evalAlias.result?.isError).not.toBe(true);
    expect(evalAlias.result?.content?.[0]?.text).toContain('eval:chrome-alpha:1+1');

    extA.ws.close();
    extB.ws.close();
  });

  it('auto-recovers RemoteBrokerHub via onConnectionLost when broker restarts', async () => {
    const port = 55000 + Math.floor(Math.random() * 4000);
    const dataDir = createTempDataDir();
    activeBroker = await startBrokerDaemon({ port, dataDir });
    const { brokerUrl, token } = activeBroker.config;

    // Shut down broker to simulate idle-exit / restart while stdio shim is still alive
    await activeBroker.close();
    activeBroker = null;

    let recoveryCalls = 0;
    const remoteHub = new RemoteBrokerHub(brokerUrl, token, async () => {
      recoveryCalls++;
      activeBroker = await startBrokerDaemon({ port, dataDir });
    });

    // Two concurrent calls should trigger single-flight recovery once and both succeed
    const [p1, p2] = await Promise.all([remoteHub.listProfiles(), remoteHub.listProfiles()]);
    expect(recoveryCalls).toBe(1);
    expect(p1.profiles).toEqual([]);
    expect(p2.profiles).toEqual([]);
  });
});
