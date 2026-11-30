import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildConcatDemuxerScript,
  detectFfmpegBinary,
  renderScreencastHtml,
  ScreenRecorderManager,
} from './screen-recorder.js';

// Valid 1x1 red PNG (universal across HTML5 and ffmpeg)
const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cbmcp-rec-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('ScreenRecorderManager & helpers', () => {
  it('builds valid ffconcat demuxer scripts with clamped frame durations', () => {
    const script = buildConcatDemuxerScript(
      [
        { filePath: "/tmp/it's/frame-1.jpg", timestamp: 1000 },
        { filePath: "/tmp/it's/frame-2.jpg", timestamp: 1250 },
        { filePath: "/tmp/it's/frame-3.jpg", timestamp: 12000 },
      ],
      12500,
    );
    expect(script).toContain('ffconcat version 1.0');
    expect(script).toContain("file '/tmp/it'\\''s/frame-1.jpg'");
    expect(script).toContain('duration 0.250');
    // 10.75s delta clamped to 5.000s
    expect(script).toContain('duration 5.000');
    // Last frame repeated at the end
    const matches = script.match(/frame-3\.jpg/g);
    expect(matches?.length).toBe(2);
  });

  it('renders self-contained interactive HTML player without XSS sinks', () => {
    const html = renderScreencastHtml(
      {
        recordingId: 'rec-1',
        tabId: 7,
        url: 'https://example.com/?a=1&b=<script>alert(1)</script>',
        title: 'Test </script> Page',
        engine: 'cdp-screencast',
        startedAt: 1700000000000,
        stoppedAt: 1700000002000,
        durationMs: 2000,
      },
      [
        { dataUrl: `data:image/png;base64,${TINY_PNG_BASE64}`, offsetMs: 0 },
        { dataUrl: `data:image/png;base64,${TINY_PNG_BASE64}`, offsetMs: 500 },
      ],
    );
    expect(html).toContain('Chrome Browser MCP Screencast Player');
    expect(html).not.toContain('</script> Page');
    expect(html).toContain('\\u003c/script>');
    expect(html).toContain('id="screencast-data"');
  });

  it('gracefully falls back to interactive HTML when ffmpeg is unavailable in auto mode', async () => {
    const dataDir = createTempDir();
    const mgr = new ScreenRecorderManager(dataDir, {
      detectFfmpeg: async () => null,
    });

    const status = await mgr.beginSession({
      recordingId: 'rec-html-1',
      profileId: 'chrome-default',
      tabId: 12,
      url: 'https://example.com',
      title: 'Example',
      engine: 'cdp-screencast',
      format: 'auto',
      maxDurationSec: 30,
      maxFrames: 100,
    });
    expect(status.recordingId).toBe('rec-html-1');

    const t0 = Date.now();
    expect(
      mgr.appendFrame({
        recordingId: 'rec-html-1',
        tabId: 12,
        data: TINY_PNG_BASE64,
        mimeType: 'image/png',
        timestamp: t0,
        width: 1280,
        height: 720,
      }),
    ).toBe(true);
    expect(
      mgr.appendFrame({
        recordingId: 'rec-html-1',
        tabId: 12,
        data: TINY_PNG_BASE64,
        mimeType: 'image/png',
        timestamp: t0 + 250,
        width: 1280,
        height: 720,
      }),
    ).toBe(true);

    // Wrong recordingId must be ignored
    expect(
      mgr.appendFrame({
        recordingId: 'other-id',
        tabId: 12,
        data: TINY_PNG_BASE64,
        mimeType: 'image/png',
        timestamp: t0 + 300,
      }),
    ).toBe(false);

    const result = await mgr.finalizeSession({ recordingId: 'rec-html-1' });
    expect(result.format).toBe('html');
    expect(result.usedFfmpeg).toBe(false);
    expect(result.frameCount).toBe(2);
    expect(result.width).toBe(1280);
    expect(result.height).toBe(720);
    expect(result.note).toContain('ffmpeg was not found');
    expect(existsSync(result.outputPath)).toBe(true);
    expect(readFileSync(result.outputPath, 'utf8')).toContain('Chrome Browser MCP Screencast Player');
    // Temp directory cleaned up
    expect(existsSync(join(dataDir, 'recordings', '.tmp-rec-html-1'))).toBe(false);
    expect(mgr.getActiveStatus()).toBeNull();
    expect(mgr.getRecentRecordings()).toHaveLength(1);
  });

  it('rejects explicit mp4 format at start when ffmpeg is unavailable', async () => {
    const mgr = new ScreenRecorderManager(createTempDir(), {
      detectFfmpeg: async () => null,
    });
    await expect(
      mgr.beginSession({
        profileId: 'chrome-default',
        tabId: 1,
        engine: 'cdp-screencast',
        format: 'mp4',
        maxDurationSec: 30,
        maxFrames: 100,
      }),
    ).rejects.toThrow(/requires ffmpeg/i);
  });

  it('encodes real MP4 and GIF via ffmpeg when installed on host', async () => {
    const ffmpeg = await detectFfmpegBinary();
    if (!ffmpeg) return;

    const dataDir = createTempDir();
    const mgr = new ScreenRecorderManager(dataDir);

    // 1. MP4 via auto mode
    await mgr.beginSession({
      recordingId: 'rec-mp4-1',
      profileId: 'chrome-default',
      tabId: 5,
      url: 'https://example.com',
      engine: 'cdp-screencast',
      format: 'auto',
      maxDurationSec: 30,
      maxFrames: 50,
    });
    const t0 = Date.now();
    mgr.appendFrame({
      recordingId: 'rec-mp4-1',
      tabId: 5,
      data: TINY_PNG_BASE64,
      mimeType: 'image/png',
      timestamp: t0,
    });
    mgr.appendFrame({
      recordingId: 'rec-mp4-1',
      tabId: 5,
      data: TINY_PNG_BASE64,
      mimeType: 'image/png',
      timestamp: t0 + 200,
    });

    const mp4 = await mgr.finalizeSession({ recordingId: 'rec-mp4-1' });
    expect(mp4.format).toBe('mp4');
    expect(mp4.usedFfmpeg).toBe(true);
    expect(mp4.fileSizeBytes).toBeGreaterThan(100);
    expect(existsSync(mp4.outputPath)).toBe(true);

    // 2. GIF to custom path
    const customGif = join(dataDir, 'custom-demo.gif');
    await mgr.beginSession({
      recordingId: 'rec-gif-1',
      profileId: 'chrome-default',
      tabId: 5,
      engine: 'cdp-screencast',
      format: 'gif',
      outputPath: customGif,
      maxDurationSec: 30,
      maxFrames: 50,
    });
    mgr.appendFrame({
      recordingId: 'rec-gif-1',
      tabId: 5,
      data: TINY_PNG_BASE64,
      mimeType: 'image/png',
      timestamp: t0,
    });
    mgr.appendFrame({
      recordingId: 'rec-gif-1',
      tabId: 5,
      data: TINY_PNG_BASE64,
      mimeType: 'image/png',
      timestamp: t0 + 150,
    });

    const gif = await mgr.finalizeSession({ recordingId: 'rec-gif-1' });
    expect(gif.format).toBe('gif');
    expect(gif.outputPath).toBe(customGif);
    expect(gif.fileSizeBytes).toBeGreaterThan(20);
    expect(existsSync(customGif)).toBe(true);
  });
});
