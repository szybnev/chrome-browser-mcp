import type { BoundingBox } from './schemas.js';

export interface PickedElementPromptInput {
  tabId: number;
  url: string;
  frameUrl?: string;
  tag: string;
  role?: string;
  name?: string;
  textPreview?: string;
  selector: string;
  xpath?: string;
  domPath?: string;
  playwrightLocator?: string;
  ref?: string;
  inShadowDom?: boolean;
  bbox?: BoundingBox;
}

function cleanInline(raw: string | undefined, maxLen: number): string {
  if (!raw) return '';
  return raw
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .slice(0, maxLen);
}

export function getPickerShortcut(): string {
  const platform =
    typeof navigator !== 'undefined'
      ? (
          (navigator as { userAgentData?: { platform?: string } }).userAgentData?.platform ??
          navigator.platform ??
          navigator.userAgent ??
          ''
        ).toLowerCase()
      : '';
  return platform.includes('mac') ? '⌘⇧E' : 'Alt+Shift+E';
}

/**
 * Formats a picked page element into a compact, agent-ready prompt block
 * suitable for pasting directly into an AI coding assistant or reading via MCP.
 */
export function formatPickedElementPrompt(el: PickedElementPromptInput): string {
  const tag = cleanInline(el.tag.toLowerCase(), 32) || 'element';
  const rolePart = el.role && el.role !== tag ? ` [role="${cleanInline(el.role, 32)}"]` : '';
  const label = cleanInline(el.name || el.textPreview, 80);
  const labelPart = label ? ` "${label}"` : '';
  const shadowPart = el.inShadowDom ? ' (shadow-dom)' : '';
  const refPart = el.ref ? ` [ref=${cleanInline(el.ref, 24)}]` : '';

  const lines: string[] = [
    `[Picked Element] <${tag}>${rolePart}${labelPart}${refPart}${shadowPart}`,
    `URL: ${cleanInline(el.url, 240)} (tabId: ${el.tabId})`,
    `Selector: ${cleanInline(el.selector, 280)}`,
  ];

  if (el.frameUrl && el.frameUrl !== el.url) {
    lines.push(`Frame: ${cleanInline(el.frameUrl, 240)}`);
  }
  if (el.playwrightLocator) {
    lines.push(`Playwright: ${cleanInline(el.playwrightLocator, 280)}`);
  }
  if (el.xpath) {
    lines.push(`XPath: ${cleanInline(el.xpath, 280)}`);
  }
  if (el.domPath) {
    lines.push(`DOM Path: ${cleanInline(el.domPath, 280)}`);
  }
  if (el.bbox) {
    lines.push(
      `Bounds: ${Math.round(el.bbox.width)}×${Math.round(el.bbox.height)} at (${Math.round(el.bbox.x)}, ${Math.round(el.bbox.y)})`,
    );
  }

  return lines.join('\n');
}
