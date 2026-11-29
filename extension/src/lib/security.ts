// Canonical security, URL, host, filename, and safe DOM helpers for the extension

const WINDOWS_RESERVED_BASENAMES = new Set([
  'CON',
  'PRN',
  'AUX',
  'NUL',
  'COM1',
  'COM2',
  'COM3',
  'COM4',
  'COM5',
  'COM6',
  'COM7',
  'COM8',
  'COM9',
  'LPT1',
  'LPT2',
  'LPT3',
  'LPT4',
  'LPT5',
  'LPT6',
  'LPT7',
  'LPT8',
  'LPT9',
]);

export const YOUTUBE_ALLOWED_HOSTS: readonly string[] = [
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'music.youtube.com',
  'youtu.be',
];

/**
 * Exact hostname or dot-separated subdomain match (prevents evil-example.com matching example.com).
 */
export function isHostExactOrSubdomain(
  hostname: string,
  allowedHosts: readonly string[]
): boolean {
  const normalized = hostname.toLowerCase().replace(/\.$/, '');
  if (!normalized) return false;
  return allowedHosts.some((allowed) => {
    const target = allowed.toLowerCase().replace(/\.$/, '');
    return normalized === target || normalized.endsWith(`.${target}`);
  });
}

export function isAllowedYouTubeHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/\.$/, '');
  return YOUTUBE_ALLOWED_HOSTS.includes(normalized);
}

/**
 * Validate an HTTP or HTTPS URL (rejects javascript:, data:, file:, chrome:, credentials).
 */
export function isSafeHttpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    if (parsed.username || parsed.password) {
      return false;
    }
    return parsed.hostname.length > 0;
  } catch {
    return false;
  }
}

/**
 * Validate an HTTPS-only URL.
 */
export function isSafeHttpsUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:') {
      return false;
    }
    if (parsed.username || parsed.password) {
      return false;
    }
    return parsed.hostname.length > 0;
  } catch {
    return false;
  }
}

export function isValidNotebookId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 128 &&
    /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(value) &&
    !value.includes('..')
  );
}

/**
 * Sanitize a single filename component against zip-slip (`../`, `/`, `\`, NUL,
 * leading dots, control chars, and Windows reserved device names).
 */
export function sanitizeExportFilename(rawName: string, extension?: string): string {
  let cleaned = rawName
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[/\\?%*:|"<>]/g, '-')
    .replace(/\.\.+/g, '_')
    .replace(/\s+/g, '_')
    .replace(/^[._-]+/, '')
    .replace(/[._-]+$/, '')
    .substring(0, 100)
    .replace(/^[._-]+/, '')
    .replace(/[._-]+$/, '');

  if (!cleaned || cleaned === '.' || cleaned === '..') {
    cleaned = 'untitled';
  }

  if (WINDOWS_RESERVED_BASENAMES.has(cleaned.toUpperCase())) {
    cleaned = `file_${cleaned}`;
  }

  if (!extension) {
    return cleaned;
  }

  const safeExt = extension.replace(/[^a-zA-Z0-9]/g, '').toLowerCase() || 'txt';
  return `${cleaned}.${safeExt}`;
}

export interface SvgPathSpec {
  readonly tag?: 'path' | 'polyline' | 'line';
  readonly attrs: Readonly<Record<string, string>>;
}

/**
 * Create an SVG icon using createElementNS (zero innerHTML usage).
 */
export function createSvgIcon(
  specs: readonly SvgPathSpec[],
  options: {
    readonly width?: number;
    readonly height?: number;
    readonly viewBox?: string;
    readonly className?: string;
    readonly fill?: string;
    readonly stroke?: string;
    readonly strokeWidth?: string;
  } = {}
): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', String(options.width ?? 20));
  svg.setAttribute('height', String(options.height ?? 20));
  svg.setAttribute('viewBox', options.viewBox ?? '0 0 24 24');
  svg.setAttribute('fill', options.fill ?? 'none');
  if (options.className) {
    svg.setAttribute('class', options.className);
  }
  if (options.stroke) {
    svg.setAttribute('stroke', options.stroke);
  }
  if (options.strokeWidth) {
    svg.setAttribute('stroke-width', options.strokeWidth);
  }

  for (const spec of specs) {
    const el = document.createElementNS(ns, spec.tag ?? 'path');
    for (const [k, v] of Object.entries(spec.attrs)) {
      el.setAttribute(k, v);
    }
    svg.appendChild(el);
  }

  return svg;
}
