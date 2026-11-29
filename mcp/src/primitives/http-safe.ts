/**
 * Hardened HTTP Fetch Primitive (Layer 0)
 *
 * SOLE owner of all fetch() / HTTP client calls in mcp/src/ (both Node-side
 * safeFetch and browser-context safePageFetch). Enforces:
 * - Canonical URL scheme & host allowlist / SSRF policy from core/security-policy.ts
 * - Socket-connect DNS lookup validation rejecting private/loopback/non-public IPs (anti DNS-rebinding)
 * - Default ports only, no embedded credentials, no trailing-dot hostnames
 * - redirect: "manual" with re-validated hops, cross-origin credential stripping
 *   (Authorization, Proxy-Authorization, Cookie), 301/302/303 POST->GET downgrade
 *   without body forwarding, and cross-origin 307/308 body refusal
 * - AbortController timeout wired into streaming body reads (cancelling stalled streams immediately)
 * - Incremental streaming byte caps (both Node and browser-page) with immediate reader cancellation
 * - Canonical HTTP status classification & API error policy from core/auth-lifecycle.ts
 * - Secret redaction on all errors via primitives/redact.ts
 */

import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import type net from "node:net";
import type { Page } from "patchright";
import {
  isPrivateOrLoopbackIp,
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

const CROSS_ORIGIN_SENSITIVE_HEADERS: ReadonlySet<string> = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
]);

const BODY_HEADERS: ReadonlySet<string> = new Set([
  "content-length",
  "content-type",
]);

const NULL_BODY_STATUSES: ReadonlySet<number> = new Set([101, 204, 205, 304]);

export interface DnsLookupEntry {
  readonly address: string;
  readonly family: number;
}

export type DnsLookupFn = (hostname: string) => Promise<readonly DnsLookupEntry[]>;

export class HttpPolicyError extends Error {
  public readonly kind: ApiErrorKind;
  public readonly status?: number;
  public readonly retryable: boolean;
  public readonly requiresReauth: boolean;
  public readonly terminalForRequest: boolean;

  constructor(kind: ApiErrorKind, message: string, status?: number) {
    super(redactSecrets(message));
    this.name = "HttpPolicyError";
    this.kind = kind;
    this.status = status;
    const policy = getApiErrorPolicy(kind);
    this.retryable = policy.retryable;
    this.requiresReauth = policy.requiresReauth;
    this.terminalForRequest = policy.terminalForRequest;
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
  /** Injectable DNS resolver for deterministic offline DNS-rebinding tests. */
  readonly dnsLookup?: DnsLookupFn;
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

function stripHeadersCaseInsensitive(
  headers: Readonly<Record<string, string>> | undefined,
  stripSet: ReadonlySet<string>
): Record<string, string> | undefined {
  if (!headers) return undefined;
  const out: Record<string, string> = {};
  let count = 0;
  for (const [key, value] of Object.entries(headers)) {
    if (!stripSet.has(key.toLowerCase())) {
      out[key] = value;
      count++;
    }
  }
  return count > 0 ? out : undefined;
}

async function defaultDnsLookup(hostname: string): Promise<readonly DnsLookupEntry[]> {
  const entries = await dns.promises.lookup(hostname, { all: true, verbatim: true });
  return entries.map((e) => ({ address: e.address, family: e.family }));
}

/**
 * Resolve hostname via DNS and verify EVERY returned IP is a public routable address
 * (blocks DNS rebinding to private, loopback, link-local, metadata, ULA, or mapped IPs).
 */
export async function resolveAndValidatePublicIps(
  hostname: string,
  dnsLookup: DnsLookupFn = defaultDnsLookup
): Promise<readonly DnsLookupEntry[]> {
  const entries = await dnsLookup(hostname);
  if (!entries || entries.length === 0) {
    throw new HttpPolicyError(
      "transient_network",
      `DNS lookup returned no addresses for host "${hostname}"`
    );
  }

  for (const entry of entries) {
    if (isPrivateOrLoopbackIp(entry.address)) {
      throw new HttpPolicyError(
        "policy_blocked",
        `DNS resolution for "${hostname}" resolved to disallowed private/loopback IP`
      );
    }
  }

  return entries;
}

/**
 * Create a Node socket-connect lookup function pinned to validated public IPs
 * so TCP connects directly to the checked IP while preserving TLS SNI and Host header.
 */
export function createDnsSafeLookup(
  dnsLookup: DnsLookupFn = defaultDnsLookup
): net.LookupFunction {
  return (hostname, options, callback) => {
    const opts = typeof options === "number" ? { family: options } : options;
    resolveAndValidatePublicIps(hostname, dnsLookup)
      .then((entries) => {
        const filtered =
          opts?.family === 4 || opts?.family === 6
            ? entries.filter((e) => e.family === opts.family)
            : entries;
        const chosen = filtered.length > 0 ? filtered : entries;
        if (opts?.all) {
          (
            callback as (
              err: NodeJS.ErrnoException | null,
              addresses: dns.LookupAddress[]
            ) => void
          )(
            null,
            chosen.map((e) => ({ address: e.address, family: e.family }))
          );
        } else {
          (
            callback as (
              err: NodeJS.ErrnoException | null,
              address: string,
              family: number
            ) => void
          )(null, chosen[0].address, chosen[0].family);
        }
      })
      .catch((err: unknown) => {
        const errorObj = err instanceof Error ? err : new Error(String(err));
        (
          callback as (
            err: NodeJS.ErrnoException | null,
            address: string,
            family: number
          ) => void
        )(errorObj as NodeJS.ErrnoException, "", 0);
      });
  };
}

/**
 * Node-native HTTP/HTTPS transport pinned to DNS-validated public IPs at socket-connect time.
 */
async function safeNodeFetch(
  urlStr: string,
  init: {
    readonly method: "GET" | "POST";
    readonly headers?: Readonly<Record<string, string>>;
    readonly body?: string;
    readonly signal: AbortSignal;
  },
  dnsLookup: DnsLookupFn
): Promise<Response> {
  const url = new URL(urlStr);
  const isHttps = url.protocol === "https:";
  const transport = isHttps ? https : http;
  const safeLookup = createDnsSafeLookup(dnsLookup);

  return new Promise<Response>((resolve, reject) => {
    if (init.signal.aborted) {
      const abortErr = new Error("The operation was aborted");
      abortErr.name = "AbortError";
      reject(abortErr);
      return;
    }

    let settled = false;
    const finishReject = (err: unknown) => {
      if (settled) return;
      settled = true;
      init.signal.removeEventListener("abort", onAbort);
      reject(err);
    };

    const req = transport.request(
      url,
      {
        method: init.method,
        headers: init.headers ? { ...init.headers } : undefined,
        lookup: safeLookup,
      },
      (res) => {
        if (settled) {
          res.destroy();
          return;
        }
        settled = true;

        const status = res.statusCode ?? 500;
        const respHeaders = new Headers();
        for (const [k, v] of Object.entries(res.headers)) {
          if (v === undefined) continue;
          if (Array.isArray(v)) {
            for (const item of v) respHeaders.append(k, item);
          } else {
            respHeaders.set(k, v);
          }
        }

        if (NULL_BODY_STATUSES.has(status)) {
          res.resume();
          init.signal.removeEventListener("abort", onAbort);
          resolve(new Response(null, { status, headers: respHeaders }));
          return;
        }

        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const onStreamAbort = () => {
              res.destroy();
              req.destroy();
              const abortErr = new Error("The operation was aborted");
              abortErr.name = "AbortError";
              try {
                controller.error(abortErr);
              } catch {
                // Already errored/closed
              }
            };
            if (init.signal.aborted) {
              onStreamAbort();
              return;
            }
            init.signal.addEventListener("abort", onStreamAbort, { once: true });

            res.on("data", (chunk: Buffer) => {
              try {
                controller.enqueue(
                  new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
                );
              } catch {
                res.destroy();
              }
            });
            res.on("end", () => {
              init.signal.removeEventListener("abort", onStreamAbort);
              try {
                controller.close();
              } catch {
                // Already closed
              }
            });
            res.on("error", (err) => {
              init.signal.removeEventListener("abort", onStreamAbort);
              try {
                controller.error(err);
              } catch {
                // Already errored
              }
            });
          },
          cancel() {
            res.destroy();
            req.destroy();
          },
        });

        init.signal.removeEventListener("abort", onAbort);
        resolve(new Response(stream, { status, headers: respHeaders }));
      }
    );

    const onAbort = () => {
      req.destroy();
      const abortErr = new Error("The operation was aborted");
      abortErr.name = "AbortError";
      finishReject(abortErr);
    };

    init.signal.addEventListener("abort", onAbort, { once: true });
    req.on("error", (err) => finishReject(err));

    if (init.body !== undefined) {
      req.write(init.body);
    }
    req.end();
  });
}

function isAbortLikeError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return (
    err.name === "AbortError" ||
    err.name === "TimeoutError" ||
    /aborted|timeout/i.test(err.message)
  );
}

async function readResponseWithCap(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
  timeoutMs: number
): Promise<Uint8Array> {
  if (signal.aborted) {
    try {
      await response.body?.cancel();
    } catch {
      // Ignore cancel error
    }
    throw new HttpPolicyError(
      "transient_network",
      `HTTP request timed out after ${timeoutMs}ms`
    );
  }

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
    let onAbort: (() => void) | null = null;
    const abortPromise = new Promise<never>((_resolve, reject) => {
      onAbort = () => {
        reject(
          new HttpPolicyError(
            "transient_network",
            `HTTP request timed out after ${timeoutMs}ms`
          )
        );
      };
      signal.addEventListener("abort", onAbort, { once: true });
    });
    const abPromise = response.arrayBuffer();
    abPromise.catch(() => undefined);
    try {
      const ab = await Promise.race([abPromise, abortPromise]);
      if (ab.byteLength > maxBytes) {
        throw new HttpPolicyError(
          "oversized_response",
          `Response body (${ab.byteLength} bytes) exceeds limit (${maxBytes} bytes)`
        );
      }
      return new Uint8Array(ab);
    } finally {
      if (onAbort) {
        signal.removeEventListener("abort", onAbort);
      }
    }
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  let onAbort: (() => void) | null = null;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      reject(
        new HttpPolicyError(
          "transient_network",
          `HTTP response stream timed out after ${timeoutMs}ms`
        )
      );
      void reader.cancel().catch(() => undefined);
    };
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
  // Prevent unhandled rejection if abort fires right as loop exits
  abortPromise.catch(() => undefined);

  try {
    while (true) {
      if (signal.aborted) {
        throw new HttpPolicyError(
          "transient_network",
          `HTTP response stream timed out after ${timeoutMs}ms`
        );
      }
      const readPromise = reader.read();
      readPromise.catch(() => undefined);
      const { done, value } = await Promise.race([readPromise, abortPromise]);
      if (signal.aborted) {
        throw new HttpPolicyError(
          "transient_network",
          `HTTP response stream timed out after ${timeoutMs}ms`
        );
      }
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
    if (onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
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
    fetchImpl,
    dnsLookup,
  } = options;

  let currentUrl = rawUrl;
  let currentMethod: "GET" | "POST" = method;
  let currentHeaders: Record<string, string> | undefined = headers
    ? { ...headers }
    : undefined;
  let currentBody: string | undefined = body;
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
      if (fetchImpl) {
        if (dnsLookup) {
          await resolveAndValidatePublicIps(new URL(currentUrl).hostname, dnsLookup);
        }
        response = await fetchImpl(currentUrl, {
          method: currentMethod,
          headers: currentHeaders ? { ...currentHeaders } : undefined,
          body: currentBody,
          redirect: "manual",
          signal: controller.signal,
        });
      } else {
        response = await safeNodeFetch(
          currentUrl,
          {
            method: currentMethod,
            headers: currentHeaders ? { ...currentHeaders } : undefined,
            body: currentBody,
            signal: controller.signal,
          },
          dnsLookup ?? defaultDnsLookup
        );
      }
    } catch (err) {
      clearTimeout(timer);
      if (err instanceof HttpPolicyError) {
        throw err;
      }
      const isAbort = isAbortLikeError(err);
      throw new HttpPolicyError(
        "transient_network",
        isAbort
          ? `HTTP request timed out after ${timeoutMs}ms`
          : `HTTP request failed: ${redactSecrets(err instanceof Error ? err.message : String(err))}`
      );
    }

    try {
      // Handle explicit redirects with strict re-validation, cross-origin credential
      // stripping, and HTTP POST->GET downgrade semantics on every hop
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
        let nextUrlObj: URL;
        let prevUrlObj: URL;
        try {
          prevUrlObj = new URL(currentUrl);
          nextUrlObj = new URL(location, prevUrlObj);
        } catch {
          throw new HttpPolicyError(
            "policy_blocked",
            "Malformed redirect Location header",
            response.status
          );
        }

        const isCrossOrigin = nextUrlObj.origin !== prevUrlObj.origin;
        if (isCrossOrigin) {
          currentHeaders = stripHeadersCaseInsensitive(
            currentHeaders,
            CROSS_ORIGIN_SENSITIVE_HEADERS
          );
          if (
            (response.status === 307 || response.status === 308) &&
            currentBody !== undefined
          ) {
            throw new HttpPolicyError(
              "policy_blocked",
              `Cross-origin ${response.status} redirect with request body is not allowed`,
              response.status
            );
          }
        }

        if (
          response.status === 303 ||
          ((response.status === 301 || response.status === 302) &&
            currentMethod === "POST")
        ) {
          currentMethod = "GET";
          currentBody = undefined;
          currentHeaders = stripHeadersCaseInsensitive(currentHeaders, BODY_HEADERS);
        }

        redirectsFollowed++;
        currentUrl = nextUrlObj.toString();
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

      let bytes: Uint8Array;
      try {
        bytes = await readResponseWithCap(
          response,
          maxBytes,
          controller.signal,
          timeoutMs
        );
      } catch (err) {
        if (err instanceof HttpPolicyError) {
          throw err;
        }
        const isAbort = controller.signal.aborted || isAbortLikeError(err);
        throw new HttpPolicyError(
          "transient_network",
          isAbort
            ? `HTTP response stream timed out after ${timeoutMs}ms`
            : `HTTP response read failed: ${redactSecrets(err instanceof Error ? err.message : String(err))}`
        );
      }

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
 * manual redirects (no cross-origin smuggling), and incremental streaming UTF-8 byte caps.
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

        if (
          response.type === "opaqueredirect" ||
          (response.status >= 300 && response.status < 400)
        ) {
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
        if (cl) {
          const declared = Number.parseInt(cl, 10);
          if (Number.isFinite(declared) && declared > req.maxBytes) {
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
        }

        // Incremental streaming byte cap (never buffers unbounded chunked bodies)
        let bytes: Uint8Array;
        if (response.body) {
          const reader = response.body.getReader();
          const chunks: Uint8Array[] = [];
          let totalBytes = 0;

          const onAbort = () => {
            void reader.cancel().catch(() => undefined);
          };
          controller.signal.addEventListener("abort", onAbort, { once: true });

          try {
            while (true) {
              if (controller.signal.aborted) {
                throw new Error(`Request timed out after ${req.timeoutMs}ms`);
              }
              const { done, value } = await reader.read();
              if (controller.signal.aborted) {
                throw new Error(`Request timed out after ${req.timeoutMs}ms`);
              }
              if (done) break;
              if (!value) continue;
              totalBytes += value.byteLength;
              if (totalBytes > req.maxBytes) {
                try {
                  await reader.cancel();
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
              chunks.push(value);
            }
          } finally {
            controller.signal.removeEventListener("abort", onAbort);
            try {
              reader.releaseLock();
            } catch {
              // Ignore
            }
          }

          bytes = new Uint8Array(totalBytes);
          let offset = 0;
          for (const chunk of chunks) {
            bytes.set(chunk, offset);
            offset += chunk.byteLength;
          }
        } else {
          const buf = await response.arrayBuffer();
          if (buf.byteLength > req.maxBytes) {
            return {
              success: false,
              status: response.status,
              oversized: true,
              error: `Response exceeded maximum allowed size (${req.maxBytes} bytes)`,
            };
          }
          bytes = new Uint8Array(buf);
        }

        if (req.responseMode === "base64") {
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

        const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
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
