/**
 * Hardened HTTP Fetch Primitive (Layer 0)
 *
 * SOLE owner of all fetch() calls in mcp/src/ (both Node-side safeFetch and
 * browser-context safePageFetch). Enforces:
 * - Canonical URL scheme & host allowlist / SSRF policy from core/security-policy.ts
 * - Default ports only, no embedded credentials
 * - redirect: "manual" with re-validated redirect hops bounded by maxRedirects
 * - AbortController timeout with guaranteed timer cleanup
 * - Streaming byte cap with response.body?.cancel() on oversize
 * - Canonical HTTP status classification from core/auth-lifecycle.ts
 * - Secret redaction on all errors via primitives/redact.ts
 */

import type { Page } from "patchright";
import {
  SECURITY_LIMITS,
  validateUrlForProfile,
  type UrlPolicyProfile,
} from "../core/security-policy.js";
import {
  classifyHttpStatus,
  getApiErrorPolicy,
  type ApiErrorKind,
} from "../core/auth-lifecycle.js";
import { redactSecrets } from "./redact.js";

export class HttpPolicyError extends Error {
  public readonly kind: ApiErrorKind;
  public readonly status?: number;
  public readonly retryable: boolean;

  constructor(kind: ApiErrorKind, message: string, status?: number) {
    super(redactSecrets(message));
    this.name = "HttpPolicyError";
    this.kind = kind;
    this.status = status;
    this.retryable = getApiErrorPolicy(kind).retryable;
  }
}

export interface SafeFetchOptions {
  readonly profile: UrlPolicyProfile;
  readonly method?: "GET" | "POST";
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
  readonly maxRedirects?: number;
  /** Injectable fetch implementation for deterministic offline unit/chaos testing. */
  readonly fetchImpl?: typeof fetch;
}

export interface SafeFetchBytesResult {
  readonly url: string;
  readonly status: number;
  readonly bytes: Uint8Array;
  readonly contentType: string;
}

export interface SafeFetchTextResult {
  readonly url: string;
  readonly status: number;
  readonly text: string;
  readonly contentType: string;
}

async function readResponseWithCap(
  response: Response,
  maxBytes: number
): Promise<Uint8Array> {
  const contentLengthHeader = response.headers.get("content-length");
  if (contentLengthHeader) {
    const declared = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      try {
        await response.body?.cancel();
      } catch {
        // Ignore cancel errors
      }
      throw new HttpPolicyError(
        "oversized_response",
        `Response Content-Length (${declared} bytes) exceeds limit (${maxBytes} bytes)`
      );
    }
  }

  if (!response.body) {
    const ab = await response.arrayBuffer();
    if (ab.byteLength > maxBytes) {
      throw new HttpPolicyError(
        "oversized_response",
        `Response body (${ab.byteLength} bytes) exceeds limit (${maxBytes} bytes)`
      );
    }
    return new Uint8Array(ab);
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
        try {
          await response.body.cancel();
        } catch {
          // Ignore cancel error
        }
        throw new HttpPolicyError(
          "oversized_response",
          `Response body exceeded maximum allowed size (${maxBytes} bytes)`
        );
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Already released or cancelled
    }
  }

  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

/**
 * Execute a hardened Node-side HTTP fetch returning bounded raw bytes.
 */
export async function safeFetchBytes(
  rawUrl: string,
  options: SafeFetchOptions
): Promise<SafeFetchBytesResult> {
  const {
    profile,
    method = "GET",
    headers,
    body,
    timeoutMs = SECURITY_LIMITS.defaultHttpTimeoutMs,
    maxBytes = SECURITY_LIMITS.maxHttpResponseBytes,
    maxRedirects = SECURITY_LIMITS.maxRedirects,
    fetchImpl = fetch,
  } = options;

  let currentUrl = rawUrl;
  let redirectsFollowed = 0;

  while (true) {
    const validation = validateUrlForProfile(currentUrl, profile);
    if (!validation.ok || !validation.normalizedUrl) {
      throw new HttpPolicyError(
        "policy_blocked",
        validation.error || "URL blocked by security policy"
      );
    }
    currentUrl = validation.normalizedUrl;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    let response: Response;
    try {
      response = await fetchImpl(currentUrl, {
        method,
        headers: headers ? { ...headers } : undefined,
        body,
        redirect: "manual",
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      const isAbort = err instanceof Error && err.name === "AbortError";
      throw new HttpPolicyError(
        "transient_network",
        isAbort
          ? `HTTP request timed out after ${timeoutMs}ms`
          : `HTTP request failed: ${redactSecrets(err instanceof Error ? err.message : String(err))}`
      );
    }

    try {
      // Handle explicit redirects with strict re-validation on every hop
      if (
        response.status === 301 ||
        response.status === 302 ||
        response.status === 303 ||
        response.status === 307 ||
        response.status === 308
      ) {
        try {
          await response.body?.cancel();
        } catch {
          // Ignore cancel error
        }
        const location = response.headers.get("location");
        if (!location) {
          throw new HttpPolicyError(
            "policy_blocked",
            `Redirect response (${response.status}) missing Location header`,
            response.status
          );
        }
        if (redirectsFollowed >= maxRedirects) {
          throw new HttpPolicyError(
            "policy_blocked",
            `Exceeded maximum redirect hops (${maxRedirects})`,
            response.status
          );
        }
        let nextUrl: string;
        try {
          nextUrl = new URL(location, currentUrl).toString();
        } catch {
          throw new HttpPolicyError(
            "policy_blocked",
            "Malformed redirect Location header",
            response.status
          );
        }
        redirectsFollowed++;
        currentUrl = nextUrl;
        continue;
      }

      const errorKind = classifyHttpStatus(response.status);
      if (errorKind !== "ok") {
        try {
          await response.body?.cancel();
        } catch {
          // Ignore cancel error
        }
        throw new HttpPolicyError(
          errorKind,
          `HTTP request failed with status ${response.status}`,
          response.status
        );
      }

      const bytes = await readResponseWithCap(response, maxBytes);
      return {
        url: currentUrl,
        status: response.status,
        bytes,
        contentType: response.headers.get("content-type") || "",
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * Execute a hardened Node-side HTTP fetch returning bounded UTF-8 text.
 */
export async function safeFetchText(
  rawUrl: string,
  options: SafeFetchOptions
): Promise<SafeFetchTextResult> {
  const result = await safeFetchBytes(rawUrl, options);
  const decoder = new TextDecoder("utf-8", { fatal: false });
  return {
    url: result.url,
    status: result.status,
    text: decoder.decode(result.bytes),
    contentType: result.contentType,
  };
}

export interface SafePageFetchOptions {
  readonly profile: UrlPolicyProfile;
  readonly baseOrigin?: string;
  readonly method?: "GET" | "POST";
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly credentials?: "include" | "same-origin" | "omit";
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
  readonly responseMode?: "text" | "base64";
}

export interface SafePageFetchResult {
  readonly success: boolean;
  readonly status?: number;
  readonly text?: string;
  readonly base64?: string;
  readonly errorKind?: ApiErrorKind;
  readonly error?: string;
}

/**
 * Hardened browser-page fetch wrapper used for authenticated NotebookLM RPC calls
 * and NotebookLM media downloads. Validates the target URL against canonical
 * security policy BEFORE executing inside page.evaluate(), enforces timeout,
 * manual redirects (no cross-origin smuggling), and byte cap.
 */
export async function safePageFetch(
  page: Page,
  rawUrl: string,
  options: SafePageFetchOptions
): Promise<SafePageFetchResult> {
  const {
    profile,
    baseOrigin,
    method = "GET",
    headers,
    body,
    credentials = "include",
    timeoutMs = SECURITY_LIMITS.defaultHttpTimeoutMs,
    maxBytes = SECURITY_LIMITS.maxHttpResponseBytes,
    responseMode = "text",
  } = options;

  let resolvedUrl: string;
  try {
    resolvedUrl = baseOrigin ? new URL(rawUrl, baseOrigin).toString() : rawUrl;
  } catch {
    return {
      success: false,
      errorKind: "policy_blocked",
      error: "Invalid URL format",
    };
  }

  const validation = validateUrlForProfile(resolvedUrl, profile);
  if (!validation.ok || !validation.normalizedUrl) {
    return {
      success: false,
      errorKind: "policy_blocked",
      error: validation.error || "URL blocked by security policy",
    };
  }

  const targetForPage =
    baseOrigin && rawUrl.startsWith("/") ? rawUrl : validation.normalizedUrl;

  const evalResult = await page.evaluate(
    async (req: {
      url: string;
      method: string;
      headers?: Record<string, string>;
      body?: string;
      credentials: RequestCredentials;
      timeoutMs: number;
      maxBytes: number;
      responseMode: "text" | "base64";
    }): Promise<{
      success: boolean;
      status?: number;
      text?: string;
      base64?: string;
      oversized?: boolean;
      redirected?: boolean;
      error?: string;
    }> => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), req.timeoutMs);
      try {
        const response = await fetch(req.url, {
          method: req.method,
          headers: req.headers,
          body: req.body,
          credentials: req.credentials,
          redirect: "manual",
          signal: controller.signal,
        });

        if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
          try {
            await response.body?.cancel();
          } catch {
            // Ignore
          }
          return {
            success: false,
            status: response.status,
            redirected: true,
            error: `Unexpected redirect status: ${response.status}`,
          };
        }

        if (!response.ok) {
          try {
            await response.body?.cancel();
          } catch {
            // Ignore
          }
          return {
            success: false,
            status: response.status,
            error: `Request failed: ${response.status}`,
          };
        }

        const cl = response.headers.get("content-length");
        if (cl && Number.parseInt(cl, 10) > req.maxBytes) {
          try {
            await response.body?.cancel();
          } catch {
            // Ignore
          }
          return {
            success: false,
            status: response.status,
            oversized: true,
            error: `Response exceeded maximum allowed size (${req.maxBytes} bytes)`,
          };
        }

        if (req.responseMode === "base64") {
          const buf = await response.arrayBuffer();
          if (buf.byteLength > req.maxBytes) {
            return {
              success: false,
              status: response.status,
              oversized: true,
              error: `Response exceeded maximum allowed size (${req.maxBytes} bytes)`,
            };
          }
          const bytes = new Uint8Array(buf);
          let binary = "";
          const chunkSize = 0x8000;
          for (let i = 0; i < bytes.length; i += chunkSize) {
            binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
          }
          return {
            success: true,
            status: response.status,
            base64: btoa(binary),
          };
        }

        const text = await response.text();
        if (text.length > req.maxBytes) {
          return {
            success: false,
            status: response.status,
            oversized: true,
            error: `Response exceeded maximum allowed size (${req.maxBytes} bytes)`,
          };
        }

        return {
          success: true,
          status: response.status,
          text,
        };
      } catch (err) {
        return {
          success: false,
          error: err instanceof Error ? err.message : String(err),
        };
      } finally {
        clearTimeout(timer);
      }
    },
    {
      url: targetForPage,
      method,
      headers: headers ? { ...headers } : undefined,
      body,
      credentials,
      timeoutMs,
      maxBytes,
      responseMode,
    }
  );

  if (!evalResult.success) {
    const errorKind: ApiErrorKind = evalResult.oversized
      ? "oversized_response"
      : evalResult.redirected
        ? "policy_blocked"
        : evalResult.status !== undefined
          ? classifyHttpStatus(evalResult.status)
          : "transient_network";
    return {
      success: false,
      status: evalResult.status,
      errorKind,
      error: redactSecrets(evalResult.error || "Browser fetch failed"),
    };
  }

  return {
    success: true,
    status: evalResult.status,
    text: evalResult.text,
    base64: evalResult.base64,
  };
}
