/**
 * Secret & Path Redaction Primitive (Layer 0)
 *
 * Ensures cookies, Google auth tokens (SNlM0e/at, FdrFJe/sid), passwords,
 * Authorization headers, and sensitive internal paths never leak into logs
 * or MCP error responses.
 */

const SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  // Authorization / Cookie / Set-Cookie headers
  [/(authorization\s*[:=]\s*)(?:bearer\s+)?[^\s;,'"]+/gi, "$1[REDACTED]"],
  [/((?:set-)?cookie\s*[:=]\s*)[^\r\n]+/gi, "$1[REDACTED]"],
  // Google critical cookie key=value pairs
  [
    /\b((?:__Secure-(?:1|3)?P?SID(?:CC|TS)?|__Secure-OSID|SAPISID|APISID|HSID|SSID|OSID|SID)\s*=\s*)[^\s;,'"&]+/gi,
    "$1[REDACTED]",
  ],
  // NotebookLM / Google WIZ tokens (SNlM0e, FdrFJe, at=, f.sid=)
  [/("?(?:SNlM0e|FdrFJe)"?\s*[:=]\s*"?)[^"',\s}&]+/gi, "$1[REDACTED]"],
  [/([?&](?:at|f\.sid|token|key|password|passwd|secret)=)[^&\s'"]+/gi, "$1[REDACTED]"],
  [/(\b(?:at|f\.sid)=)[^&\s'"]+/gi, "$1[REDACTED]"],
  // Explicit password fields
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
