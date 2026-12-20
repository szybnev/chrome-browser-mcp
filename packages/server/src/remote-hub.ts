import type {
  ApprovalRequest,
  BrowserProfileInfo,
  ConsoleEntry,
  DeckState,
  ExtensionRpcMethod,
  NetworkEntry,
  PageSnapshot,
  RecordedWorkflow,
  RiskLevel,
  ScreenRecordingFormat,
  ScreenRecordingResult,
  ScreenRecordingStatus,
  ScreenshotRecord,
  SecurityPolicy,
  UpdateCheckStatus,
} from '@chrome-browser-mcp/protocol';
import { isUrlBlocked, isUrlReadOnly, SecurityPolicySchema } from '@chrome-browser-mcp/protocol';
import type { BrowserHubInterface } from './hub.js';

/**
 * HTTP proxy implementation of BrowserHubInterface used by stdio shims to
 * multiplex onto the shared local Broker Daemon without port conflicts.
 */
export class RemoteBrokerHub implements BrowserHubInterface {
  private cachedPolicy: SecurityPolicy = SecurityPolicySchema.parse({});
  private cachedPaused = false;
  private localSnapshots = new Map<string, PageSnapshot>();
  private recoveryPromise: Promise<void> | null = null;
  private lastRecoveredAt = 0;

  constructor(
    private readonly brokerUrl: string,
    private readonly token: string,
    private readonly onConnectionLost?: () => Promise<void>,
  ) {}

  private isConnectionError(err: unknown): boolean {
    if (!(err instanceof Error)) return false;
    const msg = err.message.toLowerCase();
    const causeMsg =
      err.cause instanceof Error ? err.cause.message.toLowerCase() : String(err.cause ?? '').toLowerCase();
    const combined = `${msg} ${causeMsg}`;
    return (
      combined.includes('fetch failed') ||
      combined.includes('econnrefused') ||
      combined.includes('econnreset') ||
      combined.includes('und_err_socket') ||
      combined.includes('socket hang up') ||
      combined.includes('other side closed')
    );
  }

  private async recoverConnection(): Promise<void> {
    if (!this.onConnectionLost) return;
    if (this.recoveryPromise) {
      await this.recoveryPromise;
      return;
    }
    // Coalesce concurrent failures that arrive right after a recovery just completed
    if (Date.now() - this.lastRecoveredAt < 500) {
      return;
    }
    this.recoveryPromise = this.onConnectionLost()
      .then(() => {
        this.lastRecoveredAt = Date.now();
      })
      .finally(() => {
        this.recoveryPromise = null;
      });
    await this.recoveryPromise;
  }

  private async post<T>(path: string, body: unknown = {}, allowRetry = true): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`${this.brokerUrl}${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-broker-token': this.token,
        },
        body: JSON.stringify(body),
      });
    } catch (err) {
      if (allowRetry && this.onConnectionLost && this.isConnectionError(err)) {
        await this.recoverConnection();
        return this.post<T>(path, body, false);
      }
      throw err;
    }
    const text = await res.text();
    let parsed: { ok?: boolean; data?: T; error?: string };
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error(`Broker returned non-JSON (${res.status}): ${text.slice(0, 200)}`);
    }
    if (!res.ok || parsed.ok === false) {
      throw new Error(parsed.error || `Broker HTTP error ${res.status}`);
    }
    return parsed.data as T;
  }

  async getDeckState(): Promise<DeckState> {
    const state = await this.post<DeckState>('/internal/deck-state');
    this.cachedPolicy = state.policy;
    this.cachedPaused = state.paused;
    return state;
  }

  async listProfiles(): Promise<{ defaultProfileId: string | null; profiles: BrowserProfileInfo[] }> {
    return this.post('/internal/profiles');
  }

  async selectDefaultProfile(profileId: string): Promise<BrowserProfileInfo> {
    return this.post('/internal/select-profile', { profileId });
  }

  async setPaused(paused: boolean): Promise<{ paused: boolean }> {
    const res = await this.post<{ paused: boolean }>('/internal/set-paused', { paused });
    this.cachedPaused = res.paused;
    return res;
  }

  async updatePolicy(patch: Partial<SecurityPolicy>): Promise<SecurityPolicy> {
    const updated = await this.post<SecurityPolicy>('/internal/update-policy', patch);
    this.cachedPolicy = updated;
    return updated;
  }

  async resolveApproval(
    approvalId: string,
    decision: 'approved' | 'rejected',
  ): Promise<ApprovalRequest | null> {
    return this.post('/internal/resolve-approval', { approvalId, decision });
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
    return this.post('/internal/call-extension', { method, params, options });
  }

  checkUrlPolicy(url: string): { blocked: boolean; reason?: string } {
    return isUrlBlocked(url, this.cachedPolicy.blockedDomains, this.cachedPolicy.allowedDomains);
  }

  checkReadOnlyPolicy(url: string): { readOnly: boolean; reason?: string } {
    return isUrlReadOnly(url, this.cachedPolicy.readOnlyDomains);
  }

  getTabUrl(_profileId: string, _tabId?: number): string | undefined {
    return undefined;
  }

  async getLiveTabUrl(profileId?: string, tabId?: number): Promise<string | undefined> {
    const res = await this.post<{ url: string | null }>('/internal/tab-url', { profileId, tabId });
    return res.url ?? undefined;
  }

  async getLivePolicy(): Promise<SecurityPolicy> {
    const policy = await this.post<SecurityPolicy>('/internal/policy');
    this.cachedPolicy = policy;
    return policy;
  }

  async createPairingPin(): Promise<{ pin: string; expiresAt: number }> {
    return this.post('/internal/create-pin');
  }

  async checkForUpdates(): Promise<UpdateCheckStatus> {
    return this.post('/internal/check-updates');
  }

  async resolveSecret(_secretRef: string): Promise<{ value: string; maskedLabel: string }> {
    throw new Error('Secrets are resolved strictly inside the local Broker Hub during page.act.');
  }

  async exportAudit(
    format: 'json' | 'html',
  ): Promise<{ contentType: string; content: string; eventCount: number }> {
    return this.post('/internal/audit-export', { format });
  }

  async clearDiagnostics(target: 'console' | 'network' | 'screenshot' | 'picked' | 'all'): Promise<void> {
    await this.post('/internal/clear-diagnostics', { target });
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
    return this.post('/internal/record-start', options ?? {});
  }

  async stopScreenRecording(options?: {
    recordingId?: string;
    format?: ScreenRecordingFormat;
    outputPath?: string;
    reason?: string;
  }): Promise<ScreenRecordingResult> {
    return this.post('/internal/record-stop', options ?? {});
  }

  async getScreenRecordingStatus(): Promise<{
    active: ScreenRecordingStatus | null;
    recent: ScreenRecordingResult[];
    ffmpegAvailable: boolean;
  }> {
    return this.post('/internal/record-status');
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
    await this.post('/internal/request-approval', args);
  }

  getPreviousSnapshot(profileId: string, tabId: number): PageSnapshot | undefined {
    return this.localSnapshots.get(`${profileId}:${tabId}`);
  }

  rememberSnapshot(profileId: string, snapshot: PageSnapshot): void {
    this.localSnapshots.set(`${profileId}:${snapshot.tabId}`, snapshot);
  }

  recordScreenshot(record: ScreenshotRecord): void {
    void this.post('/internal/record-screenshot', record).catch(() => {});
  }

  getConsoleEntries(): ConsoleEntry[] {
    return [];
  }

  getNetworkEntries(): NetworkEntry[] {
    return [];
  }

  async listWorkflows(): Promise<RecordedWorkflow[]> {
    return this.post('/internal/workflows');
  }

  async deleteWorkflow(workflowId: string): Promise<boolean> {
    return this.post('/internal/delete-workflow', { workflowId });
  }

  getPolicy(): SecurityPolicy {
    return this.cachedPolicy;
  }

  isPaused(): boolean {
    return this.cachedPaused;
  }
}
