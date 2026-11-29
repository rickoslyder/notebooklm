/**
 * Secret & Path Redaction Primitive (Layer 0)
 *
 * Ensures cookies, Google auth tokens (SNlM0e/at, FdrFJe/sid), passwords,
 * Authorization headers, and sensitive internal paths never leak into logs
 * or MCP error responses.
 */

const SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  // Authorization headers (Bearer, Basic, SAPISIDHASH / SAPISID1PHASH / SAPISID3PHASH, or any scheme)
  [
    /(authorization\s*[:=]\s*)(?:(?:sapisidhash|sapisid1phash|sapisid3phash|bearer|basic|digest|oauth|token|[a-z0-9._-]+)\s+[^\s;,'"\r\n]+(?:\s+(?:sapisid1phash|sapisid3phash)\s+[^\s;,'"\r\n]+)*|[^\s;,'"\r\n]+)/gi,
    "$1[REDACTED]",
  ],
  [/((?:set-)?cookie\s*[:=]\s*)[^\r\n]+/gi, "$1[REDACTED]"],
  // JSON cookie objects (e.g. Playwright storageState {"name":"SID",...,"value":"..."})
  [
    /("name"\s*:\s*"(?:__Secure-(?:1|3)?P?SID(?:CC|TS)?|__Secure-OSID|SAPISID|APISID|HSID|SSID|OSID|SID)"[^}]*"value"\s*:\s*")[^"]*"/gi,
    '$1[REDACTED]"',
  ],
  [
    /("value"\s*:\s*")[^"]*("[^}]*"name"\s*:\s*"(?:__Secure-(?:1|3)?P?SID(?:CC|TS)?|__Secure-OSID|SAPISID|APISID|HSID|SSID|OSID|SID)")/gi,
    '$1[REDACTED]$2',
  ],
  // Google critical cookie key=value pairs
  [
    /\b((?:__Secure-(?:1|3)?P?SID(?:CC|TS)?|__Secure-OSID|SAPISID|APISID|HSID|SSID|OSID|SID)\s*=\s*)[^\s;,'"&]+/gi,
    "$1[REDACTED]",
  ],
  // NotebookLM / Google WIZ tokens (SNlM0e, FdrFJe, at=, f.sid=)
  [/("?(?:SNlM0e|FdrFJe)"?\s*[:=]\s*"?)[^"',\s}&]+/gi, "$1[REDACTED]"],
  [/([?&](?:at|f\.sid|token|key|password|passwd|secret)=)[^&\s'"]+/gi, "$1[REDACTED]"],
  [/(\b(?:at|f\.sid)=)[^&\s'"]+/gi, "$1[REDACTED]"],
  // Quoted password/secret fields (supports multi-word passwords containing spaces)
  [
    /("?(?:password|passwd|loginPassword|LOGIN_PASSWORD|secret)"?\s*[:=]\s*")[^"]*"/gi,
    '$1[REDACTED]"',
  ],
  [
    /('?(?:password|passwd|loginPassword|LOGIN_PASSWORD|secret)'?\s*[:=]\s*')[^']*'/gi,
    "$1[REDACTED]'",
  ],
  // Unquoted explicit password fields
  [/("?(?:password|passwd|loginPassword|LOGIN_PASSWORD)"?\s*[:=]\s*"?)[^"',\s}]+/gi, "$1[REDACTED]"],
];

/**
 * Redact secrets (cookies, tokens, auth headers, passwords) from arbitrary text.
 */
export function redactSecrets(input: string): string {
  let out = input;
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

/**
 * Produce a safe error message for MCP tool responses: redacts secrets and
 * masks user home directory prefixes so internal host paths are not leaked.
 */
export function sanitizeErrorMessage(error: unknown, homeDir?: string): string {
  const raw = error instanceof Error ? error.message : String(error);
  let cleaned = redactSecrets(raw);
  if (homeDir && homeDir.length > 1) {
    const escaped = homeDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    cleaned = cleaned.replace(new RegExp(escaped, "g"), "~");
  }
  return cleaned;
}
