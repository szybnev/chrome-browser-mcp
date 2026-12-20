import { randomUUID, timingSafeEqual } from 'node:crypto';
import {
  type ActivePolicyBundleStatus,
  type ActivityEvent,
  APP_VERSION,
  type ApprovalRequest,
  type BrokerToExtensionMessage,
  type BrowserProfileInfo,
  type ConsoleEntry,
  compareSemver,
  type DeckState,
  type ExtensionRpcMethod,
  type ExtensionToBrokerMessage,
  isUrlBlocked,
  isUrlReadOnly,
  type NetworkEntry,
  type PageSnapshot,
  type PendingDialog,
  type PickedElement,
  type RecordedWorkflow,
  type RiskLevel,
  type ScreenRecordingEngine,
  type ScreenRecordingFormat,
  type ScreenRecordingResult,
  type ScreenRecordingStatus,
  type ScreenshotRecord,
  type SecurityPolicy,
  SecurityPolicySchema,
  type SignedPolicyBundle,
  type TabInfo,
  type UpdateCheckStatus,
} from '@chrome-browser-mcp/protocol';
import type { WebSocket } from 'ws';
import { renderAuditHtml, renderAuditJson } from './audit-exporter.js';
import {
  loadPersistedPolicy,
  loadPersistedWorkflows,
  savePersistedPolicy,
  savePersistedWorkflows,
} from './config.js';
import {
  applyPolicyBundle,
  buildPolicyBundleStatus,
  clearActivePolicyBundle,
  loadActivePolicyBundle,
  loadTrustedSigners,
  saveActivePolicyBundle,
  verifyPolicyBundle,
} from './policy-bundle.js';
import { ScreenRecorderManager } from './screen-recorder.js';
import { resolveSecretRef } from './secrets.js';
import { checkLatestRelease, GITHUB_RELEASES_PAGE_URL } from './update-checker.js';

export const SERVER_VERSION = APP_VERSION;
const MAX_ACTIVITY = 300;
const MAX_CONSOLE = 150;
const MAX_NETWORK = 150;
const APPROVAL_TIMEOUT_MS = 120_000;
const DEFAULT_RPC_TIMEOUT_MS = 30_000;

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

interface PendingApprovalEntry {
  request: ApprovalRequest;
  resolve: (approved: boolean) => void;
  timer: NodeJS.Timeout;
}

interface ConnectedProfile {
  info: BrowserProfileInfo;
  ws: WebSocket;
  tabs: TabInfo[];
  pending: Map<string, PendingRpc>;
}

export interface BrowserHubInterface {
  getDeckState(): Promise<DeckState>;
  listProfiles(): Promise<{ defaultProfileId: string | null; profiles: BrowserProfileInfo[] }>;
  selectDefaultProfile(profileId: string): Promise<BrowserProfileInfo>;
  setPaused(paused: boolean): Promise<{ paused: boolean }>;
  updatePolicy(patch: Partial<SecurityPolicy>): Promise<SecurityPolicy>;
  resolveApproval(approvalId: string, decision: 'approved' | 'rejected'): Promise<ApprovalRequest | null>;
  callExtension<T = unknown>(
    method: ExtensionRpcMethod,
    params?: Record<string, unknown>,
    options?: {
      profileId?: string;
      profileIdSource?: 'explicit' | 'session';
      timeoutMs?: number;
      toolLabel?: string;
      skipPauseCheck?: boolean;
    },
  ): Promise<{ profileId: string; data: T }>;
  checkUrlPolicy(url: string): { blocked: boolean; reason?: string };
  checkReadOnlyPolicy(url: string): { readOnly: boolean; reason?: string };
  requestApprovalIfNeeded(args: {
    profileId: string;
    tabId?: number;
    origin: string;
    action: string;
    reason: string;
    risk: RiskLevel;
    preview: string;
    kind: 'eval' | 'password' | 'payment' | 'upload' | 'read-only-override' | 'dialog';
  }): Promise<void>;
  resolveSecret(secretRef: string): Promise<{ value: string; maskedLabel: string }>;
  exportAudit(format: 'json' | 'html'): Promise<{ contentType: string; content: string; eventCount: number }>;
  getTabUrl(profileId: string, tabId?: number): string | undefined;
  getLiveTabUrl(profileId?: string, tabId?: number): Promise<string | undefined>;
  getLivePolicy(): Promise<SecurityPolicy>;
  createPairingPin(): Promise<{ pin: string; expiresAt: number }>;
  checkForUpdates(): Promise<UpdateCheckStatus>;
  getPreviousSnapshot(profileId: string, tabId: number): PageSnapshot | undefined;
  rememberSnapshot(profileId: string, snapshot: PageSnapshot): void;
  recordScreenshot(record: ScreenshotRecord): void;
  getConsoleEntries(tabId?: number, level?: string, limit?: number): ConsoleEntry[];
  getNetworkEntries(tabId?: number, onlyFailed?: boolean, limit?: number): NetworkEntry[];
  clearDiagnostics(target: 'console' | 'network' | 'screenshot' | 'picked' | 'all'): Promise<void>;
  startScreenRecording(options?: {
    profileId?: string;
    tabId?: number;
    format?: ScreenRecordingFormat;
    outputPath?: string;
    quality?: number;
    maxWidth?: number;
    maxHeight?: number;
    everyNthFrame?: number;
    fallbackFps?: number;
    maxDurationSec?: number;
    maxFrames?: number;
  }): Promise<ScreenRecordingStatus>;
  stopScreenRecording(options?: {
    recordingId?: string;
    format?: ScreenRecordingFormat;
    outputPath?: string;
    reason?: string;
  }): Promise<ScreenRecordingResult>;
  getScreenRecordingStatus(): Promise<{
    active: ScreenRecordingStatus | null;
    recent: ScreenRecordingResult[];
    ffmpegAvailable: boolean;
  }>;
  listWorkflows(): Promise<RecordedWorkflow[]>;
  deleteWorkflow(workflowId: string): Promise<boolean>;
  getPolicy(): SecurityPolicy;
  isPaused(): boolean;
}

export class BrowserBrokerHub implements BrowserHubInterface {
  private profiles = new Map<string, ConnectedProfile>();
  private defaultProfileId: string | null = null;
  private paused = false;
  private policy: SecurityPolicy;
  private workflows: RecordedWorkflow[];
  private activity: ActivityEvent[] = [];
  private consoleBuffer: ConsoleEntry[] = [];
  private networkBuffer: NetworkEntry[] = [];
  private snapshots = new Map<string, PageSnapshot>();
  private latestScreenshot: ScreenshotRecord | null = null;
  private pendingApprovals = new Map<string, PendingApprovalEntry>();
  private pendingDialogs = new Map<string, PendingDialog>();
  private approvedEvalOrigins = new Set<string>();
  private pinFactory: (() => { pin: string; expiresAt: number }) | null = null;
  private lastUpdateStatus: UpdateCheckStatus | null = null;
  private updateChecker: (() => Promise<UpdateCheckStatus>) | null = null;
  private screenRecorder: ScreenRecorderManager;
  private activePolicyBundle: SignedPolicyBundle | null = null;
  private activePolicyBundleStatus: ActivePolicyBundleStatus | null = null;
  private lastPickedElement: PickedElement | null = null;
  private pickerActiveTabId: number | null = null;

  constructor(
    private readonly dataDir: string,
    private readonly brokerUrl: string,
    private readonly token: string,
  ) {
    this.policy = loadPersistedPolicy(dataDir);
    this.workflows = loadPersistedWorkflows(dataDir);
    this.screenRecorder = new ScreenRecorderManager(dataDir);
    this.loadVerifiedPolicyBundle();
  }

  private loadVerifiedPolicyBundle(): void {
    const stored = loadActivePolicyBundle(this.dataDir);
    if (!stored) return;
    const signers = loadTrustedSigners(this.dataDir);
    const verified = verifyPolicyBundle(stored, signers);
    if (!verified.valid || !verified.bundle) {
      return;
    }
    const applied = applyPolicyBundle(this.policy, verified.bundle);
    this.activePolicyBundle = verified.bundle;
    this.activePolicyBundleStatus = buildPolicyBundleStatus(verified.bundle, applied.lockedFields);
    this.policy = applied.policy;
  }

  getActivePolicyBundleStatus(): ActivePolicyBundleStatus | null {
    return this.activePolicyBundleStatus;
  }

  async importPolicyBundle(rawBundle: unknown): Promise<{
    policy: SecurityPolicy;
    status: ActivePolicyBundleStatus;
  }> {
    const signers = loadTrustedSigners(this.dataDir);
    const verified = verifyPolicyBundle(rawBundle, signers, this.activePolicyBundle);
    if (!verified.valid || !verified.bundle) {
      throw new Error(verified.error || 'Signed policy bundle verification failed');
    }
    const applied = applyPolicyBundle(this.policy, verified.bundle);
    this.activePolicyBundle = verified.bundle;
    this.activePolicyBundleStatus = buildPolicyBundleStatus(verified.bundle, applied.lockedFields);
    this.policy = applied.policy;
    saveActivePolicyBundle(this.dataDir, verified.bundle);
    savePersistedPolicy(this.dataDir, this.policy);
    this.broadcastEvent('policy.updated', this.policy);
    return { policy: this.policy, status: this.activePolicyBundleStatus };
  }

  async clearPolicyBundle(): Promise<SecurityPolicy> {
    this.activePolicyBundle = null;
    this.activePolicyBundleStatus = null;
    clearActivePolicyBundle(this.dataDir);
    this.broadcastEvent('policy.updated', this.policy);
    return this.policy;
  }

  abortActiveRecording(): void {
    this.screenRecorder.abortActiveSession();
  }

  setPinFactory(fn: () => { pin: string; expiresAt: number }): void {
    this.pinFactory = fn;
  }

  setUpdateChecker(fn: () => Promise<UpdateCheckStatus>): void {
    this.updateChecker = fn;
  }

  async checkForUpdates(): Promise<UpdateCheckStatus> {
    const checker = this.updateChecker ?? (() => checkLatestRelease({ currentVersion: SERVER_VERSION }));
    const status = await checker();
    this.lastUpdateStatus = status;
    return status;
  }

  async createPairingPin(): Promise<{ pin: string; expiresAt: number }> {
    if (!this.pinFactory) {
      throw new Error('Pairing PIN generation is only available on the running broker daemon.');
    }
    return this.pinFactory();
  }

  getPolicy(): SecurityPolicy {
    return this.policy;
  }

  async getLivePolicy(): Promise<SecurityPolicy> {
    return this.policy;
  }

  async getLiveTabUrl(profileId?: string, tabId?: number): Promise<string | undefined> {
    if (profileId) {
      const direct = this.getTabUrl(profileId, tabId);
      if (direct !== undefined) return direct;
    }
    if (tabId !== undefined) {
      const owner = this.findProfileByTabId(tabId);
      if (owner) {
        return this.getTabUrl(owner.info.profileId, tabId);
      }
    }
    const id = profileId || this.defaultProfileId;
    if (!id) return undefined;
    return this.getTabUrl(id, tabId);
  }

  isPaused(): boolean {
    return this.paused;
  }

  verifyToken(candidate: string): boolean {
    if (typeof candidate !== 'string' || !candidate) return false;
    const a = Buffer.from(candidate, 'utf8');
    const b = Buffer.from(this.token, 'utf8');
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  }

  isSocketRegistered(ws: WebSocket): boolean {
    return this.findBySocket(ws) !== undefined;
  }

  // -------------------------------------------------------------------------
  // WebSocket Extension Registration & Messaging
  // -------------------------------------------------------------------------

  registerExtension(ws: WebSocket, profile: BrowserProfileInfo): void {
    const existing = this.profiles.get(profile.profileId);
    if (existing && existing.ws !== ws) {
      for (const req of existing.pending.values()) {
        clearTimeout(req.timer);
        req.reject(new Error('Extension reconnected'));
      }
      try {
        existing.ws.close(4002, 'Replaced by new connection');
      } catch {
        // ignore
      }
    }

    const now = Date.now();
    const entry: ConnectedProfile = {
      info: {
        ...profile,
        connectedAt: profile.connectedAt || now,
        lastSeenAt: now,
      },
      ws,
      tabs: [],
      pending: new Map(),
    };
    this.profiles.set(profile.profileId, entry);

    if (!this.defaultProfileId || !this.profiles.has(this.defaultProfileId)) {
      this.defaultProfileId = profile.profileId;
    }

    this.sendToSocket(ws, {
      type: 'broker.welcome',
      brokerVersion: SERVER_VERSION,
      policy: this.policy,
      paused: this.paused,
    });

    this.pushActivity({
      profileId: profile.profileId,
      tool: 'connection',
      summary: `Connected ${profile.browserName} (${profile.label})`,
      status: 'ok',
      engine: 'broker',
    });

    // Sync pending approvals immediately
    this.broadcastApprovals();
  }

  unregisterExtension(ws: WebSocket): void {
    for (const [profileId, entry] of this.profiles.entries()) {
      if (entry.ws === ws) {
        for (const req of entry.pending.values()) {
          clearTimeout(req.timer);
          req.reject(new Error(`Browser profile "${profileId}" disconnected`));
        }
        this.profiles.delete(profileId);
        if (this.defaultProfileId === profileId) {
          this.defaultProfileId = this.profiles.keys().next().value ?? null;
        }
        if (this.screenRecorder.getActiveProfileId() === profileId) {
          void this.finalizeRecordingFromExtensionEvent(
            undefined,
            `Browser profile "${profileId}" disconnected`,
          );
        }
        this.pushActivity({
          profileId,
          tool: 'connection',
          summary: `Disconnected ${entry.info.browserName} (${entry.info.label})`,
          status: 'error',
          engine: 'broker',
        });
        break;
      }
    }
  }

  handleExtensionMessage(ws: WebSocket, msg: ExtensionToBrokerMessage): void {
    if (msg.type === 'hello') {
      if (!this.verifyToken(msg.token)) {
        ws.close(4001, 'Invalid pairing token');
        return;
      }
      this.registerExtension(ws, msg.profile);
      return;
    }

    const entry = this.findBySocket(ws);
    if (!entry) {
      ws.close(4003, 'Handshake required');
      return;
    }
    entry.info.lastSeenAt = Date.now();

    switch (msg.type) {
      case 'ping':
        this.sendToSocket(ws, { type: 'pong', ts: Date.now() });
        break;

      case 'rpc.response': {
        const pending = entry.pending.get(msg.id);
        if (!pending) return;
        entry.pending.delete(msg.id);
        clearTimeout(pending.timer);
        if (msg.ok) {
          pending.resolve(msg.result);
        } else {
          pending.reject(new Error(msg.error || `Extension RPC failed (${msg.errorCode ?? 'UNKNOWN'})`));
        }
        break;
      }

      case 'event.tabs':
        entry.tabs = msg.tabs;
        entry.info.tabGroupId = msg.tabGroupId;
        entry.info.allowAllTabs = msg.allowAllTabs;
        entry.info.tabCount = msg.tabs.length;
        break;

      case 'event.console':
        this.consoleBuffer.push(msg.entry);
        if (this.consoleBuffer.length > MAX_CONSOLE) {
          this.consoleBuffer.splice(0, this.consoleBuffer.length - MAX_CONSOLE);
        }
        break;

      case 'event.network':
        this.networkBuffer.push(msg.entry);
        if (this.networkBuffer.length > MAX_NETWORK) {
          this.networkBuffer.splice(0, this.networkBuffer.length - MAX_NETWORK);
        }
        break;

      case 'event.approvalDecision':
        void this.resolveApproval(msg.approvalId, msg.decision);
        break;

      case 'event.paused':
        this.paused = msg.paused;
        this.broadcastEvent('paused.updated', { paused: this.paused });
        break;

      case 'event.policy': {
        const candidate = SecurityPolicySchema.parse(msg.policy);
        const applied = applyPolicyBundle(candidate, this.activePolicyBundle);
        this.policy = applied.policy;
        savePersistedPolicy(this.dataDir, this.policy);
        this.broadcastEvent('policy.updated', this.policy);
        break;
      }

      case 'event.elementPicked': {
        this.lastPickedElement = {
          ...msg.element,
          profileId: msg.element.profileId || entry.info.profileId,
        };
        this.pickerActiveTabId = null;
        this.pushActivity({
          profileId: entry.info.profileId,
          tabId: msg.element.tabId,
          url: msg.element.url,
          tool: 'element_picker',
          summary: `Picked <${msg.element.tag}> ${msg.element.selector}`,
          status: 'ok',
          engine: 'content-script',
        });
        break;
      }

      case 'event.pickerState': {
        this.pickerActiveTabId = msg.active ? msg.tabId : null;
        break;
      }

      case 'event.workflowSaved': {
        const idx = this.workflows.findIndex((w) => w.id === msg.workflow.id);
        if (idx >= 0) {
          this.workflows[idx] = msg.workflow;
        } else {
          this.workflows.unshift(msg.workflow);
        }
        savePersistedWorkflows(this.dataDir, this.workflows);
        this.pushActivity({
          profileId: entry.info.profileId,
          tool: 'workflow_recorder',
          summary: `Recorded workflow "${msg.workflow.name}" (${msg.workflow.steps.length} steps)`,
          status: 'ok',
          engine: 'content-script',
        });
        break;
      }

      case 'event.workflowDeleted':
        this.workflows = this.workflows.filter((w) => w.id !== msg.workflowId);
        savePersistedWorkflows(this.dataDir, this.workflows);
        break;

      case 'event.dialog': {
        const key = `${entry.info.profileId}:${msg.tabId}`;
        if (msg.dialog) {
          this.pendingDialogs.set(key, msg.dialog);
        } else {
          this.pendingDialogs.delete(key);
        }
        break;
      }

      case 'event.screencastFrame': {
        this.screenRecorder.appendFrame({
          recordingId: msg.recordingId,
          tabId: msg.tabId,
          data: msg.data,
          mimeType: msg.mimeType,
          timestamp: msg.timestamp,
          width: msg.width,
          height: msg.height,
        });
        break;
      }

      case 'event.recordingStopped': {
        void this.finalizeRecordingFromExtensionEvent(msg.recordingId, msg.reason);
        break;
      }
    }
  }

  // -------------------------------------------------------------------------
  // Profile & RPC Operations
  // -------------------------------------------------------------------------

  private findBySocket(ws: WebSocket): ConnectedProfile | undefined {
    for (const entry of this.profiles.values()) {
      if (entry.ws === ws) return entry;
    }
    return undefined;
  }

  private findProfileByTabId(tabId: number): ConnectedProfile | undefined {
    let matched: ConnectedProfile | undefined;
    for (const entry of this.profiles.values()) {
      if (entry.tabs.some((t) => t.tabId === tabId)) {
        if (matched) {
          // Ambiguous across multiple profiles — do not guess
          return undefined;
        }
        matched = entry;
      }
    }
    return matched;
  }

  private resolveProfile(
    profileId?: string,
    tabId?: number,
    profileIdSource?: 'explicit' | 'session',
  ): ConnectedProfile {
    // 1. Explicit profileId passed directly by the caller always takes strict precedence
    if (profileId && profileIdSource !== 'session') {
      const found = this.profiles.get(profileId);
      if (!found) {
        const available = [...this.profiles.keys()].join(', ') || 'none';
        throw new Error(`Browser profile "${profileId}" is not connected. Connected profiles: ${available}`);
      }
      return found;
    }

    // 2. Session-bound profileId: prefer it, unless tabId unambiguously belongs to another connected profile
    if (profileId && profileIdSource === 'session') {
      const sessionEntry = this.profiles.get(profileId);
      if (sessionEntry) {
        if (tabId !== undefined && !sessionEntry.tabs.some((t) => t.tabId === tabId)) {
          const tabOwner = this.findProfileByTabId(tabId);
          if (tabOwner) return tabOwner;
        }
        return sessionEntry;
      }
      // Session profile disconnected: try tabId auto-routing before falling back to global default
      if (tabId !== undefined) {
        const tabOwner = this.findProfileByTabId(tabId);
        if (tabOwner) return tabOwner;
      }
    }

    // 3. No explicit profileId: if tabId is provided and not in defaultProfileId, auto-route to owning profile
    if (tabId !== undefined) {
      const defEntry = this.defaultProfileId ? this.profiles.get(this.defaultProfileId) : undefined;
      if (defEntry?.tabs.some((t) => t.tabId === tabId)) {
        return defEntry;
      }
      const tabOwner = this.findProfileByTabId(tabId);
      if (tabOwner) return tabOwner;
    }

    // 4. Fallback to global default profile
    const id = this.defaultProfileId;
    if (!id) {
      throw new Error(
        `No Chrome Browser MCP extension is connected. Open Chrome, load the extension, and pair via ${this.brokerUrl}/pair.`,
      );
    }
    const found = this.profiles.get(id);
    if (!found) {
      const available = [...this.profiles.keys()].join(', ') || 'none';
      throw new Error(`Browser profile "${id}" is not connected. Connected profiles: ${available}`);
    }
    return found;
  }

  async listProfiles(): Promise<{ defaultProfileId: string | null; profiles: BrowserProfileInfo[] }> {
    return {
      defaultProfileId: this.defaultProfileId,
      profiles: [...this.profiles.values()].map((p) => ({
        ...p.info,
        paused: this.paused,
      })),
    };
  }

  async selectDefaultProfile(profileId: string): Promise<BrowserProfileInfo> {
    const found = this.resolveProfile(profileId);
    this.defaultProfileId = found.info.profileId;
    return found.info;
  }

  async setPaused(paused: boolean): Promise<{ paused: boolean }> {
    this.paused = paused;
    this.broadcastEvent('paused.updated', { paused });
    for (const entry of this.profiles.values()) {
      entry.info.paused = paused;
    }
    if (paused && this.screenRecorder.getActiveStatus()) {
      void this.stopScreenRecording({ reason: 'Stopped automatically because automation was paused' }).catch(
        () => {},
      );
    }
    this.pushActivity({
      profileId: this.defaultProfileId ?? 'broker',
      tool: 'pause',
      summary: paused ? 'Automation PAUSED by user' : 'Automation RESUMED',
      status: paused ? 'blocked' : 'ok',
      engine: 'broker',
    });
    return { paused };
  }

  async updatePolicy(patch: Partial<SecurityPolicy>): Promise<SecurityPolicy> {
    const candidate = SecurityPolicySchema.parse({ ...this.policy, ...patch });
    const applied = applyPolicyBundle(candidate, this.activePolicyBundle);
    this.policy = applied.policy;
    if (this.activePolicyBundle && this.activePolicyBundleStatus) {
      this.activePolicyBundleStatus = {
        ...this.activePolicyBundleStatus,
        lockedFields: applied.lockedFields,
      };
    }
    savePersistedPolicy(this.dataDir, this.policy);
    this.broadcastEvent('policy.updated', this.policy);
    return this.policy;
  }

  checkUrlPolicy(url: string): { blocked: boolean; reason?: string } {
    return isUrlBlocked(url, this.policy.blockedDomains, this.policy.allowedDomains);
  }

  checkReadOnlyPolicy(url: string): { readOnly: boolean; reason?: string } {
    return isUrlReadOnly(url, this.policy.readOnlyDomains);
  }

  getTabUrl(profileId: string, tabId?: number): string | undefined {
    const profile = this.profiles.get(profileId);
    if (!profile) return undefined;
    if (tabId !== undefined) {
      return profile.tabs.find((t) => t.tabId === tabId)?.url;
    }
    return profile.tabs.find((t) => t.active && t.inAgentGroup)?.url ?? profile.tabs[0]?.url;
  }

  async resolveSecret(secretRef: string): Promise<{ value: string; maskedLabel: string }> {
    return await resolveSecretRef(secretRef, this.dataDir);
  }

  async exportAudit(
    format: 'json' | 'html',
  ): Promise<{ contentType: string; content: string; eventCount: number }> {
    const payload = {
      exportedAt: new Date().toISOString(),
      brokerVersion: SERVER_VERSION,
      profiles: [...this.profiles.values()].map((p) => ({ ...p.info, paused: this.paused })),
      policySummary: {
        scopeMode: this.policy.scopeMode,
        promptInjectionShield: this.policy.promptInjectionShield,
        blockedDomainsCount: this.policy.blockedDomains.length,
        readOnlyDomainsCount: this.policy.readOnlyDomains.length,
        cdpProxyEnabled: this.policy.cdpProxyEnabled,
      },
      events: [...this.activity].reverse(),
    };
    if (format === 'html') {
      return {
        contentType: 'text/html; charset=utf-8',
        content: renderAuditHtml(payload),
        eventCount: payload.events.length,
      };
    }
    return {
      contentType: 'application/json; charset=utf-8',
      content: renderAuditJson(payload),
      eventCount: payload.events.length,
    };
  }

  async requestApprovalIfNeeded(args: {
    profileId: string;
    tabId?: number;
    origin: string;
    action: string;
    reason: string;
    risk: RiskLevel;
    preview: string;
    kind: 'eval' | 'password' | 'payment' | 'upload' | 'read-only-override' | 'dialog';
  }): Promise<void> {
    const isConcreteHttpOrigin = /^https?:\/\/[^/\s]+$/i.test(args.origin);
    const needsApproval =
      (args.kind === 'eval' &&
        this.policy.requireApprovalForEval &&
        (!isConcreteHttpOrigin || !this.approvedEvalOrigins.has(args.origin))) ||
      (args.kind === 'password' && this.policy.requireApprovalForPasswords) ||
      (args.kind === 'payment' && this.policy.requireApprovalForPayments) ||
      (args.kind === 'upload' && this.policy.requireApprovalForUploads) ||
      (args.kind === 'dialog' && this.policy.dialogPolicy === 'approval') ||
      args.kind === 'read-only-override';

    if (!needsApproval) return;

    const id = randomUUID().slice(0, 8);
    const request: ApprovalRequest = {
      id,
      profileId: args.profileId,
      tabId: args.tabId,
      origin: args.origin,
      action: args.action,
      reason: args.reason,
      risk: args.risk,
      preview: args.preview.slice(0, 300),
      createdAt: Date.now(),
      status: 'pending',
    };

    const approved = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        const entry = this.pendingApprovals.get(id);
        if (entry) {
          entry.request.status = 'expired';
          this.pendingApprovals.delete(id);
          this.broadcastApprovals();
        }
        resolve(false);
      }, APPROVAL_TIMEOUT_MS);

      this.pendingApprovals.set(id, { request, resolve, timer });
      this.broadcastApprovals();
    });

    if (!approved) {
      this.pushActivity({
        profileId: args.profileId,
        tabId: args.tabId,
        tool: args.action,
        summary: `Blocked/rejected: ${args.reason}`,
        status: 'blocked',
        engine: 'broker',
      });
      throw new Error(
        `Action "${args.action}" was rejected or timed out waiting for user approval (${args.reason}). Approve in Chrome Side Panel or Antigravity Browser Deck.`,
      );
    }

    // Never cache 'active-tab', 'null', or non-http(s) opaque origins
    if (args.kind === 'eval' && isConcreteHttpOrigin) {
      this.approvedEvalOrigins.add(args.origin);
    }
  }

  async resolveApproval(
    approvalId: string,
    decision: 'approved' | 'rejected',
  ): Promise<ApprovalRequest | null> {
    const entry = this.pendingApprovals.get(approvalId);
    if (!entry) return null;
    clearTimeout(entry.timer);
    entry.request.status = decision;
    this.pendingApprovals.delete(approvalId);
    entry.resolve(decision === 'approved');
    this.broadcastApprovals();
    return entry.request;
  }

  async callExtension<T = unknown>(
    method: ExtensionRpcMethod,
    params: Record<string, unknown> = {},
    options?: {
      profileId?: string;
      profileIdSource?: 'explicit' | 'session';
      timeoutMs?: number;
      toolLabel?: string;
      skipPauseCheck?: boolean;
    },
  ): Promise<{ profileId: string; data: T }> {
    if (this.paused && !options?.skipPauseCheck) {
      throw new Error(
        'Browser automation is currently PAUSED by the user. Resume in Chrome Side Panel or Antigravity Browser Deck to continue.',
      );
    }

    const tabId = typeof params.tabId === 'number' ? params.tabId : undefined;
    const profile = this.resolveProfile(options?.profileId, tabId, options?.profileIdSource);
    const id = randomUUID();
    const timeoutMs = options?.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
    const startedAt = Date.now();

    // Resolve Zero-Secret Autofill references strictly inside BrowserBrokerHub (never over HTTP)
    // and remember resolved values solely to scrub them from any returned snapshot/error!
    const resolvedSecrets: string[] = [];
    let effectiveParams = params;
    if (method === 'page.act' && Array.isArray(params.steps)) {
      const stepsCopy: Array<Record<string, unknown>> = [];
      for (const rawStep of params.steps) {
        if (rawStep && typeof rawStep === 'object') {
          const step = { ...(rawStep as Record<string, unknown>) };
          if (
            (step.kind === 'fill' || step.kind === 'type') &&
            typeof step.secretRef === 'string' &&
            step.secretRef.trim().length > 0
          ) {
            const secret = await this.resolveSecret(step.secretRef);
            if (secret.value.length >= 3) {
              resolvedSecrets.push(secret.value);
            }
            if (step.kind === 'fill') {
              step.value = secret.value;
            } else {
              step.text = secret.value;
            }
            step.isSecret = true;
            step.secretRef = undefined;
          }
          stepsCopy.push(step);
        }
      }
      effectiveParams = { ...params, steps: stepsCopy };
    }

    const scrubValue = (input: unknown): unknown => {
      if (resolvedSecrets.length === 0) return input;
      if (typeof input === 'string') {
        let out = input;
        for (const s of resolvedSecrets) {
          if (out.includes(s)) out = out.replaceAll(s, '[REDACTED_SECRET]');
        }
        return out;
      }
      if (Array.isArray(input)) return input.map((item) => scrubValue(item));
      if (input && typeof input === 'object') {
        const res: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
          res[k] = scrubValue(v);
        }
        return res;
      }
      return input;
    };

    const resultPromise = new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        profile.pending.delete(id);
        reject(new Error(`Extension RPC "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      profile.pending.set(id, {
        resolve: (val) => resolve(scrubValue(val) as T),
        reject: (err) => {
          const msg = scrubValue(err.message) as string;
          reject(new Error(msg));
        },
        timer,
      });

      this.sendToSocket(profile.ws, {
        type: 'rpc.request',
        id,
        method,
        params: effectiveParams,
      });
    });

    try {
      const data = await resultPromise;
      if (options?.toolLabel) {
        this.pushActivity({
          profileId: profile.info.profileId,
          tabId,
          tool: options.toolLabel,
          summary: `${method}${tabId ? ` (tab ${tabId})` : ''}`,
          status: 'ok',
          durationMs: Date.now() - startedAt,
        });
      }
      return { profileId: profile.info.profileId, data };
    } catch (err) {
      if (options?.toolLabel) {
        this.pushActivity({
          profileId: profile.info.profileId,
          tabId,
          tool: options.toolLabel,
          summary: err instanceof Error ? err.message : String(err),
          status: 'error',
          durationMs: Date.now() - startedAt,
        });
      }
      throw err;
    }
  }

  // -------------------------------------------------------------------------
  // State Helpers for Diffs, Screenshots, DevTools & Deck UI
  // -------------------------------------------------------------------------

  getPreviousSnapshot(profileId: string, tabId: number): PageSnapshot | undefined {
    return this.snapshots.get(`${profileId}:${tabId}`);
  }

  rememberSnapshot(profileId: string, snapshot: PageSnapshot): void {
    this.snapshots.set(`${profileId}:${snapshot.tabId}`, snapshot);
  }

  recordScreenshot(record: ScreenshotRecord): void {
    this.latestScreenshot = record;
  }

  getConsoleEntries(tabId?: number, level?: string, limit = 50): ConsoleEntry[] {
    let items = this.consoleBuffer;
    if (tabId !== undefined) {
      items = items.filter((e) => e.tabId === tabId);
    }
    if (level && level !== 'all') {
      items = items.filter((e) => e.level === level);
    }
    return items.slice(-limit);
  }

  getNetworkEntries(tabId?: number, onlyFailed = false, limit = 50): NetworkEntry[] {
    let items = this.networkBuffer;
    if (tabId !== undefined) {
      items = items.filter((e) => e.tabId === tabId);
    }
    if (onlyFailed) {
      items = items.filter((e) => e.failed || (e.status !== undefined && e.status >= 400));
    }
    return items.slice(-limit);
  }

  async listWorkflows(): Promise<RecordedWorkflow[]> {
    return this.workflows;
  }

  async deleteWorkflow(workflowId: string): Promise<boolean> {
    const before = this.workflows.length;
    this.workflows = this.workflows.filter((w) => w.id !== workflowId);
    if (this.workflows.length !== before) {
      savePersistedWorkflows(this.dataDir, this.workflows);
      return true;
    }
    return false;
  }

  async clearDiagnostics(target: 'console' | 'network' | 'screenshot' | 'picked' | 'all'): Promise<void> {
    if (target === 'console' || target === 'all') {
      this.consoleBuffer = [];
    }
    if (target === 'network' || target === 'all') {
      this.networkBuffer = [];
    }
    if (target === 'screenshot' || target === 'all') {
      this.latestScreenshot = null;
    }
    if (target === 'picked' || target === 'all') {
      this.lastPickedElement = null;
    }
  }

  async startScreenRecording(options?: {
    profileId?: string;
    tabId?: number;
    format?: ScreenRecordingFormat;
    outputPath?: string;
    quality?: number;
    maxWidth?: number;
    maxHeight?: number;
    everyNthFrame?: number;
    fallbackFps?: number;
    maxDurationSec?: number;
    maxFrames?: number;
  }): Promise<ScreenRecordingStatus> {
    if (this.paused) {
      throw new Error(
        'Browser automation is currently PAUSED by the user. Resume in Chrome Side Panel or Browser Control Deck to start recording.',
      );
    }
    const profile = this.resolveProfile(options?.profileId);
    const recordingId = randomUUID().slice(0, 12);
    const format: ScreenRecordingFormat = options?.format ?? 'auto';
    const maxDurationSec = options?.maxDurationSec ?? 60;
    const maxFrames = options?.maxFrames ?? 600;

    await this.screenRecorder.beginSession({
      recordingId,
      profileId: profile.info.profileId,
      tabId: options?.tabId ?? -1,
      engine: 'cdp-screencast',
      format,
      outputPath: options?.outputPath,
      maxDurationSec,
      maxFrames,
    });

    try {
      const { data } = await this.callExtension<{
        recordingId: string;
        tabId: number;
        url?: string;
        title?: string;
        engine: ScreenRecordingEngine;
      }>(
        'page.recordStart',
        {
          recordingId,
          tabId: options?.tabId,
          quality: options?.quality ?? 75,
          maxWidth: options?.maxWidth ?? 1280,
          maxHeight: options?.maxHeight ?? 720,
          everyNthFrame: options?.everyNthFrame ?? 1,
          fallbackFps: options?.fallbackFps ?? 2,
          maxDurationSec,
          maxFrames,
        },
        { profileId: profile.info.profileId, toolLabel: 'browser_record' },
      );

      const updated = this.screenRecorder.updateSessionMeta(recordingId, {
        tabId: data.tabId,
        url: data.url,
        title: data.title,
        engine: data.engine,
      });

      this.pushActivity({
        profileId: profile.info.profileId,
        tabId: data.tabId,
        url: data.url,
        tool: 'browser_record',
        summary: `Started screen recording (${data.engine}) on tab ${data.tabId}`,
        status: 'running',
        engine: data.engine === 'cdp-screencast' ? 'cdp' : 'broker',
      });

      return (
        updated ?? {
          recordingId,
          profileId: profile.info.profileId,
          tabId: data.tabId,
          url: data.url,
          title: data.title,
          engine: data.engine,
          startedAt: Date.now(),
          durationMs: 0,
          frameCount: 0,
          totalBytes: 0,
          maxDurationSec,
          maxFrames,
          format,
        }
      );
    } catch (err) {
      this.screenRecorder.abortActiveSession();
      throw err;
    }
  }

  async stopScreenRecording(options?: {
    recordingId?: string;
    format?: ScreenRecordingFormat;
    outputPath?: string;
    reason?: string;
  }): Promise<ScreenRecordingResult> {
    const active = this.screenRecorder.getActiveStatus();
    if (!active) {
      throw new Error('No active screen recording session to stop.');
    }
    if (options?.recordingId && active.recordingId !== options.recordingId) {
      throw new Error(
        `Recording ID mismatch: active recording is "${active.recordingId}", got "${options.recordingId}".`,
      );
    }

    // Tell extension to stop capturing frames (always allowed even while paused)
    if (this.profiles.has(active.profileId)) {
      await this.callExtension(
        'page.recordStop',
        { recordingId: active.recordingId },
        { profileId: active.profileId, skipPauseCheck: true, timeoutMs: 10_000 },
      ).catch(() => {});
    }

    const result = await this.screenRecorder.finalizeSession({
      recordingId: active.recordingId,
      reason: options?.reason,
      formatOverride: options?.format,
      outputPathOverride: options?.outputPath,
    });

    this.pushActivity({
      profileId: result.profileId,
      tabId: result.tabId,
      url: result.url,
      tool: 'browser_record',
      summary: `Saved ${result.format.toUpperCase()} recording (${result.frameCount} frames, ${(result.durationMs / 1000).toFixed(1)}s) → ${result.outputPath}`,
      status: 'ok',
      engine: result.engine === 'cdp-screencast' ? 'cdp' : 'broker',
      durationMs: result.durationMs,
    });

    return result;
  }

  async getScreenRecordingStatus(): Promise<{
    active: ScreenRecordingStatus | null;
    recent: ScreenRecordingResult[];
    ffmpegAvailable: boolean;
  }> {
    return {
      active: this.screenRecorder.getActiveStatus(),
      recent: this.screenRecorder.getRecentRecordings(),
      ffmpegAvailable: await this.screenRecorder.isFfmpegAvailable(),
    };
  }

  private async finalizeRecordingFromExtensionEvent(
    recordingId: string | undefined,
    reason: string,
  ): Promise<void> {
    const active = this.screenRecorder.getActiveStatus();
    if (!active) return;
    if (recordingId && active.recordingId !== recordingId) return;
    try {
      const result = await this.screenRecorder.finalizeSession({
        recordingId: active.recordingId,
        reason,
      });
      this.pushActivity({
        profileId: result.profileId,
        tabId: result.tabId,
        url: result.url,
        tool: 'browser_record',
        summary: `Recording stopped (${reason}): saved ${result.outputPath}`,
        status: 'ok',
        engine: result.engine === 'cdp-screencast' ? 'cdp' : 'broker',
        durationMs: result.durationMs,
      });
    } catch (err) {
      this.pushActivity({
        profileId: active.profileId,
        tabId: active.tabId,
        tool: 'browser_record',
        summary: `Recording ended (${reason}): ${err instanceof Error ? err.message : String(err)}`,
        status: 'error',
        engine: 'broker',
      });
    }
  }

  async getDeckState(): Promise<DeckState> {
    const tabsByProfile: Record<string, TabInfo[]> = {};
    const profiles: BrowserProfileInfo[] = [];

    for (const [profileId, entry] of this.profiles.entries()) {
      profiles.push({ ...entry.info, paused: this.paused });
      tabsByProfile[profileId] = entry.tabs;
    }

    let effectiveUpdateStatus: UpdateCheckStatus | null = this.lastUpdateStatus;
    let highestExtVersion: string | null = null;
    for (const p of profiles) {
      if (
        p.extensionVersion &&
        compareSemver(p.extensionVersion, SERVER_VERSION) > 0 &&
        (!highestExtVersion || compareSemver(p.extensionVersion, highestExtVersion) > 0)
      ) {
        highestExtVersion = p.extensionVersion;
      }
    }
    if (
      highestExtVersion &&
      (!effectiveUpdateStatus || compareSemver(highestExtVersion, effectiveUpdateStatus.latestVersion) > 0)
    ) {
      effectiveUpdateStatus = {
        currentVersion: SERVER_VERSION,
        latestVersion: highestExtVersion,
        updateAvailable: true,
        releaseUrl: GITHUB_RELEASES_PAGE_URL,
        checkedAt: Date.now(),
        source: 'extension',
      };
    }

    return {
      brokerVersion: SERVER_VERSION,
      brokerUrl: this.brokerUrl,
      paused: this.paused,
      defaultProfileId: this.defaultProfileId,
      profiles,
      tabs: tabsByProfile,
      policy: this.policy,
      pendingApprovals: [...this.pendingApprovals.values()].map((e) => e.request),
      pendingDialogs: Object.fromEntries(this.pendingDialogs.entries()),
      recentActivity: this.activity.slice(-30).reverse(),
      recentErrors: this.consoleBuffer
        .filter((c) => c.level === 'error' || c.level === 'warn')
        .slice(-20)
        .reverse(),
      recentFailedNetwork: this.networkBuffer
        .filter((n) => n.failed || (n.status !== undefined && n.status >= 400))
        .slice(-20)
        .reverse(),
      workflows: this.workflows,
      latestScreenshot: this.latestScreenshot,
      activeRecording: this.screenRecorder.getActiveStatus(),
      recentRecordings: this.screenRecorder.getRecentRecordings(),
      updateStatus: effectiveUpdateStatus,
      activePolicyBundle: this.activePolicyBundleStatus,
      pickedElement: this.lastPickedElement,
      pickerActiveTabId: this.pickerActiveTabId,
    };
  }

  // -------------------------------------------------------------------------
  // Internal Broadcasts
  // -------------------------------------------------------------------------

  private pushActivity(event: Omit<ActivityEvent, 'id' | 'timestamp'>): void {
    const full: ActivityEvent = {
      id: randomUUID().slice(0, 8),
      timestamp: Date.now(),
      ...event,
    };
    this.activity.push(full);
    if (this.activity.length > MAX_ACTIVITY) {
      this.activity.splice(0, this.activity.length - MAX_ACTIVITY);
    }
    this.broadcastEvent('activity.updated', full);
  }

  private broadcastApprovals(): void {
    const approvals = [...this.pendingApprovals.values()].map((e) => e.request);
    this.broadcastEvent('approvals.updated', { approvals });
  }

  private broadcastEvent(
    event: 'approvals.updated' | 'policy.updated' | 'paused.updated' | 'activity.updated',
    payload: unknown,
  ): void {
    for (const entry of this.profiles.values()) {
      this.sendToSocket(entry.ws, {
        type: 'broker.event',
        event,
        payload,
      });
    }
  }

  private sendToSocket(ws: WebSocket, message: BrokerToExtensionMessage): void {
    if (ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify(message));
    }
  }
}
