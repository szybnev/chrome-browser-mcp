import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, extname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type {
  ScreenRecordingEngine,
  ScreenRecordingFormat,
  ScreenRecordingOutputFormat,
  ScreenRecordingResult,
  ScreenRecordingStatus,
} from '@chrome-browser-mcp/protocol';

const execFileAsync = promisify(execFile);

const MAX_RECENT_RECORDINGS = 10;
const MAX_SINGLE_FRAME_BYTES = 8 * 1024 * 1024;
const MAX_SESSION_BYTES = 150 * 1024 * 1024;
const FFMPEG_TIMEOUT_MS = 90_000;

export interface StartRecordingSessionInput {
  recordingId?: string;
  profileId: string;
  tabId: number;
  url?: string;
  title?: string;
  engine: ScreenRecordingEngine;
  format: ScreenRecordingFormat;
  outputPath?: string;
  maxDurationSec: number;
  maxFrames: number;
}

export interface IncomingScreencastFrame {
  recordingId: string;
  tabId: number;
  data: string;
  mimeType: 'image/jpeg' | 'image/png';
  timestamp: number;
  width?: number;
  height?: number;
}

interface StoredFrame {
  index: number;
  filePath: string;
  mimeType: 'image/jpeg' | 'image/png';
  timestamp: number;
  bytes: number;
  width?: number;
  height?: number;
}

interface ActiveRecordingSession {
  recordingId: string;
  profileId: string;
  tabId: number;
  url?: string;
  title?: string;
  engine: ScreenRecordingEngine;
  format: ScreenRecordingFormat;
  outputPath?: string;
  maxDurationSec: number;
  maxFrames: number;
  startedAt: number;
  tempDir: string;
  frames: StoredFrame[];
  totalBytes: number;
  writeQueue: Promise<void>;
  finalizingPromise: Promise<ScreenRecordingResult> | null;
}

export type FfmpegDetector = () => Promise<string | null>;

const COMMON_FFMPEG_PATHS = [
  '/opt/homebrew/bin/ffmpeg',
  '/opt/homebrew/opt/ffmpeg-full/bin/ffmpeg',
  '/usr/local/bin/ffmpeg',
  '/usr/bin/ffmpeg',
];

async function canRunFfmpeg(bin: string): Promise<boolean> {
  try {
    await execFileAsync(bin, ['-version'], { timeout: 4000 });
    return true;
  } catch {
    return false;
  }
}

export async function detectFfmpegBinary(): Promise<string | null> {
  const candidates: string[] = [];
  const envPath = process.env.FFMPEG_PATH?.trim();
  if (envPath) candidates.push(envPath);
  candidates.push('ffmpeg');
  for (const p of COMMON_FFMPEG_PATHS) {
    if (existsSync(p) && !candidates.includes(p)) {
      candidates.push(p);
    }
  }
  for (const candidate of candidates) {
    if (await canRunFfmpeg(candidate)) {
      return candidate;
    }
  }
  return null;
}

function escapeConcatPath(filePath: string): string {
  return filePath.replaceAll("'", "'\\''");
}

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

export function buildConcatDemuxerScript(
  frames: ReadonlyArray<{ filePath: string; timestamp: number }>,
  stoppedAt: number,
): string {
  if (frames.length === 0) return '';
  const lines: string[] = ['ffconcat version 1.0'];
  for (let i = 0; i < frames.length; i++) {
    const cur = frames[i];
    if (!cur) continue;
    const next = frames[i + 1];
    const deltaMs = next ? next.timestamp - cur.timestamp : stoppedAt - cur.timestamp;
    const durSec = next ? clamp(deltaMs / 1000, 0.033, 5.0) : clamp(deltaMs / 1000, 0.1, 2.0);
    lines.push(`file '${escapeConcatPath(cur.filePath)}'`);
    lines.push(`duration ${durSec.toFixed(3)}`);
  }
  // ffmpeg concat demuxer requires repeating the final file entry so its duration is honored
  const last = frames[frames.length - 1];
  if (last) {
    lines.push(`file '${escapeConcatPath(last.filePath)}'`);
  }
  return `${lines.join('\n')}\n`;
}

function escapeHtmlText(raw: string): string {
  return raw
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function renderScreencastHtml(
  meta: {
    recordingId: string;
    tabId: number;
    url?: string;
    title?: string;
    engine: ScreenRecordingEngine;
    startedAt: number;
    stoppedAt: number;
    durationMs: number;
  },
  frames: ReadonlyArray<{ dataUrl: string; offsetMs: number }>,
): string {
  const payloadJson = JSON.stringify({
    meta,
    frames,
  }).replaceAll('<', '\\u003c');

  const safeTitle = escapeHtmlText(meta.title || `Tab #${meta.tabId}`);
  const safeUrl = meta.url ? escapeHtmlText(meta.url) : '';
  const recordedAt = escapeHtmlText(new Date(meta.startedAt).toISOString().replace('T', ' ').slice(0, 19));

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="color-scheme" content="dark light" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'" />
  <title>Chrome Browser MCP — Screen Recording (${safeTitle})</title>
  <style>
    :root {
      --bg: #0f1116; --surface: #171a22; --border: #2a303d;
      --text: #e6e9ef; --muted: #98a2b3; --accent: #2563eb; --rec: #ef4444;
    }
    @media (prefers-color-scheme: light) {
      :root {
        --bg: #f4f6fa; --surface: #ffffff; --border: #d8dee9;
        --text: #151922; --muted: #5a6475; --accent: #2563eb; --rec: #dc2626;
      }
    }
    * { box-sizing: border-box; }
    body { margin: 0; padding: 24px; background: var(--bg); color: var(--text); font: 14px/1.5 system-ui, -apple-system, sans-serif; }
    main { max-width: 1120px; margin: 0 auto; display: flex; flex-direction: column; gap: 14px; }
    header { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 8px; }
    h1 { margin: 0; font-size: 18px; }
    .meta { color: var(--muted); font-size: 12px; }
    .stage { background: #000; border: 1px solid var(--border); border-radius: 12px; overflow: hidden; display: flex; align-items: center; justify-content: center; min-height: 240px; }
    .stage img { display: block; max-width: 100%; max-height: 72vh; object-fit: contain; }
    .controls { background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 12px 14px; display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
    button, select { background: var(--bg); color: var(--text); border: 1px solid var(--border); border-radius: 8px; padding: 6px 12px; font: inherit; font-size: 13px; cursor: pointer; }
    button.primary { background: var(--accent); color: #fff; border-color: var(--accent); }
    input[type="range"] { flex: 1; min-width: 160px; accent-color: var(--accent); }
    .counter { font-variant-numeric: tabular-nums; font-size: 12px; color: var(--muted); min-width: 130px; text-align: right; }
  </style>
</head>
<body>
  <main>
    <header>
      <div>
        <h1>${safeTitle}</h1>
        <div class="meta">${safeUrl ? `${safeUrl} · ` : ''}${recordedAt} UTC · ${frames.length} frame(s) · ${(meta.durationMs / 1000).toFixed(1)}s</div>
      </div>
      <div class="meta">Chrome Browser MCP Screencast Player</div>
    </header>
    <div class="stage"><img id="viewport" alt="Recorded browser frame" /></div>
    <div class="controls">
      <button id="playBtn" class="primary" type="button">Play</button>
      <button id="prevBtn" type="button">Prev</button>
      <button id="nextBtn" type="button">Next</button>
      <input id="scrubber" type="range" min="0" max="${Math.max(0, frames.length - 1)}" value="0" />
      <select id="speedSel" aria-label="Playback speed">
        <option value="0.5">0.5x</option>
        <option value="1" selected>1x</option>
        <option value="1.5">1.5x</option>
        <option value="2">2x</option>
      </select>
      <span id="counter" class="counter"></span>
    </div>
  </main>
  <script id="screencast-data" type="application/json">${payloadJson}</script>
  <script>
    (function () {
      const raw = document.getElementById('screencast-data').textContent || '{}';
      const data = JSON.parse(raw);
      const frames = Array.isArray(data.frames) ? data.frames : [];
      const img = document.getElementById('viewport');
      const playBtn = document.getElementById('playBtn');
      const prevBtn = document.getElementById('prevBtn');
      const nextBtn = document.getElementById('nextBtn');
      const scrubber = document.getElementById('scrubber');
      const speedSel = document.getElementById('speedSel');
      const counter = document.getElementById('counter');

      let idx = 0;
      let playing = false;
      let timer = null;

      function fmt(ms) {
        const s = Math.max(0, ms / 1000);
        return s.toFixed(1) + 's';
      }

      function renderFrame(i) {
        if (frames.length === 0) return;
        idx = Math.max(0, Math.min(frames.length - 1, i));
        const f = frames[idx];
        img.src = f.dataUrl;
        scrubber.value = String(idx);
        counter.textContent = (idx + 1) + ' / ' + frames.length + ' · ' + fmt(f.offsetMs);
      }

      function stopPlayback() {
        playing = false;
        if (timer) { clearTimeout(timer); timer = null; }
        playBtn.textContent = 'Play';
      }

      function scheduleNext() {
        if (!playing || frames.length <= 1) { stopPlayback(); return; }
        if (idx >= frames.length - 1) { stopPlayback(); return; }
        const speed = Number(speedSel.value) || 1;
        const rawDelay = frames[idx + 1].offsetMs - frames[idx].offsetMs;
        const delay = Math.max(33, Math.min(3000, rawDelay)) / speed;
        timer = setTimeout(function () {
          renderFrame(idx + 1);
          scheduleNext();
        }, delay);
      }

      function togglePlay() {
        if (playing) {
          stopPlayback();
        } else {
          if (idx >= frames.length - 1) renderFrame(0);
          playing = true;
          playBtn.textContent = 'Pause';
          scheduleNext();
        }
      }

      playBtn.addEventListener('click', togglePlay);
      prevBtn.addEventListener('click', function () { stopPlayback(); renderFrame(idx - 1); });
      nextBtn.addEventListener('click', function () { stopPlayback(); renderFrame(idx + 1); });
      scrubber.addEventListener('input', function () { stopPlayback(); renderFrame(Number(scrubber.value)); });
      document.addEventListener('keydown', function (ev) {
        if (ev.code === 'Space' && ev.target === document.body) {
          ev.preventDefault();
          togglePlay();
        }
      });

      renderFrame(0);
    })();
  </script>
</body>
</html>`;
}

function buildDefaultFilename(tabId: number, format: ScreenRecordingOutputFormat, startedAt: number): string {
  const d = new Date(startedAt);
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
  return `recording-${stamp}-tab${tabId}.${format}`;
}

function resolveOutputPath(
  recordingsDir: string,
  tabId: number,
  format: ScreenRecordingOutputFormat,
  startedAt: number,
  customPath?: string,
): string {
  if (!customPath?.trim()) {
    return join(recordingsDir, buildDefaultFilename(tabId, format, startedAt));
  }
  const trimmed = customPath.trim();
  if (trimmed.includes('\0')) {
    throw new Error('outputPath must not contain null bytes');
  }
  const abs = resolve(trimmed);
  const currentExt = extname(abs).toLowerCase();
  const expectedExt = `.${format}`;
  if (!currentExt) {
    return `${abs}${expectedExt}`;
  }
  return abs;
}

export class ScreenRecorderManager {
  private activeSession: ActiveRecordingSession | null = null;
  private recentRecordings: ScreenRecordingResult[] = [];
  private cachedFfmpeg: string | null | undefined = undefined;
  private readonly detectFfmpeg: FfmpegDetector;

  constructor(
    private readonly dataDir: string,
    options?: { detectFfmpeg?: FfmpegDetector },
  ) {
    this.detectFfmpeg = options?.detectFfmpeg ?? detectFfmpegBinary;
  }

  private get recordingsDir(): string {
    return join(this.dataDir, 'recordings');
  }

  async getFfmpegPath(): Promise<string | null> {
    if (this.cachedFfmpeg !== undefined) return this.cachedFfmpeg;
    this.cachedFfmpeg = await this.detectFfmpeg();
    return this.cachedFfmpeg;
  }

  async isFfmpegAvailable(): Promise<boolean> {
    return (await this.getFfmpegPath()) !== null;
  }

  getActiveStatus(): ScreenRecordingStatus | null {
    const s = this.activeSession;
    if (!s || s.finalizingPromise) return null;
    return {
      recordingId: s.recordingId,
      profileId: s.profileId,
      tabId: s.tabId,
      url: s.url,
      title: s.title,
      engine: s.engine,
      startedAt: s.startedAt,
      durationMs: Math.max(0, Date.now() - s.startedAt),
      frameCount: s.frames.length,
      totalBytes: s.totalBytes,
      maxDurationSec: s.maxDurationSec,
      maxFrames: s.maxFrames,
      format: s.format,
    };
  }

  getActiveProfileId(): string | null {
    return this.activeSession && !this.activeSession.finalizingPromise ? this.activeSession.profileId : null;
  }

  getRecentRecordings(): ScreenRecordingResult[] {
    return [...this.recentRecordings];
  }

  async beginSession(input: StartRecordingSessionInput): Promise<ScreenRecordingStatus> {
    if (this.activeSession && !this.activeSession.finalizingPromise) {
      throw new Error(
        `A screen recording is already active (id=${this.activeSession.recordingId}, tab=${this.activeSession.tabId}). Stop it before starting a new one.`,
      );
    }

    if (input.format !== 'auto' && input.format !== 'html') {
      const ffmpeg = await this.getFfmpegPath();
      if (!ffmpeg) {
        throw new Error(
          `Format "${input.format}" requires ffmpeg on PATH (or set FFMPEG_PATH). Install ffmpeg or use format="auto" / format="html" for a self-contained HTML5 replay.`,
        );
      }
    }

    const recordingId = input.recordingId || randomUUID().slice(0, 12);
    mkdirSync(this.recordingsDir, { recursive: true, mode: 0o700 });
    const tempDir = join(this.recordingsDir, `.tmp-${recordingId}`);
    mkdirSync(tempDir, { recursive: true, mode: 0o700 });

    const session: ActiveRecordingSession = {
      recordingId,
      profileId: input.profileId,
      tabId: input.tabId,
      url: input.url,
      title: input.title,
      engine: input.engine,
      format: input.format,
      outputPath: input.outputPath,
      maxDurationSec: input.maxDurationSec,
      maxFrames: input.maxFrames,
      startedAt: Date.now(),
      tempDir,
      frames: [],
      totalBytes: 0,
      writeQueue: Promise.resolve(),
      finalizingPromise: null,
    };

    this.activeSession = session;
    return this.getActiveStatus()!;
  }

  updateSessionMeta(
    recordingId: string,
    patch: { tabId?: number; url?: string; title?: string; engine?: ScreenRecordingEngine },
  ): ScreenRecordingStatus | null {
    const s = this.activeSession;
    if (!s || s.recordingId !== recordingId) return null;
    if (patch.tabId !== undefined) s.tabId = patch.tabId;
    if (patch.url !== undefined) s.url = patch.url;
    if (patch.title !== undefined) s.title = patch.title;
    if (patch.engine !== undefined) s.engine = patch.engine;
    return this.getActiveStatus();
  }

  appendFrame(frame: IncomingScreencastFrame): boolean {
    const s = this.activeSession;
    if (!s || s.finalizingPromise || s.recordingId !== frame.recordingId) {
      return false;
    }
    if (s.frames.length >= s.maxFrames) {
      return false;
    }

    const buf = Buffer.from(frame.data, 'base64');
    if (buf.length === 0 || buf.length > MAX_SINGLE_FRAME_BYTES) {
      return false;
    }
    if (s.totalBytes + buf.length > MAX_SESSION_BYTES) {
      return false;
    }

    const index = s.frames.length + 1;
    const ext = frame.mimeType === 'image/png' ? 'png' : 'jpg';
    const filePath = join(s.tempDir, `frame-${String(index).padStart(6, '0')}.${ext}`);
    const stored: StoredFrame = {
      index,
      filePath,
      mimeType: frame.mimeType,
      timestamp: Number.isFinite(frame.timestamp) ? frame.timestamp : Date.now(),
      bytes: buf.length,
      width: frame.width,
      height: frame.height,
    };
    s.frames.push(stored);
    s.totalBytes += buf.length;

    s.writeQueue = s.writeQueue
      .then(async () => {
        await writeFile(filePath, buf);
      })
      .catch(() => {
        // Ignore transient write failures if session is being torn down
      });

    return true;
  }

  async finalizeSession(options?: {
    recordingId?: string;
    reason?: string;
    formatOverride?: ScreenRecordingFormat;
    outputPathOverride?: string;
  }): Promise<ScreenRecordingResult> {
    const s = this.activeSession;
    if (!s) {
      throw new Error('No active screen recording session to stop.');
    }
    if (options?.recordingId && s.recordingId !== options.recordingId) {
      throw new Error(
        `Recording ID mismatch: active recording is "${s.recordingId}", got "${options.recordingId}".`,
      );
    }
    if (s.finalizingPromise) {
      return s.finalizingPromise;
    }

    s.finalizingPromise = this.doFinalize(s, options);
    return s.finalizingPromise;
  }

  private async doFinalize(
    s: ActiveRecordingSession,
    options?: {
      reason?: string;
      formatOverride?: ScreenRecordingFormat;
      outputPathOverride?: string;
    },
  ): Promise<ScreenRecordingResult> {
    const stoppedAt = Date.now();
    try {
      await s.writeQueue;

      if (s.frames.length === 0) {
        throw new Error(
          'No frames were captured before the recording stopped. Ensure the tab is visible and rendered while recording.',
        );
      }

      const requestedFormat = options?.formatOverride ?? s.format;
      const ffmpegPath = await this.getFfmpegPath();

      let outputFormat: ScreenRecordingOutputFormat;
      let note: string | undefined = options?.reason;

      if (requestedFormat === 'html') {
        outputFormat = 'html';
      } else if (requestedFormat === 'auto') {
        if (ffmpegPath) {
          outputFormat = 'mp4';
        } else {
          outputFormat = 'html';
          note = [
            note,
            'ffmpeg was not found on PATH; saved as self-contained interactive HTML5 screencast player instead.',
          ]
            .filter(Boolean)
            .join(' ');
        }
      } else {
        if (!ffmpegPath) {
          throw new Error(`Format "${requestedFormat}" requires ffmpeg on PATH (or set FFMPEG_PATH).`);
        }
        outputFormat = requestedFormat;
      }

      const outputPath = resolveOutputPath(
        this.recordingsDir,
        s.tabId,
        outputFormat,
        s.startedAt,
        options?.outputPathOverride ?? s.outputPath,
      );
      mkdirSync(dirname(outputPath), { recursive: true });

      const firstTs = s.frames[0]?.timestamp ?? s.startedAt;
      const durationMs = Math.max(100, stoppedAt - Math.min(s.startedAt, firstTs));
      let usedFfmpeg = false;

      if (outputFormat === 'html') {
        const htmlFrames: Array<{ dataUrl: string; offsetMs: number }> = [];
        for (const frame of s.frames) {
          const raw = await readFile(frame.filePath);
          htmlFrames.push({
            dataUrl: `data:${frame.mimeType};base64,${raw.toString('base64')}`,
            offsetMs: Math.max(0, frame.timestamp - firstTs),
          });
        }
        const html = renderScreencastHtml(
          {
            recordingId: s.recordingId,
            tabId: s.tabId,
            url: s.url,
            title: s.title,
            engine: s.engine,
            startedAt: s.startedAt,
            stoppedAt,
            durationMs,
          },
          htmlFrames,
        );
        await writeFile(outputPath, html, 'utf8');
      } else {
        usedFfmpeg = true;
        const concatPath = join(s.tempDir, 'frames.txt');
        const concatScript = buildConcatDemuxerScript(s.frames, stoppedAt);
        await writeFile(concatPath, concatScript, 'utf8');
        await this.encodeWithFfmpeg(ffmpegPath!, concatPath, outputPath, outputFormat);
      }

      const stat = statSync(outputPath);
      const lastSizedFrame = [...s.frames].reverse().find((f) => f.width && f.height);

      const result: ScreenRecordingResult = {
        recordingId: s.recordingId,
        profileId: s.profileId,
        tabId: s.tabId,
        url: s.url,
        title: s.title,
        engine: s.engine,
        format: outputFormat,
        outputPath,
        durationMs,
        frameCount: s.frames.length,
        fileSizeBytes: stat.size,
        width: lastSizedFrame?.width,
        height: lastSizedFrame?.height,
        usedFfmpeg,
        note,
        startedAt: s.startedAt,
        stoppedAt,
      };

      this.recentRecordings.unshift(result);
      if (this.recentRecordings.length > MAX_RECENT_RECORDINGS) {
        this.recentRecordings.length = MAX_RECENT_RECORDINGS;
      }

      return result;
    } finally {
      if (this.activeSession === s) {
        this.activeSession = null;
      }
      try {
        rmSync(s.tempDir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup errors
      }
    }
  }

  private async encodeWithFfmpeg(
    ffmpegPath: string,
    concatPath: string,
    outputPath: string,
    format: 'mp4' | 'webm' | 'gif',
  ): Promise<void> {
    const baseArgs = ['-hide_banner', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', concatPath];

    if (format === 'mp4') {
      await execFileAsync(
        ffmpegPath,
        [
          ...baseArgs,
          '-fps_mode',
          'vfr',
          '-vf',
          'pad=ceil(iw/2)*2:ceil(ih/2)*2',
          '-c:v',
          'libx264',
          '-pix_fmt',
          'yuv420p',
          '-preset',
          'veryfast',
          '-crf',
          '23',
          '-movflags',
          '+faststart',
          '-y',
          outputPath,
        ],
        { timeout: FFMPEG_TIMEOUT_MS },
      );
      return;
    }

    if (format === 'webm') {
      try {
        await execFileAsync(
          ffmpegPath,
          [
            ...baseArgs,
            '-fps_mode',
            'vfr',
            '-c:v',
            'libvpx-vp9',
            '-crf',
            '32',
            '-b:v',
            '0',
            '-deadline',
            'realtime',
            '-cpu-used',
            '5',
            '-y',
            outputPath,
          ],
          { timeout: FFMPEG_TIMEOUT_MS },
        );
      } catch {
        // Fallback to VP8 if libvpx-vp9 is unavailable
        await execFileAsync(
          ffmpegPath,
          [...baseArgs, '-fps_mode', 'vfr', '-c:v', 'libvpx', '-crf', '18', '-b:v', '1M', '-y', outputPath],
          { timeout: FFMPEG_TIMEOUT_MS },
        );
      }
      return;
    }

    // Animated GIF with 2-pass palette generation
    await execFileAsync(
      ffmpegPath,
      [
        ...baseArgs,
        '-vf',
        "fps=10,scale='min(960,iw)':-1:flags=lanczos,split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse",
        '-y',
        outputPath,
      ],
      { timeout: FFMPEG_TIMEOUT_MS },
    );
  }

  /** Abort and clean up any active session on broker shutdown. */
  abortActiveSession(): void {
    const s = this.activeSession;
    if (!s) return;
    this.activeSession = null;
    try {
      rmSync(s.tempDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}
