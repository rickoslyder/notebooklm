/**
 * Canonical Pure Security Policy Tables & URL/ID Validators (Layer 0)
 *
 * ZERO I/O imports. Live-called by http-safe, fs-safe, SessionManager,
 * CleanupManager, youtube-parser, bulk-import, ToolHandlers, and Zod schemas,
 * and exported directly to Lean 4 for formal verification.
 */

export const ALLOWED_STRICT_SCHEMES = ["https:"] as const;
export const ALLOWED_PUBLIC_SOURCE_SCHEMES = ["https:", "http:"] as const;

export const URL_POLICY_PROFILES = [
  "notebooklm",
  "youtube",
  "google_media",
  "public_https",
  "public_http_or_https",
] as const;

export type UrlPolicyProfile = (typeof URL_POLICY_PROFILES)[number];

export const NOTEBOOKLM_ALLOWED_HOSTS = ["notebooklm.google.com"] as const;

export const YOUTUBE_ALLOWED_HOSTS = [
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "music.youtube.com",
  "youtu.be",
] as const;

export const GOOGLE_MEDIA_ALLOWED_HOST_SUFFIXES = [
  ".googleusercontent.com",
  ".usercontent.goog",
  ".googleapis.com",
] as const;

export const CLEANUP_MODES = ["legacy", "all", "deep"] as const;
export type CleanupModePolicy = (typeof CLEANUP_MODES)[number];

export const CLEANUP_CATEGORY_IDS = [
  "legacy_installation",
  "current_installation",
  "npm_cache",
  "claude_cli_logs",
  "temp_backups",
  "claude_projects",
  "editor_logs",
  "trash_files",
] as const;

export type CleanupCategoryId = (typeof CLEANUP_CATEGORY_IDS)[number];

export const CLEANUP_MODE_MATRIX: Readonly<
  Record<CleanupModePolicy, Readonly<Record<CleanupCategoryId, boolean>>>
> = {
  legacy: {
    legacy_installation: true,
    current_installation: false,
    npm_cache: false,
    claude_cli_logs: false,
    temp_backups: false,
    claude_projects: false,
    editor_logs: false,
    trash_files: false,
  },
  all: {
    legacy_installation: true,
    current_installation: true,
    npm_cache: true,
    claude_cli_logs: true,
    temp_backups: true,
    claude_projects: false,
    editor_logs: false,
    trash_files: false,
  },
  deep: {
    legacy_installation: true,
    current_installation: true,
    npm_cache: true,
    claude_cli_logs: true,
    temp_backups: true,
    claude_projects: true,
    editor_logs: true,
    trash_files: true,
  },
} as const;

export function isCleanupCategoryAllowed(
  mode: CleanupModePolicy,
  category: CleanupCategoryId
): boolean {
  return CLEANUP_MODE_MATRIX[mode][category];
}

export const SECURITY_LIMITS = {
  maxHttpResponseBytes: 10 * 1024 * 1024, // 10 MiB
  maxAudioDownloadBytes: 50 * 1024 * 1024, // 50 MiB
  maxRedirects: 5,
  defaultHttpTimeoutMs: 15_000,
  maxBulkSources: 50,
  maxQuestionChars: 20_000,
  maxTextSourceChars: 500_000,
  maxNoteChars: 100_000,
  maxPlaylistVideos: 200,
  maxRssItems: 100,
  maxSessionsCeiling: 50,
  maxNotebookIdLen: 128,
  maxSessionIdLen: 64,
  maxTitleChars: 500,
  maxDescriptionChars: 5_000,
  maxTopicsCount: 50,
} as const;

export const ALLOWED_PROFILES = ["minimal", "standard", "full"] as const;
export type AllowedProfile = (typeof ALLOWED_PROFILES)[number];

function hasInvalidHostnameDots(hostname: string): boolean {
  return (
    !hostname ||
    hostname.startsWith(".") ||
    hostname.endsWith(".") ||
    hostname.includes("..")
  );
}

/**
 * Exact hostname or subdomain suffix check (prevents evil-example.com matching example.com
 * and rejects trailing/leading/consecutive dot hostnames).
 */
export function isHostInAllowlist(
  hostname: string,
  exactHosts: readonly string[],
  suffixes: readonly string[] = []
): boolean {
  if (hasInvalidHostnameDots(hostname)) {
    return false;
  }
  const normalized = hostname.toLowerCase();
  if (exactHosts.includes(normalized)) {
    return true;
  }
  return suffixes.some(
    (suffix) => normalized.endsWith(suffix) && normalized.length > suffix.length
  );
}

function isPrivateIpv4Octets(a: number, b: number): boolean {
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

function parseDottedIpv4(raw: string): [number, number, number, number] | null {
  const ipv4Match = raw.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!ipv4Match) return null;
  const octets = ipv4Match.slice(1).map((part) => {
    if (part.length > 1 && part.startsWith("0")) return -1;
    return Number.parseInt(part, 10);
  });
  if (octets.some((n) => n < 0 || n > 255)) {
    return null;
  }
  return [octets[0], octets[1], octets[2], octets[3]];
}

function expandIpv6ToGroups(ip: string): number[] | null {
  const withoutZone = ip.split("%")[0].toLowerCase();
  // Convert embedded IPv4 tail (e.g. ::ffff:127.0.0.1) to two 16-bit hex groups
  let normalized = withoutZone;
  const lastColon = normalized.lastIndexOf(":");
  if (lastColon !== -1 && normalized.slice(lastColon + 1).includes(".")) {
    const ipv4 = parseDottedIpv4(normalized.slice(lastColon + 1));
    if (!ipv4) return null;
    const hi = ((ipv4[0] << 8) | ipv4[1]).toString(16);
    const lo = ((ipv4[2] << 8) | ipv4[3]).toString(16);
    normalized = `${normalized.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const parts = normalized.split("::");
  if (parts.length > 2) return null;

  const left = parts[0] ? parts[0].split(":") : [];
  const right = parts.length === 2 && parts[1] ? parts[1].split(":") : [];

  const missing = 8 - (left.length + right.length);
  if (parts.length === 1 && missing !== 0) return null;
  if (parts.length === 2 && missing < 1) return null;

  const full = [
    ...left,
    ...Array.from({ length: Math.max(0, missing) }, () => "0"),
    ...right,
  ];
  if (full.length !== 8) return null;

  const groups: number[] = [];
  for (const g of full) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    groups.push(Number.parseInt(g, 16));
  }
  return groups;
}

/**
 * Validate a resolved IPv4 or IPv6 address (e.g., from DNS lookup) against private,
 * loopback, link-local, ULA, multicast, NAT64, documentation, and IPv4-mapped ranges.
 * Fails closed (returns true) for any malformed or non-global address.
 */
export function isPrivateOrLoopbackIp(ip: string): boolean {
  const raw = ip.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!raw) return true;

  if (raw.includes(":")) {
    const groups = expandIpv6ToGroups(raw);
    if (!groups) return true;

    // IPv4-mapped ::ffff:0:0/96
    if (
      groups[0] === 0 &&
      groups[1] === 0 &&
      groups[2] === 0 &&
      groups[3] === 0 &&
      groups[4] === 0 &&
      groups[5] === 0xffff
    ) {
      const a = (groups[6] >> 8) & 0xff;
      const b = groups[6] & 0xff;
      return isPrivateIpv4Octets(a, b);
    }

    // Fail-closed: allow ONLY public global unicast 2000::/3 excluding special-purpose prefixes
    const first = groups[0];
    if ((first & 0xe000) !== 0x2000) {
      return true;
    }
    // 2001:db8::/32 (documentation), 2001::/32 (Teredo), 2002::/16 (6to4)
    if (first === 0x2001 && (groups[1] === 0x0db8 || groups[1] === 0x0000)) {
      return true;
    }
    if (first === 0x2002) {
      return true;
    }
    return false;
  }

  const ipv4 = parseDottedIpv4(raw);
  if (!ipv4) return true;
  return isPrivateIpv4Octets(ipv4[0], ipv4[1]);
}

/**
 * Detect private, loopback, link-local, metadata, or obfuscated numeric hostnames.
 */
export function isPrivateOrLoopbackHost(hostname: string): boolean {
  const raw = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (!raw) return true;

  if (
    raw === "localhost" ||
    raw.endsWith(".localhost") ||
    raw.endsWith(".local") ||
    raw.endsWith(".internal") ||
    raw === "metadata.google.internal" ||
    raw === "metadata"
  ) {
    return true;
  }

  // Reject raw IPv6 literals for external URL inputs
  if (raw.includes(":")) {
    return true;
  }

  // Obfuscated single-integer IPv4 or hex/octal IPv4 (e.g. 2130706433, 0x7f000001, 0177.0.0.1)
  if (/^\d+$/.test(raw) || /^0x[0-9a-f]+$/i.test(raw)) {
    return true;
  }

  const ipv4Match = raw.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const octets = parseDottedIpv4(raw);
    if (!octets) {
      return true;
    }
    return isPrivateIpv4Octets(octets[0], octets[1]);
  }

  // Dotted hex or octal segments (e.g. 0x7f.0.0.1 or 0177.0.0.1)
  if (
    raw
      .split(".")
      .every((seg) => /^0x[0-9a-f]+$/i.test(seg) || /^0[0-7]+$/.test(seg) || /^\d+$/.test(seg))
  ) {
    return true;
  }

  return false;
}

export interface UrlValidationResult {
  readonly ok: boolean;
  readonly normalizedUrl?: string;
  readonly error?: string;
}

/**
 * Pure URL validator enforcing scheme, host allowlist/SSRF rules, credentials ban,
 * and default-port policy.
 */
export function validateUrlForProfile(
  rawUrl: string,
  profile: UrlPolicyProfile
): UrlValidationResult {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 4096) {
    return { ok: false, error: "URL is empty or exceeds maximum length" };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: "Invalid URL format" };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, error: "Credentials in URL are not allowed" };
  }

  const allowedSchemes: readonly string[] =
    profile === "public_http_or_https"
      ? ALLOWED_PUBLIC_SOURCE_SCHEMES
      : ALLOWED_STRICT_SCHEMES;

  if (!allowedSchemes.includes(parsed.protocol)) {
    return {
      ok: false,
      error: `Disallowed URL scheme "${parsed.protocol}" for policy "${profile}"`,
    };
  }

  // Reject explicit non-default ports (URL parser normalizes default ports 443/80 to "")
  if (parsed.port !== "") {
    return { ok: false, error: `Non-default port "${parsed.port}" is not allowed` };
  }

  const host = parsed.hostname.toLowerCase();
  if (hasInvalidHostnameDots(host)) {
    return {
      ok: false,
      error: "Invalid hostname format (trailing, leading, or consecutive dots are not allowed)",
    };
  }
  if (isPrivateOrLoopbackHost(host)) {
    return { ok: false, error: "Private, loopback, or link-local hosts are not allowed" };
  }

  if (profile === "notebooklm") {
    if (!isHostInAllowlist(host, NOTEBOOKLM_ALLOWED_HOSTS)) {
      return { ok: false, error: "URL host must be notebooklm.google.com" };
    }
  } else if (profile === "youtube") {
    if (!isHostInAllowlist(host, YOUTUBE_ALLOWED_HOSTS)) {
      return { ok: false, error: "URL host must be an allowlisted YouTube domain" };
    }
  } else if (profile === "google_media") {
    if (
      !isHostInAllowlist(
        host,
        NOTEBOOKLM_ALLOWED_HOSTS,
        GOOGLE_MEDIA_ALLOWED_HOST_SUFFIXES
      )
    ) {
      return {
        ok: false,
        error: "URL host must be an allowlisted NotebookLM or Google media domain",
      };
    }
  }

  return { ok: true, normalizedUrl: parsed.toString() };
}

export function isValidNotebookId(id: string): boolean {
  return (
    typeof id === "string" &&
    id.length > 0 &&
    id.length <= SECURITY_LIMITS.maxNotebookIdLen &&
    /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(id) &&
    !id.includes("..")
  );
}

export function isValidSessionId(id: string): boolean {
  return (
    typeof id === "string" &&
    id.length > 0 &&
    id.length <= SECURITY_LIMITS.maxSessionIdLen &&
    /^[a-zA-Z0-9_-]+$/.test(id)
  );
}

export function isValidEntityId(id: string): boolean {
  return (
    typeof id === "string" &&
    id.length > 0 &&
    id.length <= 256 &&
    /^[a-zA-Z0-9._-]+$/.test(id) &&
    !id.includes("..")
  );
}
