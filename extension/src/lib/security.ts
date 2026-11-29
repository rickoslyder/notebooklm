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
 * Actions that content scripts running in arbitrary http(s) web tabs are permitted
 * to invoke in the background service worker. Privileged actions (tab enumeration,
 * settings mutation, notebook deletion, etc.) require extension-origin pages.
 */
export const CONTENT_SCRIPT_ALLOWED_ACTIONS: ReadonlySet<string> = new Set([
  'listNotebooks',
  'createNotebook',
  'addSource',
  'elementPicked',
  'trackImport',
  'trackNotebookCreated',
]);

export interface MessageSenderLike {
  readonly id?: string;
  readonly tab?: unknown;
  readonly url?: string;
}

/**
 * Fail-closed runtime sender identity verification.
 * Rejects missing/empty sender.id or missing chrome.runtime.id.
 */
export function isAuthorizedRuntimeSender(
  sender: MessageSenderLike | undefined,
  runtimeId: string | undefined
): boolean {
  return Boolean(
    runtimeId &&
      sender &&
      typeof sender.id === 'string' &&
      sender.id.length > 0 &&
      sender.id === runtimeId
  );
}

/**
 * Returns true strictly for privileged extension-origin pages (popup/options)
 * with no web tab context and a URL rooted at chrome.runtime.getURL('').
 */
export function isExtensionOriginSender(
  sender: MessageSenderLike | undefined,
  runtimeId: string | undefined,
  extensionBaseUrl: string | undefined
): boolean {
  if (!isAuthorizedRuntimeSender(sender, runtimeId)) {
    return false;
  }
  if (!extensionBaseUrl || !sender) {
    return false;
  }
  return (
    !sender.tab &&
    typeof sender.url === 'string' &&
    sender.url.startsWith(extensionBaseUrl)
  );
}

/**
 * Enforce sender identity AND popup-vs-content-script privilege separation.
 */
export function isActionAllowedForSender(
  action: string,
  sender: MessageSenderLike | undefined,
  runtimeId: string | undefined,
  extensionBaseUrl: string | undefined
): boolean {
  if (!isAuthorizedRuntimeSender(sender, runtimeId)) {
    return false;
  }
  if (isExtensionOriginSender(sender, runtimeId, extensionBaseUrl)) {
    return true;
  }
  return CONTENT_SCRIPT_ALLOWED_ACTIONS.has(action);
}

function isInvalidHostnameShape(hostname: string): boolean {
  return (
    !hostname ||
    hostname.startsWith('.') ||
    hostname.endsWith('.') ||
    hostname.includes('..')
  );
}

/**
 * Exact hostname or dot-separated subdomain match (prevents evil-example.com matching example.com
 * and rejects trailing-dot / empty-label hostnames).
 */
export function isHostExactOrSubdomain(
  hostname: string,
  allowedHosts: readonly string[]
): boolean {
  if (isInvalidHostnameShape(hostname)) return false;
  const normalized = hostname.toLowerCase();
  return allowedHosts.some((allowed) => {
    if (isInvalidHostnameShape(allowed)) return false;
    const target = allowed.toLowerCase();
    return normalized === target || normalized.endsWith(`.${target}`);
  });
}

export function isAllowedYouTubeHost(hostname: string): boolean {
  if (isInvalidHostnameShape(hostname)) return false;
  const normalized = hostname.toLowerCase();
  return YOUTUBE_ALLOWED_HOSTS.includes(normalized);
}

/**
 * Validate an HTTP or HTTPS URL (rejects javascript:, data:, file:, chrome:, credentials,
 * and trailing-dot / multi-dot hostnames).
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
    return !isInvalidHostnameShape(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * Validate an HTTPS-only URL (rejects trailing-dot / multi-dot hostnames and credentials).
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
    return !isInvalidHostnameShape(parsed.hostname);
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

function stripLoneSurrogates(input: string): string {
  let out = '';
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < input.length ? input.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += input[i] + input[i + 1];
        i++;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      // Drop unmatched low surrogate
    } else {
      out += input[i];
    }
  }
  return out;
}

function truncateUtf8Safe(input: string, maxUtf8Bytes: number): string {
  const encoder = new TextEncoder();
  let out = '';
  let bytes = 0;
  for (const cp of input) {
    const cpBytes = encoder.encode(cp).length;
    if (bytes + cpBytes > maxUtf8Bytes) {
      break;
    }
    out += cp;
    bytes += cpBytes;
  }
  return out;
}

/**
 * Sanitize a single filename component against zip-slip (`../`, `/`, `\`, NUL,
 * leading dots, control chars, Windows reserved device stems including with
 * extensions/trailing spaces, lone surrogates, and >255 UTF-8 byte limits).
 */
export function sanitizeExportFilename(rawName: string, extension?: string): string {
  const safeExt = extension
    ? extension.replace(/[^a-zA-Z0-9]/g, '').toLowerCase().slice(0, 16) || 'txt'
    : undefined;

  // Keep stem <= 200 UTF-8 bytes so file_ prefix + dedup suffix + .ext always fits <= 255 bytes
  const maxStemBytes = 200;

  let cleaned = stripLoneSurrogates(rawName)
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[/\\?%*:|"<>]/g, '-')
    .replace(/\.\.+/g, '_')
    .replace(/\s+\./g, '.')
    .replace(/\s+/g, '_')
    .replace(/^[._-]+/, '')
    .replace(/[._-]+$/, '');

  cleaned = truncateUtf8Safe(cleaned, maxStemBytes)
    .replace(/^[._-]+/, '')
    .replace(/[._-]+$/, '');

  if (!cleaned || cleaned === '.' || cleaned === '..') {
    cleaned = 'untitled';
  }

  // Strip trailing spaces/dots before checking the stem before the first dot
  const stemBeforeDot = cleaned.split('.')[0].replace(/[\s.]+$/, '').toUpperCase();
  if (WINDOWS_RESERVED_BASENAMES.has(stemBeforeDot)) {
    cleaned = truncateUtf8Safe(`file_${cleaned}`, maxStemBytes)
      .replace(/^[._-]+/, '')
      .replace(/[._-]+$/, '');
  }

  if (!safeExt) {
    return cleaned;
  }

  return `${cleaned}.${safeExt}`;
}

/**
 * Read a Fetch Response body incrementally as UTF-8 text while enforcing a strict
 * byte cap and cancelling the stream immediately on oversize.
 */
export async function readResponseTextWithCap(
  response: Response,
  maxBytes: number
): Promise<string> {
  const contentLengthHeader = response.headers.get('content-length');
  if (contentLengthHeader) {
    const declared = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      try {
        await response.body?.cancel();
      } catch {
        // Ignore cancel errors
      }
      throw new Error(
        `Response Content-Length (${declared} bytes) exceeds limit (${maxBytes} bytes)`
      );
    }
  }

  if (!response.body) {
    const buf = await response.arrayBuffer();
    if (buf.byteLength > maxBytes) {
      throw new Error(
        `Response body (${buf.byteLength} bytes) exceeds limit (${maxBytes} bytes)`
      );
    }
    return new TextDecoder('utf-8', { fatal: false }).decode(buf);
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // Ignore cancel error
        }
        throw new Error(`Response body exceeded maximum allowed size (${maxBytes} bytes)`);
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Ignore releaseLock error
    }
  }

  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(merged);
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
