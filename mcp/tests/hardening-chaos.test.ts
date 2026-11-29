import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { BrowserContext } from "patchright";

// Isolate ALL filesystem paths BEFORE dynamically importing src/*
const TEST_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "notebooklm-mcp-chaos-"));
const DATA_DIR = path.join(TEST_ROOT, "data");
const CONFIG_DIR = path.join(TEST_ROOT, "config");
const CACHE_DIR = path.join(TEST_ROOT, "cache");
const STATE_DIR = path.join(TEST_ROOT, "state");
const EXPORT_DIR = path.join(TEST_ROOT, "exports");

process.env.XDG_DATA_HOME = DATA_DIR;
process.env.XDG_CONFIG_HOME = CONFIG_DIR;
process.env.XDG_CACHE_HOME = CACHE_DIR;
process.env.XDG_STATE_HOME = STATE_DIR;
process.env.NOTEBOOKLM_DATA_DIR = path.join(DATA_DIR, "notebooklm-mcp");
process.env.NOTEBOOKLM_CONFIG_DIR = path.join(CONFIG_DIR, "notebooklm-mcp");
process.env.NOTEBOOKLM_EXPORT_DIR = EXPORT_DIR;
process.env.MAX_SESSIONS = "3";

after(() => {
  fs.rmSync(TEST_ROOT, { recursive: true, force: true });
});

// Deterministic Mulberry32 PRNG (no Math.random flakiness, zero sleep())
function createRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("MCP Chaos & Security Hardening", () => {
  it("enforces SharedContextManager single-flight init and zero-orphan shutdown race", async () => {
    const { AuthManager } = await import("../src/auth/auth-manager.js");
    const { SharedContextManager } = await import("../src/session/shared-context-manager.js");

    const auth = new AuthManager();
    let launchCount = 0;
    let closeCount = 0;
    const launchStarted = createDeferred<void>();
    const launchGate = createDeferred<BrowserContext>();

    const makeMockContext = (): BrowserContext =>
      ({
        pages: () => [],
        close: async () => {
          closeCount++;
        },
        newPage: async () => {
          throw new Error("not used");
        },
      }) as unknown as BrowserContext;

    const mgr = new SharedContextManager(auth, {
      launcher: async () => {
        launchCount++;
        launchStarted.resolve();
        return launchGate.promise;
      },
    });

    // 12 simultaneous callers race into getOrCreateContext()
    const waiters = Array.from({ length: 12 }, () => mgr.getOrCreateContext());
    await launchStarted.promise;
    assert.equal(launchCount, 1, "Single-flight must launch only 1 browser context");
    assert.equal(mgr.getState(), "initializing");

    const ctx1 = makeMockContext();
    launchGate.resolve(ctx1);
    const resolved = await Promise.all(waiters);
    for (const c of resolved) {
      assert.equal(c, ctx1);
    }
    assert.equal(mgr.getState(), "ready");

    // Release and now race a new launch against permanent shutdown!
    await mgr.closeContext({ shutdown: false });
    assert.equal(closeCount, 1);
    assert.equal(mgr.getState(), "idle");

    const launchStarted2 = createDeferred<void>();
    const launchGate2 = createDeferred<BrowserContext>();
    const mgr2 = new SharedContextManager(auth, {
      launcher: async () => {
        launchCount++;
        launchStarted2.resolve();
        return launchGate2.promise;
      },
    });

    const lateCaller = mgr2.getOrCreateContext();
    await launchStarted2.promise;
    const shutdownPromise = mgr2.closeContext({ shutdown: true });

    // Resolve browser launch AFTER shutdown started
    const ctx2 = makeMockContext();
    launchGate2.resolve(ctx2);

    await assert.rejects(lateCaller, /closing|closed/i);
    await shutdownPromise;

    assert.equal(mgr2.getState(), "closed");
    assert.equal(closeCount, 2, "Late-launched browser context must be closed immediately (0 orphans)");
    await assert.rejects(mgr2.getOrCreateContext(), /closing|closed/i);
  });

  it("enforces SessionManager capacity bound & zero orphans under seeded concurrent chaos", async () => {
    const { AuthManager } = await import("../src/auth/auth-manager.js");
    const { SharedContextManager } = await import("../src/session/shared-context-manager.js");
    const { SessionManager } = await import("../src/session/session-manager.js");
    const { CONFIG } = await import("../src/config.js");

    const prevMax = CONFIG.maxSessions;
    CONFIG.maxSessions = 3;

    try {
      const auth = new AuthManager();
      const ctxMgr = new SharedContextManager(auth, {
        launcher: async () =>
          ({
            pages: () => [],
            close: async () => undefined,
          }) as unknown as BrowserContext,
      });

      interface FakeSession {
        sessionId: string;
        notebookUrl: string;
        createdAt: number;
        lastActivity: number;
        messageCount: number;
        closed: boolean;
        initDeferred: Deferred<void>;
        init: () => Promise<void>;
        close: () => Promise<void>;
        updateActivity: () => void;
        isExpired: (t: number) => boolean;
        getInfo: () => {
          id: string;
          created_at: number;
          last_activity: number;
          age_seconds: number;
          inactive_seconds: number;
          message_count: number;
          notebook_url: string;
        };
      }

      const createdSessions: FakeSession[] = [];
      let peakLive = 0;
      let onFactoryCreate: (() => void) | null = null;

      const waitForFactoryCount = (target: number): Promise<void> => {
        if (createdSessions.length >= target) return Promise.resolve();
        const d = createDeferred<void>();
        onFactoryCreate = () => {
          if (createdSessions.length >= target) {
            onFactoryCreate = null;
            d.resolve();
          }
        };
        return d.promise;
      };

      const sm = new SessionManager(auth, {
        sharedContextManager: ctxMgr,
        enableCleanupTimer: false,
        sessionFactory: (sessionId, _scm, _am, notebookUrl) => {
          const initDeferred = createDeferred<void>();
          const now = Date.now();
          const fake: FakeSession = {
            sessionId,
            notebookUrl,
            createdAt: now,
            lastActivity: now,
            messageCount: 0,
            closed: false,
            initDeferred,
            init: async () => {
              await initDeferred.promise;
            },
            close: async () => {
              fake.closed = true;
            },
            updateActivity: () => {
              fake.lastActivity = Date.now();
            },
            isExpired: () => false,
            getInfo: () => ({
              id: sessionId,
              created_at: fake.createdAt,
              last_activity: fake.lastActivity,
              age_seconds: 0,
              inactive_seconds: 0,
              message_count: fake.messageCount,
              notebook_url: fake.notebookUrl,
            }),
          };
          createdSessions.push(fake);
          onFactoryCreate?.();
          return fake as unknown as import("../src/session/browser-session.js").BrowserSession;
        },
      });

      const rng = createRng(0x5eed1234);

      // Wave 1: 8 simultaneous starts racing against maxSessions=3
      const wave1Promises: Array<Promise<unknown>> = [];
      for (let i = 0; i < 8; i++) {
        wave1Promises.push(
          sm
            .getOrCreateSession(`s-${i}`, `https://notebooklm.google.com/notebook/nb${i}`)
            .catch((err: unknown) => err)
        );
      }

      // Synchronous reservation bound holds BEFORE a single microtask yields!
      assert.equal(
        sm.getPendingCount(),
        3,
        `Expected exactly 3 synchronously reserved slots, got ${sm.getPendingCount()}`
      );

      await waitForFactoryCount(3);
      assert.equal(createdSessions.length, 3);

      // Resolve in shuffled deterministic order
      const pendingOrder = [...createdSessions];
      for (let i = pendingOrder.length - 1; i > 0; i--) {
        const j = Math.floor(rng() * (i + 1));
        [pendingOrder[i], pendingOrder[j]] = [pendingOrder[j], pendingOrder[i]];
      }
      for (const s of pendingOrder) {
        s.initDeferred.resolve();
        await Promise.resolve();
        const activeNow = sm.getAllSessionsInfo().length;
        peakLive = Math.max(peakLive, activeNow);
        assert.ok(activeNow <= 3, `Capacity exceeded: ${activeNow} > 3`);
      }

      const wave1Results = await Promise.all(wave1Promises);
      const successes = wave1Results.filter((r) => !(r instanceof Error));
      const failures = wave1Results.filter((r) => r instanceof Error);
      assert.equal(successes.length, 3);
      assert.equal(failures.length, 5);
      assert.ok(peakLive <= 3);

      // Wave 2: Non-shutdown reset (re_auth mode) closes all sessions and allows fresh starts
      await sm.closeAllSessions({ shutdown: false });
      assert.equal(sm.getAllSessionsInfo().length, 0);

      // Wave 3: Race in-flight startup against permanent shutdown
      const raceFactoryWait = waitForFactoryCount(4);
      const racingStart = sm.getOrCreateSession(
        "race-s1",
        "https://notebooklm.google.com/notebook/race1"
      );
      await raceFactoryWait;
      const latestFake = createdSessions[createdSessions.length - 1];
      const shutdownOp = sm.closeAllSessions({ shutdown: true });

      // Complete init AFTER shutdown started
      latestFake.initDeferred.resolve();
      await assert.rejects(racingStart, /closing|closed/i);
      await shutdownOp;

      assert.equal(sm.getAllSessionsInfo().length, 0, "Zero orphan sessions after shutdown");
      assert.equal(latestFake.closed, true, "Racing session must have been closed cleanly");
      await assert.rejects(
        sm.getOrCreateSession("post-shutdown", "https://notebooklm.google.com/notebook/post"),
        /closing|closed/i
      );
    } finally {
      CONFIG.maxSessions = prevMax;
    }
  });

  it("blocks SSRF, private/obfuscated IPs, bad redirects, non-default ports, and cancels oversized streams", async () => {
    const { validateUrlForProfile } = await import("../src/core/security-policy.js");
    const { safeFetchBytes, HttpPolicyError } = await import("../src/primitives/http-safe.js");

    const ssrfBlockedEverywhere = [
      "http://127.0.0.1/",
      "https://127.0.0.1/admin",
      "https://localhost/",
      "https://sub.localhost/",
      "https://[::1]/",
      "https://[fe80::1]/",
      "https://169.254.169.254/latest/meta-data/",
      "https://metadata.google.internal/computeMetadata/v1/",
      "https://10.0.0.1/",
      "https://172.16.0.1/",
      "https://192.168.1.1/",
      "https://100.64.0.1/",
      "https://2130706433/",
      "https://0x7f000001/",
      "https://0177.0.0.1/",
      "https://user:secret@notebooklm.google.com/",
      "https://notebooklm.google.com:8443/notebook/1",
      "javascript:alert(1)",
      "file:///etc/passwd",
      "ftp://notebooklm.google.com/file",
    ];
    const notebooklmSpoofUrls = [
      "https://notebooklm.google.com.evil.com/notebook/1",
      "https://evil-notebooklm.google.com/",
      "http://notebooklm.google.com/notebook/1",
    ];

    let fetchCalls = 0;
    const neverCalledFetch: typeof fetch = async () => {
      fetchCalls++;
      throw new Error("fetch must never be invoked for policy-blocked URLs");
    };

    for (const u of ssrfBlockedEverywhere) {
      assert.equal(validateUrlForProfile(u, "notebooklm").ok, false, `Should reject ${u}`);
      assert.equal(validateUrlForProfile(u, "public_http_or_https").ok, false, `Should reject ${u} even in public profile`);
      await assert.rejects(
        () =>
          safeFetchBytes(u, {
            profile: "public_http_or_https",
            fetchImpl: neverCalledFetch,
          }),
        (err: unknown) => err instanceof HttpPolicyError && err.kind === "policy_blocked"
      );
    }
    for (const u of notebooklmSpoofUrls) {
      assert.equal(validateUrlForProfile(u, "notebooklm").ok, false, `Should reject spoof ${u}`);
      await assert.rejects(
        () =>
          safeFetchBytes(u, {
            profile: "notebooklm",
            fetchImpl: neverCalledFetch,
          }),
        (err: unknown) => err instanceof HttpPolicyError && err.kind === "policy_blocked"
      );
    }
    assert.equal(fetchCalls, 0);

    // Redirect hop from allowlisted YouTube -> localhost SSRF must be blocked before fetching target
    const visited: string[] = [];
    const redirectFetch: typeof fetch = async (input) => {
      const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      visited.push(urlStr);
      return new Response(null, {
        status: 302,
        headers: { location: "http://127.0.0.1/internal" },
      });
    };

    await assert.rejects(
      () =>
        safeFetchBytes("https://www.youtube.com/playlist?list=PL123", {
          profile: "youtube",
          fetchImpl: redirectFetch,
        }),
      (err: unknown) => err instanceof HttpPolicyError && err.kind === "policy_blocked"
    );
    assert.deepEqual(visited, ["https://www.youtube.com/playlist?list=PL123"]);

    // Redirect loop exceeding maxRedirects
    const loopFetch: typeof fetch = async () =>
      new Response(null, {
        status: 302,
        headers: { location: "https://www.youtube.com/playlist?list=PLloop" },
      });
    await assert.rejects(
      () =>
        safeFetchBytes("https://www.youtube.com/playlist?list=PLloop", {
          profile: "youtube",
          maxRedirects: 2,
          fetchImpl: loopFetch,
        }),
      (err: unknown) => err instanceof HttpPolicyError && err.kind === "policy_blocked"
    );

    // Oversized streaming response must cancel the underlying ReadableStream immediately!
    let streamCancelled = false;
    let chunksPulled = 0;
    const hugeStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled++;
        controller.enqueue(new Uint8Array(1024).fill(65));
      },
      cancel() {
        streamCancelled = true;
      },
    });
    const oversizeFetch: typeof fetch = async () =>
      new Response(hugeStream, { status: 200 });

    await assert.rejects(
      () =>
        safeFetchBytes("https://notebooklm.google.com/notebook/nb1", {
          profile: "notebooklm",
          maxBytes: 2048,
          fetchImpl: oversizeFetch,
        }),
      (err: unknown) =>
        err instanceof HttpPolicyError &&
        err.kind === "oversized_response" &&
        err.retryable === false
    );
    assert.equal(streamCancelled, true, "Oversized stream must call response.body.cancel()");
    assert.ok(chunksPulled <= 4, `Expected early stream cancel, got ${chunksPulled} chunks`);

    // Timeout / AbortError handling (instantaneous, zero sleep())
    const abortFetch: typeof fetch = async () => {
      const err = new Error("The operation was aborted");
      err.name = "AbortError";
      throw err;
    };
    await assert.rejects(
      () =>
        safeFetchBytes("https://notebooklm.google.com/notebook/nb1", {
          profile: "notebooklm",
          fetchImpl: abortFetch,
        }),
      (err: unknown) =>
        err instanceof HttpPolicyError &&
        err.kind === "transient_network" &&
        err.retryable === true
    );
  });

  it("enforces filesystem confinement, atomic 0o600 writes, corrupt JSON recovery, and symlink-safe cleanup", async () => {
    const {
      atomicWriteFileSync,
      readJsonSafeSync,
      resolveConfinedExportPathSync,
      safeDirectorySize,
    } = await import("../src/primitives/fs-safe.js");
    const { CleanupManager } = await import("../src/utils/cleanup-manager.js");

    // 1. Atomic 0o600 secret write + symlink target rejection
    const secretDir = path.join(TEST_ROOT, "secrets");
    const secretFile = path.join(secretDir, "state.json");
    atomicWriteFileSync(secretFile, JSON.stringify({ ok: true }), { secret: true });
    const stat = fs.statSync(secretFile);
    assert.equal(stat.mode & 0o777, 0o600, "Secret file must have 0o600 permissions");

    const outsideTarget = path.join(TEST_ROOT, "outside-canary.txt");
    fs.writeFileSync(outsideTarget, "DO NOT OVERWRITE", "utf-8");
    const symlinkTarget = path.join(secretDir, "sneaky-link.json");
    fs.symlinkSync(outsideTarget, symlinkTarget);

    assert.throws(
      () => atomicWriteFileSync(symlinkTarget, "pwned", { secret: true }),
      /symlink/i
    );
    assert.equal(fs.readFileSync(outsideTarget, "utf-8"), "DO NOT OVERWRITE");

    // 2. Corrupt JSON quarantine recovery
    const corruptFile = path.join(secretDir, "corrupt.json");
    fs.writeFileSync(corruptFile, "{broken json!!!", "utf-8");
    const recovered = readJsonSafeSync(
      corruptFile,
      (raw): { fallback: number } | null =>
        raw && typeof raw === "object" && typeof (raw as Record<string, unknown>).fallback === "number"
          ? { fallback: (raw as Record<string, unknown>).fallback as number }
          : null,
      () => ({ fallback: 42 })
    );
    assert.equal(recovered.recovered, true);
    assert.deepEqual(recovered.value, { fallback: 42 });
    assert.ok(recovered.quarantinedPath && fs.existsSync(recovered.quarantinedPath));

    // 3. Export path confinement against traversal & symlink escape
    const exportJail = path.join(TEST_ROOT, "export-jail");
    fs.mkdirSync(exportJail, { recursive: true });
    const escapeLink = path.join(exportJail, "escape-link");
    fs.symlinkSync(TEST_ROOT, escapeLink);

    for (const badPath of [
      "../escape.mp3",
      "../../etc/passwd",
      "/etc/passwd",
      "sub/../../../outside.md",
      "escape-link/pwned.md",
      "bad\0name.md",
    ]) {
      assert.throws(
        () => resolveConfinedExportPathSync(badPath, "default.md", exportJail),
        Error,
        `Should reject export traversal: ${badPath}`
      );
    }
    const safeOut = resolveConfinedExportPathSync("notes/chat.md", "default.md", exportJail);
    assert.ok(safeOut.startsWith(fs.realpathSync(exportJail) + path.sep));

    // 4. CleanupManager: symlink escape protection, symlink-cycle protection, preserveLibrary
    const cleanRoot = path.join(TEST_ROOT, "clean-sim");
    const currentData = path.join(cleanRoot, "current-data");
    const legacyDir = path.join(cleanRoot, "legacy-data");
    const canaryOutside = path.join(TEST_ROOT, "external-precious.txt");
    fs.mkdirSync(path.join(currentData, "browser_state"), { recursive: true });
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(canaryOutside, "PRECIOUS", "utf-8");
    fs.writeFileSync(path.join(currentData, "library.json"), '{"notebooks":{}}', "utf-8");
    fs.writeFileSync(path.join(currentData, "browser_state", "state.json"), "{}", "utf-8");
    fs.writeFileSync(path.join(legacyDir, "old.dat"), "old", "utf-8");

    // Plant escaping symlink + circular symlinks + dangling symlink inside legacyDir
    fs.symlinkSync(canaryOutside, path.join(legacyDir, "link-to-canary"));
    fs.symlinkSync(path.join(legacyDir, "missing-target"), path.join(legacyDir, "dangling"));
    fs.symlinkSync(path.join(legacyDir, "loop-b"), path.join(legacyDir, "loop-a"));
    fs.symlinkSync(path.join(legacyDir, "loop-a"), path.join(legacyDir, "loop-b"));

    // safeDirectorySize must not infinite-loop on symlink cycles
    const size = await safeDirectorySize(legacyDir);
    assert.ok(size >= 3 && Number.isFinite(size));

    const cleanup = new CleanupManager({
      platform: "linux",
      homeDir: cleanRoot,
      env: {},
      currentPaths: {
        data: currentData,
        config: path.join(cleanRoot, "current-config"),
        cache: path.join(cleanRoot, "current-cache"),
        log: path.join(cleanRoot, "current-log"),
        temp: path.join(cleanRoot, "current-temp"),
      },
      manualLegacyPaths: [legacyDir],
    });

    // Legacy mode must NEVER touch current_installation or library.json
    const legacyScan = await cleanup.getCleanupPaths("legacy", true);
    assert.ok(
      legacyScan.categories.every((c) => c.id === "legacy_installation"),
      "Legacy mode must only include legacy_installation"
    );
    assert.ok(!legacyScan.categories.some((c) => c.paths.includes(currentData)));

    // Execute cleanup with preserveLibrary=true
    const res = await cleanup.performCleanup("all", true);
    assert.equal(res.success, true);
    assert.equal(
      fs.existsSync(path.join(currentData, "library.json")),
      true,
      "library.json MUST be preserved"
    );
    assert.equal(
      fs.existsSync(canaryOutside),
      true,
      "External symlink target MUST NEVER be deleted"
    );
    assert.equal(fs.readFileSync(canaryOutside, "utf-8"), "PRECIOUS");
  });

  it("prevents stale AuthManager epoch overwrite, redacts secrets, enforces Zod schemas, and blocks prototype keys", async () => {
    const { AuthManager } = await import("../src/auth/auth-manager.js");
    const { redactSecrets, sanitizeErrorMessage } = await import("../src/primitives/redact.js");
    const { parseToolArgs } = await import("../src/tools/schemas.js");
    const { SettingsManager } = await import("../src/utils/settings-manager.js");
    const { NotebookLibrary } = await import("../src/library/notebook-library.js");
    const { extractVideoId } = await import("../src/utils/youtube-parser.js");

    // 1. AuthManager stale epoch anti-overwrite race
    const auth = new AuthManager();
    await auth.clearAllAuthData();
    const stateGate = createDeferred<void>();

    const mockContext = {
      storageState: async (opts?: { path?: string }) => {
        await stateGate.promise;
        if (opts?.path) {
          fs.writeFileSync(opts.path, JSON.stringify({ cookies: [], origins: [] }), "utf-8");
        }
        return { cookies: [], origins: [] };
      },
      pages: () => [],
    } as unknown as BrowserContext;

    const savePromise = auth.saveBrowserState(mockContext);
    // Mid-flight logout bumps authEpoch!
    await auth.clearAllAuthData();
    stateGate.resolve();

    const committed = await savePromise;
    assert.equal(committed, false, "Stale auth save must abort after epoch bump");
    assert.equal(await auth.hasSavedState(), false, "Stale state.json must not exist on disk");

    // 2. Secret & token redaction
    const leaky =
      'Cookie: SID=abc123SECRET; SAPISID=xyz987SECRET; __Secure-3PSID=topsecret; ' +
      'Authorization: Bearer sk_live_secret_token_999999 ' +
      '"SNlM0e":"AJv_super_secret_csrf_token" at=AJv_form_token_12345';
    const clean = redactSecrets(leaky);
    assert.ok(!clean.includes("abc123SECRET"));
    assert.ok(!clean.includes("xyz987SECRET"));
    assert.ok(!clean.includes("topsecret"));
    assert.ok(!clean.includes("sk_live_secret_token_999999"));
    assert.ok(!clean.includes("AJv_super_secret_csrf_token"));
    assert.ok(!clean.includes("AJv_form_token_12345"));
    assert.ok(!sanitizeErrorMessage(new Error(leaky)).includes("abc123SECRET"));

    // 3. Zod tool input validation
    assert.throws(
      () => parseToolArgs("select_notebook", { id: "../etc/passwd" }),
      /Invalid/i
    );
    assert.throws(
      () => parseToolArgs("ask_question", { question: "" }),
      /Invalid/i
    );
    assert.throws(
      () => parseToolArgs("add_notebook", { url: "javascript:alert(1)", name: "x", description: "y", topics: ["a"] }),
      /Invalid/i
    );
    assert.throws(
      () => parseToolArgs("nonexistent_tool" as unknown as "list_notebooks", {}),
      /Unknown tool/i
    );
    assert.throws(
      () => parseToolArgs("constructor" as unknown as "list_notebooks", {}),
      /Unknown tool/i
    );

    // 4. YouTube URL parser spoofing rejection
    for (const badYt of [
      "https://evil-youtube.com/watch?v=dQw4w9WgXcQ",
      "https://youtube.com.attacker.com/watch?v=dQw4w9WgXcQ",
      "javascript://youtube.com/watch?v=dQw4w9WgXcQ",
      "http://youtube.com/watch?v=dQw4w9WgXcQ",
    ]) {
      assert.equal(extractVideoId(badYt), null, `Should reject spoofed YouTube URL: ${badYt}`);
    }

    // 5. Prototype pollution / Object.prototype keys safety
    const protoSettingsPath = path.join(TEST_ROOT, "proto-settings.json");
    fs.writeFileSync(
      protoSettingsPath,
      '{"profile":"constructor","disabledTools":[],"__proto__":{"polluted":true}}',
      "utf-8"
    );
    const settings = new SettingsManager(protoSettingsPath);
    assert.equal(settings.getEffectiveSettings().profile, "full");
    for (const protoKey of ["__proto__", "constructor", "toString", "valueOf"]) {
      await settings.saveSettings({ profile: protoKey as unknown as "full" });
      assert.equal(settings.getEffectiveSettings().profile, "full");
    }

    const lib = new NotebookLibrary();
    assert.equal(lib.getNotebook("constructor"), null);
    assert.equal(lib.getNotebook("toString"), null);
    assert.equal(lib.getNotebook("__proto__"), null);
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
  });

  it("Finding #2: serializes same-ID URL-replacement races without breaching maxSessions, leaking orphans, or escaping closeAllSessions", async () => {
    const { AuthManager } = await import("../src/auth/auth-manager.js");
    const { SharedContextManager } = await import("../src/session/shared-context-manager.js");
    const { SessionManager } = await import("../src/session/session-manager.js");

    const auth = new AuthManager();
    const ctxMgr = new SharedContextManager(auth, {
      launcher: async () =>
        ({
          pages: () => [],
          cookies: async () => [],
          close: async () => undefined,
        }) as unknown as BrowserContext,
    });

    interface TrackedFake {
      num: number;
      sessionId: string;
      notebookUrl: string;
      createdAt: number;
      lastActivity: number;
      messageCount: number;
      closed: boolean;
      closeGate?: Deferred<void>;
      initGate?: Deferred<void>;
      getState: () => string;
      init: () => Promise<void>;
      close: () => Promise<void>;
      updateActivity: () => void;
      isExpired: () => boolean;
      getInfo: () => {
        id: string;
        created_at: number;
        last_activity: number;
        age_seconds: number;
        inactive_seconds: number;
        message_count: number;
        notebook_url: string;
      };
    }

    const created: TrackedFake[] = [];
    let counter = 0;
    const firstCloseStarted = createDeferred<void>();
    const firstCloseGate = createDeferred<void>();

    const sm = new SessionManager(auth, {
      sharedContextManager: ctxMgr,
      maxSessions: 2,
      enableCleanupTimer: false,
      sessionFactory: (sessionId, _scm, _am, notebookUrl) => {
        counter++;
        const num = counter;
        const now = Date.now();
        const fake: TrackedFake = {
          num,
          sessionId,
          notebookUrl,
          createdAt: now,
          lastActivity: now,
          messageCount: 0,
          closed: false,
          closeGate: num === 1 ? firstCloseGate : undefined,
          getState: () => (fake.closed ? "closed" : "ready"),
          init: async () => {
            if (fake.initGate) await fake.initGate.promise;
          },
          close: async () => {
            if (num === 1) {
              firstCloseStarted.resolve();
              await firstCloseGate.promise;
            }
            fake.closed = true;
          },
          updateActivity: () => {
            fake.lastActivity = Date.now();
          },
          isExpired: () => false,
          getInfo: () => ({
            id: sessionId,
            created_at: fake.createdAt,
            last_activity: fake.lastActivity,
            age_seconds: 0,
            inactive_seconds: 0,
            message_count: fake.messageCount,
            notebook_url: fake.notebookUrl,
          }),
        };
        created.push(fake);
        return fake as unknown as import("../src/session/browser-session.js").BrowserSession;
      },
    });

    // Step 1: Create active s1 with urlA
    const s1Old = await sm.getOrCreateSession("s1", "https://notebooklm.google.com/notebook/aaa");
    assert.equal(s1Old.notebookUrl, "https://notebooklm.google.com/notebook/aaa");

    // Step 2: Concurrently replace s1 (aaa -> bbb), fire second s1 (bbb), fire s2 (ccc), AND fire s3 (ddd)
    const callA = sm.getOrCreateSession("s1", "https://notebooklm.google.com/notebook/bbb");
    await firstCloseStarted.promise;
    const callB = sm.getOrCreateSession("s1", "https://notebooklm.google.com/notebook/bbb");
    const callC = sm.getOrCreateSession("s2", "https://notebooklm.google.com/notebook/ccc");
    const callD = sm
      .getOrCreateSession("s3", "https://notebooklm.google.com/notebook/ddd")
      .catch((e: unknown) => e);

    // s3 MUST be rejected because maxSessions=2 is occupied by reserved s1 + reserved s2!
    const resD = await callD;
    assert.ok(resD instanceof Error, "s3 must be rejected under maxSessions=2");

    // Release s1Old.close()
    firstCloseGate.resolve();
    const [resA, resB, resC] = await Promise.all([callA, callB, callC]);

    assert.equal(resA, resB, "Concurrent same-ID callers must resolve to the same healthy session");
    assert.equal(resA.notebookUrl, "https://notebooklm.google.com/notebook/bbb");
    assert.equal(resC.notebookUrl, "https://notebooklm.google.com/notebook/ccc");
    assert.equal(sm.getAllSessionsInfo().length, 2);
    const liveUnclosed = created.filter((c) => !c.closed);
    assert.equal(liveUnclosed.length, 2, "ZERO orphan sessions allowed (must equal maxSessions=2)");

    // Step 3: Shutdown must close all remaining sessions with zero orphans
    await sm.closeAllSessions({ shutdown: true });
    assert.equal(created.filter((c) => !c.closed).length, 0);
    assert.equal(sm.getAllSessionsInfo().length, 0);
  });

  it("Finding #3: serializes saveBrowserState and clearAllAuthData across atomicWriteFile so cleared credentials never resurrect", async () => {
    const fsp = (await import("node:fs/promises")).default;
    const { AuthManager } = await import("../src/auth/auth-manager.js");

    const stateDir = path.join(TEST_ROOT, "auth-mutex-race");
    const auth = new AuthManager({
      browserStateDir: stateDir,
      chromeProfileDir: path.join(TEST_ROOT, "auth-mutex-profile"),
      dataDir: TEST_ROOT,
    });

    const openEntered = createDeferred<void>();
    const openGate = createDeferred<void>();
    const origOpen = fsp.open.bind(fsp);
    let intercepted = false;

    const patchedOpen: typeof fsp.open = async (p, ...rest) => {
      if (!intercepted && String(p).includes("state.json") && String(p).endsWith(".tmp")) {
        intercepted = true;
        openEntered.resolve();
        await openGate.promise;
      }
      return origOpen(p, ...rest);
    };

    const mockContext = {
      storageState: async () => ({ cookies: [{ name: "SID", value: "stale-secret" }], origins: [] }),
    } as unknown as BrowserContext;

    (fsp as unknown as { open: typeof fsp.open }).open = patchedOpen;
    try {
      const savePromise = auth.saveBrowserState(mockContext);
      await openEntered.promise;

      // Logout fires while saveBrowserState is paused mid-atomicWriteFile!
      let clearFinishedEarly = false;
      const clearPromise = auth.clearAllAuthData().then(() => {
        clearFinishedEarly = true;
      });
      await Promise.resolve();
      await Promise.resolve();
      assert.equal(
        clearFinishedEarly,
        false,
        "clearAllAuthData must serialize behind in-flight persistence lock"
      );

      openGate.resolve();
      const [saveOk] = await Promise.all([savePromise, clearPromise]);

      assert.equal(saveOk, false, "Superseded saveBrowserState must report false");
      assert.equal(auth.getAuthEpoch(), 1);
      assert.equal(
        await auth.hasSavedState(),
        false,
        "Stale state.json MUST NOT resurrect on disk after clearAllAuthData()"
      );
    } finally {
      (fsp as unknown as { open: typeof fsp.open }).open = origOpen;
    }
  });

  it("Finding #5 & #15: strips cross-origin redirect auth/cookies, downgrades 302 POST->GET, aborts stalled streams, caps safePageFetch streams, rejects trailing dots, and blocks DNS rebinding", async () => {
    const { validateUrlForProfile, isPrivateOrLoopbackIp } = await import(
      "../src/core/security-policy.js"
    );
    const { safeFetchBytes, safePageFetch, HttpPolicyError } = await import(
      "../src/primitives/http-safe.js"
    );

    // 1. Cross-origin 302 POST redirect must strip Authorization/Cookie/Proxy-Authorization and downgrade POST -> GET without body
    const seenRequests: Array<{
      url: string;
      method: string | undefined;
      headers: Record<string, string>;
      body: unknown;
    }> = [];
    const crossOriginFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const hdrs: Record<string, string> = {};
      if (init?.headers && typeof init.headers === "object" && !Array.isArray(init.headers)) {
        for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
          hdrs[k.toLowerCase()] = v;
        }
      }
      seenRequests.push({ url, method: init?.method, headers: hdrs, body: init?.body });
      if (seenRequests.length === 1) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://other.example/dest" },
        });
      }
      return new Response("ok", { status: 200 });
    };

    const res = await safeFetchBytes("https://trusted.example/start", {
      profile: "public_https",
      method: "POST",
      headers: {
        Authorization: "Bearer super-secret",
        Cookie: "SID=secret123",
        "Proxy-Authorization": "Basic proxysecret",
        "Content-Type": "application/x-www-form-urlencoded",
        "X-Custom": "keep-me",
      },
      body: "secret=payload",
      fetchImpl: crossOriginFetch,
    });
    assert.equal(res.status, 200);
    assert.equal(seenRequests.length, 2);
    assert.equal(seenRequests[1].method, "GET");
    assert.equal(seenRequests[1].body, undefined);
    assert.equal(seenRequests[1].headers["authorization"], undefined);
    assert.equal(seenRequests[1].headers["cookie"], undefined);
    assert.equal(seenRequests[1].headers["proxy-authorization"], undefined);
    assert.equal(seenRequests[1].headers["content-type"], undefined);
    assert.equal(seenRequests[1].headers["x-custom"], "keep-me");

    // Cross-origin 307 with request body must be refused
    const redirect307Fetch: typeof fetch = async () =>
      new Response(null, {
        status: 307,
        headers: { location: "https://other.example/steal" },
      });
    await assert.rejects(
      () =>
        safeFetchBytes("https://trusted.example/start", {
          profile: "public_https",
          method: "POST",
          body: "secret=body",
          fetchImpl: redirect307Fetch,
        }),
      (err: unknown) =>
        err instanceof HttpPolicyError &&
        err.kind === "policy_blocked" &&
        err.terminalForRequest === true
    );

    // 2. Stalled ReadableStream must abort promptly and classify as HttpPolicyError("transient_network")
    let stalledCancelled = false;
    const stalledStream = new ReadableStream<Uint8Array>({
      pull() {
        return new Promise<void>(() => {
          // Never resolves — simulates hung upstream TCP stream mid-body
        });
      },
      cancel() {
        stalledCancelled = true;
      },
    });
    const stalledFetch: typeof fetch = async () => new Response(stalledStream, { status: 200 });

    const t0 = Date.now();
    await assert.rejects(
      () =>
        safeFetchBytes("https://trusted.example/stall", {
          profile: "public_https",
          timeoutMs: 60,
          fetchImpl: stalledFetch,
        }),
      (err: unknown) =>
        err instanceof HttpPolicyError &&
        err.kind === "transient_network" &&
        err.retryable === true &&
        err.terminalForRequest === false
    );
    assert.ok(Date.now() - t0 < 1000, "Stalled stream must abort promptly on timeoutMs");
    assert.equal(stalledCancelled, true, "Stalled stream reader must be cancelled on abort");

    // 3. safePageFetch enforces incremental streaming UTF-8 byte cap without buffering unbounded chunks
    let pageChunksPulled = 0;
    let pageStreamCancelled = false;
    const prevGlobalFetch = globalThis.fetch;
    (globalThis as unknown as { fetch: typeof fetch }).fetch = (async () => {
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          pageChunksPulled++;
          controller.enqueue(new Uint8Array(60).fill(0x61));
        },
        cancel() {
          pageStreamCancelled = true;
        },
      });
      return new Response(stream, { status: 200 });
    }) as typeof fetch;

    try {
      const fakePage = {
        evaluate: async <A, R>(fn: (arg: A) => Promise<R>, arg: A): Promise<R> => fn(arg),
      } as unknown as import("patchright").Page;

      const pageRes = await safePageFetch(fakePage, "https://notebooklm.google.com/api", {
        profile: "notebooklm",
        maxBytes: 100,
      });
      assert.equal(pageRes.success, false);
      assert.equal(pageRes.errorKind, "oversized_response");
      assert.equal(pageStreamCancelled, true);
      assert.ok(pageChunksPulled <= 3);
    } finally {
      (globalThis as unknown as { fetch: typeof fetch }).fetch = prevGlobalFetch;
    }

    // 4. Trailing-dot and multi-dot hostnames rejected across profiles
    for (const badHostUrl of [
      "https://notebooklm.google.com./notebook/abc",
      "https://www.youtube.com./watch?v=dQw4w9WgXcQ",
      "http://localhost../",
      "http://127.0.0.1../",
      "https://example.com./feed.xml",
    ]) {
      assert.equal(
        validateUrlForProfile(badHostUrl, "public_http_or_https").ok,
        false,
        `Should reject trailing/multi-dot host: ${badHostUrl}`
      );
      assert.equal(
        validateUrlForProfile(badHostUrl, "notebooklm").ok,
        false,
        `Should reject trailing/multi-dot host for notebooklm: ${badHostUrl}`
      );
    }

    // 5. DNS rebinding check blocks private/loopback/IPv4-mapped resolved IPs before fetch executes
    assert.equal(isPrivateOrLoopbackIp("127.0.0.1"), true);
    assert.equal(isPrivateOrLoopbackIp("169.254.169.254"), true);
    assert.equal(isPrivateOrLoopbackIp("::1"), true);
    assert.equal(isPrivateOrLoopbackIp("::ffff:127.0.0.1"), true);
    assert.equal(isPrivateOrLoopbackIp("fe80::1"), true);
    assert.equal(isPrivateOrLoopbackIp("fc00::1"), true);
    assert.equal(isPrivateOrLoopbackIp("93.184.216.34"), false);
    assert.equal(isPrivateOrLoopbackIp("2606:2800:220:1:248:1893:25c8:1946"), false);

    let rebindFetchCalls = 0;
    const neverFetch: typeof fetch = async () => {
      rebindFetchCalls++;
      return new Response("pwned", { status: 200 });
    };
    await assert.rejects(
      () =>
        safeFetchBytes("https://rebind.example/rss", {
          profile: "public_https",
          fetchImpl: neverFetch,
          dnsLookup: async () => [
            { address: "93.184.216.34", family: 4 },
            { address: "169.254.169.254", family: 4 },
          ],
        }),
      (err: unknown) => err instanceof HttpPolicyError && err.kind === "policy_blocked"
    );
    assert.equal(rebindFetchCalls, 0);
  });

  it("Finding #6 & #11: preserves show_browser=true & browser_options on init and serializes concurrent BrowserSession.ask()/reset() without crashing busy sessions", async () => {
    const { AuthManager } = await import("../src/auth/auth-manager.js");
    const { SharedContextManager } = await import("../src/session/shared-context-manager.js");
    const { SessionManager } = await import("../src/session/session-manager.js");
    const { CONFIG } = await import("../src/config.js");

    const prevHeadless = CONFIG.headless;
    CONFIG.headless = true;

    const launchModes: Array<boolean | undefined> = [];
    let newPageCount = 0;
    let firstAnswerGate = createDeferred<string>();
    let askTurn = 0;

    const makeMockPage = () => {
      newPageCount++;
      let closed = false;
      let currentTexts = ["initial"];
      return {
        isClosed: () => closed,
        url: () => "https://notebooklm.google.com/notebook/nb-vis",
        setViewportSize: async () => undefined,
        goto: async () => undefined,
        waitForLoadState: async () => undefined,
        waitForSelector: async () => ({ isVisible: async () => true }),
        reload: async () => undefined,
        $: async () => ({
          isVisible: async () => true,
          evaluate: async () => false,
        }),
        $$: async () => [],
        fill: async () => undefined,
        keyboard: {
          press: async () => {
            askTurn++;
            if (askTurn === 1) {
              const ans = await firstAnswerGate.promise;
              currentTexts = ["initial", ans];
            } else {
              currentTexts = ["initial", "answer-1", "answer-2"];
            }
          },
        },
        evaluate: async (fn: unknown) => {
          const src = String(fn);
          if (src.includes("querySelectorAll")) {
            return currentTexts;
          }
          return currentTexts[currentTexts.length - 1];
        },
        on: () => undefined,
        off: () => undefined,
        close: async () => {
          closed = true;
        },
      };
    };

    try {
      const auth = new AuthManager();
      const futureEpoch = Math.floor(Date.now() / 1000) + 3600;
      const ctxMgr = new SharedContextManager(auth, {
        launcher: async (_dir, opts) => {
          launchModes.push(opts?.headless);
          return {
            pages: () => [],
            cookies: async () => [
              { name: "SID", value: "v", domain: ".google.com", expires: futureEpoch },
            ],
            newPage: async () => makeMockPage(),
            on: () => undefined,
            close: async () => undefined,
          } as unknown as BrowserContext;
        },
      });

      const sm = new SessionManager(auth, {
        sharedContextManager: ctxMgr,
        enableCleanupTimer: false,
      });

      // Finding #6: show_browser=true MUST launch ONCE with headless=false (not [false, true])
      const session = await sm.getOrCreateSession(
        "vis1",
        "https://notebooklm.google.com/",
        true,
        {
          timeout_ms: 45000,
          viewport: { width: 1280, height: 800 },
          stealth: { enabled: false, human_typing: false, random_delays: false },
        }
      );

      assert.deepEqual(launchModes, [false], "show_browser=true must launch visibly ONCE without relaunching headless");
      assert.equal(ctxMgr.getCurrentHeadlessMode(), false);
      assert.equal(session.getRuntimeConfig().browserTimeout, 45000);
      assert.deepEqual(session.getRuntimeConfig().viewport, { width: 1280, height: 800 });
      assert.equal(newPageCount, 1);

      // Finding #11: Concurrent ask() + reset() while session is busy must serialize cleanly without crashing or leaking a 2nd page
      const ask1 = session.ask("q1");
      // Yield a couple microtasks so ask1 enters "busy" and reaches keyboard.press
      for (let i = 0; i < 8; i++) await Promise.resolve();
      assert.equal(session.getState(), "busy");

      const ask2 = session.ask("q2");
      const resetOp = session.reset();
      await Promise.resolve();
      await Promise.resolve();

      // Still healthy "busy" with ZERO extra pages spawned!
      assert.equal(session.getState(), "busy");
      assert.equal(newPageCount, 1, "Concurrent ask/reset must NOT crash busy session or leak a second page");

      firstAnswerGate.resolve("answer-1");
      // Note: waitForLatestAnswer polls every 1000ms; close session cleanly to avoid multi-second polling wait
      await session.close();
      await Promise.allSettled([ask1, ask2, resetOp]);
      assert.equal(newPageCount, 1);
      await sm.closeAllSessions({ shutdown: true });
    } finally {
      CONFIG.headless = prevHeadless;
    }
  });

  it("Finding #7, #12, #16, #19: redacts SAPISIDHASH/Basic/multi-word passwords across handlers, blocks note_id CSS injection, chunks >50 bulk imports, enforces profile gating, and honors CONFIG dirs in cleanup", async () => {
    const { redactSecrets } = await import("../src/primitives/redact.js");
    const { parseToolArgs } = await import("../src/tools/schemas.js");
    const { ToolHandlers } = await import("../src/tools/handlers.js");
    const { AuthManager } = await import("../src/auth/auth-manager.js");
    const { SessionManager } = await import("../src/session/session-manager.js");
    const { NotebookLibrary } = await import("../src/library/notebook-library.js");
    const { NotebookLMMCPServer, sanitizeToolResultPayload } = await import("../src/index.js");

    // Finding #7: Expanded redactSecrets coverage
    const r1 = redactSecrets("Authorization: SAPISIDHASH 1700000000_deadbeef1234567890");
    assert.ok(!r1.includes("1700000000_deadbeef1234567890"), `SAPISIDHASH leaked: ${r1}`);

    const r2 = redactSecrets("Authorization: Basic dXNlcjpzdXBlcnNlY3JldA==");
    assert.ok(!r2.includes("dXNlcjpzdXBlcnNlY3JldA=="), `Basic token leaked: ${r2}`);

    const r3 = redactSecrets('{"password": "my secret pass"}');
    assert.equal(r3, '{"password": "[REDACTED]"}');

    const r4 = redactSecrets('{"name":"SID","domain":".google.com","value":"super_cookie_val"}');
    assert.ok(!r4.includes("super_cookie_val"), `JSON cookie value leaked: ${r4}`);

    // Handler error redaction on previously unredacted handler (handleDownloadAudioOverview)
    const auth = new AuthManager();
    const leakySessionMgr = {
      getOrCreateSession: async () => {
        throw new Error(
          `Failed reading ${os.homedir()}/secret.txt with SID=supersecret123 and Authorization: SAPISIDHASH 123_abc`
        );
      },
      closeAllSessions: async () => undefined,
    } as unknown as InstanceType<typeof SessionManager>;
    const handlers = new ToolHandlers(leakySessionMgr, auth, new NotebookLibrary());

    const dlRes = await handlers.handleDownloadAudioOverview({ notebook_id: "nb-1" });
    assert.equal(dlRes.success, false);
    assert.ok(!dlRes.error?.includes("supersecret123"), `SID leaked in handler error: ${dlRes.error}`);
    assert.ok(!dlRes.error?.includes("123_abc"), `SAPISIDHASH leaked in handler error: ${dlRes.error}`);
    assert.ok(!dlRes.error?.includes(os.homedir()), `Home dir leaked in handler error: ${dlRes.error}`);

    // Defensive index.ts fallback redaction
    const sanitized = sanitizeToolResultPayload({
      success: false,
      error: `Failed at ${os.homedir()}/x with Authorization: Basic c2VjcmV0`,
    }) as { success: boolean; error: string };
    assert.ok(!sanitized.error.includes("c2VjcmV0"));
    assert.ok(!sanitized.error.includes(os.homedir()));

    // Finding #12: note_id & source_id CSS selector injection blocked at both Zod schema & handler level
    const cssPayload = '"], button[aria-label*="Delete"], [data-id="';
    assert.throws(
      () => parseToolArgs("delete_note", { notebook_id: "nb-1", note_id: cssPayload }),
      /Invalid/i
    );
    assert.throws(
      () => parseToolArgs("delete_source", { notebook_id: "nb-1", source_id: cssPayload }),
      /Invalid/i
    );
    const delNoteRes = await handlers.handleDeleteNote({
      notebook_id: "nb-1",
      note_id: cssPayload,
    });
    assert.equal(delNoteRes.success, false);
    assert.match(delNoteRes.error ?? "", /Invalid note_id/i);

    // Finding #16: verify bulk chunking (>50 items) in import_rss_feed and error propagation on failed batch
    const rssXml = `<?xml version="1.0"?><rss><channel>${Array.from(
      { length: 65 },
      (_, i) => `<item><title>Item ${i}</title><link>https://example.com/p/${i}</link></item>`
    ).join("")}</channel></rss>`;

    const rpcBatchSizes: number[] = [];
    let rpcCallCount = 0;
    const mockPageForRss = {
      evaluate: async (_fn: unknown, arg?: unknown) => {
        if (arg === undefined) {
          return {
            at: "tok",
            sid: "sid",
            bl: "bl",
            hasWizData: true,
            url: "https://notebooklm.google.com/notebook/nb-bulk",
          };
        }
        const req = arg as { url?: string; body?: string };
        if (req.url?.includes("example.com/feed.xml")) {
          return { success: true, status: 200, text: rssXml };
        }
        if (req.url?.includes("rpcids=izAoDd") && req.body) {
          rpcCallCount++;
          const params = new URLSearchParams(req.body);
          const fReq = JSON.parse(params.get("f.req") ?? "[]") as unknown[][][];
          const innerArgs = JSON.parse(String(fReq[0][0][1])) as [unknown[]];
          rpcBatchSizes.push(innerArgs[0].length);
          const innerResp = JSON.stringify([["ok"]]);
          return {
            success: true,
            status: 200,
            text: `)]}'\n10\n${JSON.stringify([["wrb.fr", "izAoDd", innerResp]])}`,
          };
        }
        return { success: false, status: 400, error: "unexpected" };
      },
    };
    const bulkSessionMgr = {
      getOrCreateSession: async () => ({
        getPage: () => mockPageForRss,
      }),
      closeAllSessions: async () => undefined,
    } as unknown as InstanceType<typeof SessionManager>;
    const mockFeedFetch: typeof fetch = async () =>
      new Response(rssXml, { status: 200, headers: { "content-type": "application/xml" } });
    const bulkHandlers = new ToolHandlers(bulkSessionMgr, auth, new NotebookLibrary(), {
      fetchImpl: mockFeedFetch,
    });

    const rssRes = await bulkHandlers.handleImportRSSFeed({
      notebook_id: "nb-bulk",
      feed_url: "https://example.com/feed.xml",
      max_items: 65,
    });
    assert.equal(rssRes.success, true, `Expected chunked RSS import to succeed: ${rssRes.error}`);
    assert.equal(rssRes.data?.items_imported, 65);
    assert.deepEqual(rpcBatchSizes, [50, 15], "Must chunk >50 items into batches <= maxBulkSources");
    assert.equal(rpcCallCount, 2);

    // Also verify batch failure surfaces success: false instead of silently succeeding
    let failCallIdx = 0;
    const failingBulkPage = {
      evaluate: async (_fn: unknown, arg?: unknown) => {
        if (arg === undefined) {
          return {
            at: "tok",
            sid: "sid",
            bl: "bl",
            hasWizData: true,
            url: "https://notebooklm.google.com/notebook/nb-bulk",
          };
        }
        failCallIdx++;
        if (failCallIdx === 1) {
          const innerResp = JSON.stringify([["ok"]]);
          return {
            success: true,
            status: 200,
            text: `)]}'\n10\n${JSON.stringify([["wrb.fr", "izAoDd", innerResp]])}`,
          };
        }
        return { success: false, status: 400, error: "Batch 2 rejected" };
      },
    };
    const failingBulkHandlers = new ToolHandlers(
      {
        getOrCreateSession: async () => ({ getPage: () => failingBulkPage }),
        closeAllSessions: async () => undefined,
      } as unknown as InstanceType<typeof SessionManager>,
      auth,
      new NotebookLibrary(),
      { fetchImpl: mockFeedFetch }
    );
    const failedRssRes = await failingBulkHandlers.handleImportRSSFeed({
      notebook_id: "nb-bulk",
      feed_url: "https://example.com/feed.xml",
      max_items: 65,
    });
    assert.equal(failedRssRes.success, false, "Failed second batch MUST surface success: false");
    assert.match(failedRssRes.error ?? "", /50\/65/);

    // Finding #19: CallToolRequestSchema / dispatchToolCall enforces SettingsManager profile gating
    process.env.NOTEBOOKLM_PROFILE = "minimal";
    const minimalServer = new NotebookLMMCPServer({ registerProcessHandlers: false });
    try {
      assert.equal(minimalServer.isToolEnabled("ask_question"), true);
      assert.equal(minimalServer.isToolEnabled("cleanup_data"), false);
      assert.equal(minimalServer.isToolEnabled("delete_notebook_permanently"), false);

      const blockedCleanup = (await minimalServer.dispatchToolCall("cleanup_data", {
        confirm: false,
      })) as { success: boolean; error?: string };
      assert.equal(blockedCleanup.success, false);
      assert.match(blockedCleanup.error ?? "", /disabled/i);

      const blockedDelete = (await minimalServer.dispatchToolCall(
        "delete_notebook_permanently",
        { notebook_id: "nb-1" }
      )) as { success: boolean; error?: string };
      assert.equal(blockedDelete.success, false);
      assert.match(blockedDelete.error ?? "", /disabled/i);
    } finally {
      delete process.env.NOTEBOOKLM_PROFILE;
      await minimalServer.cleanup();
    }

    // Finding #19: handleCleanupData preview honors CONFIG.dataDir
    const cleanupMarker = path.join(process.env.NOTEBOOKLM_DATA_DIR!, "marker.txt");
    fs.mkdirSync(process.env.NOTEBOOKLM_DATA_DIR!, { recursive: true });
    fs.writeFileSync(cleanupMarker, "hi", "utf-8");
    const previewRes = await bulkHandlers.handleCleanupData({ confirm: false });
    assert.equal(previewRes.success, true);
    const allPreviewPaths =
      previewRes.data?.preview?.categories.flatMap((c) => c.paths) ?? [];
    assert.ok(
      allPreviewPaths.some((p) => p === fs.realpathSync(process.env.NOTEBOOKLM_DATA_DIR!)),
      `handleCleanupData must include CONFIG.dataDir (${process.env.NOTEBOOKLM_DATA_DIR}) in preview`
    );
  });

  it("Finding #10 & #17: supports symlinked base roots & dangling leaf symlinks in fs-safe, handles SharedContextManager shutdown during cookie validation, and allows hardResetState from authenticating", async () => {
    const {
      resolveConfinedExportPathSync,
      safeRemoveConfined,
      readJsonSafeSync,
      readJsonSafe,
    } = await import("../src/primitives/fs-safe.js");
    const { AuthManager } = await import("../src/auth/auth-manager.js");
    const { SharedContextManager } = await import("../src/session/shared-context-manager.js");
    const { nextAuthState } = await import("../src/core/auth-lifecycle.js");

    // Finding #10: Symlinked base directory (e.g., macOS /tmp -> /private/tmp)
    const realRoot = path.join(TEST_ROOT, "fs-real-root");
    const linkRoot = path.join(TEST_ROOT, "fs-link-root");
    fs.mkdirSync(realRoot, { recursive: true });
    fs.symlinkSync(realRoot, linkRoot);

    const confinedOut = resolveConfinedExportPathSync("out.md", "def.md", linkRoot);
    assert.equal(confinedOut, path.join(fs.realpathSync(realRoot), "out.md"));

    // Symlink INSIDE the symlinked root must STILL be blocked!
    const innerEscape = path.join(realRoot, "inner-escape");
    fs.symlinkSync(TEST_ROOT, innerEscape);
    assert.throws(
      () => resolveConfinedExportPathSync("inner-escape/pwned.md", "def.md", linkRoot),
      /Refusing symlink path/i
    );

    const removable = path.join(linkRoot, "ok.txt");
    fs.writeFileSync(path.join(realRoot, "ok.txt"), "hello", "utf-8");
    assert.equal(await safeRemoveConfined(removable, linkRoot), true);
    assert.equal(fs.existsSync(path.join(realRoot, "ok.txt")), false);

    // Dangling leaf symlink detection parity between sync and async readJsonSafe
    const dangling = path.join(realRoot, "dangling.json");
    fs.symlinkSync(path.join(TEST_ROOT, "does-not-exist-target"), dangling);
    const syncDangling = readJsonSafeSync(dangling, () => null, () => ({ def: true }));
    const asyncDangling = await readJsonSafe(dangling, () => null, () => ({ def: true }));
    assert.equal(syncDangling.ok, false);
    assert.equal(syncDangling.recovered, true);
    assert.equal(asyncDangling.ok, false);
    assert.equal(asyncDangling.recovered, true);

    // Quarantine filename includes random hex nonce
    const corrupt = path.join(realRoot, "corrupt-nonce.json");
    fs.writeFileSync(corrupt, "{bad", "utf-8");
    const qRes = readJsonSafeSync(corrupt, () => null, () => ({ def: true }));
    assert.match(qRes.quarantinedPath ?? "", /\.corrupt\.\d+\.[0-9a-f]{8}$/);

    // Finding #17a: SharedContextManager.recreateContext shutdown race during validateCookiesExpiry
    const stateDir17 = path.join(TEST_ROOT, "ctx-race-state");
    fs.mkdirSync(stateDir17, { recursive: true });
    fs.writeFileSync(
      path.join(stateDir17, "state.json"),
      JSON.stringify({ cookies: [{ name: "SID", value: "x", domain: ".google.com" }] }),
      "utf-8"
    );
    const auth17 = new AuthManager({
      browserStateDir: stateDir17,
      chromeProfileDir: path.join(TEST_ROOT, "ctx-race-profile"),
      dataDir: TEST_ROOT,
    });

    const cookieValidationStarted = createDeferred<void>();
    const cookieValidationGate = createDeferred<boolean>();
    auth17.validateCookiesExpiry = async () => {
      cookieValidationStarted.resolve();
      return cookieValidationGate.promise;
    };

    let ctxClosedCount = 0;
    const ctxMgr17 = new SharedContextManager(auth17, {
      launcher: async () =>
        ({
          pages: () => [],
          cookies: async () => [],
          on: () => undefined,
          close: async () => {
            ctxClosedCount++;
          },
        }) as unknown as BrowserContext,
    });

    const getPromise = ctxMgr17.getOrCreateContext().catch((e: unknown) => e);
    await cookieValidationStarted.promise;
    const closePromise = ctxMgr17.closeContext({ shutdown: true });
    cookieValidationGate.resolve(true);

    const [getErr] = await Promise.all([getPromise, closePromise]);
    assert.ok(getErr instanceof Error);
    assert.ok(
      !getErr.message.includes("Invalid context lifecycle transition"),
      `Must NOT throw Invalid context lifecycle transition, got: ${getErr.message}`
    );
    assert.equal(ctxMgr17.getState(), "closed");
    assert.ok(ctxClosedCount >= 1);

    // Finding #17b: AuthManager.hardResetState transitions cleanly from authenticating -> unauthenticated
    const { CONFIG } = await import("../src/config.js");
    assert.equal(nextAuthState("authenticating", "reset"), "unauthenticated");
    const loginGate = createDeferred<void>();
    const mockPageStuck = {
      goto: async () => {
        await loginGate.promise;
      },
      url: () => "https://accounts.google.com/challenge",
      waitForTimeout: async () => undefined,
      $$: async () => [],
      $: async () => null,
      waitForSelector: async () => null,
    } as unknown as import("patchright").Page;
    const mockCtxStuck = {
      storageState: async () => ({ cookies: [], origins: [] }),
    } as unknown as BrowserContext;

    const prevLoginTimeout = CONFIG.autoLoginTimeoutMs;
    CONFIG.autoLoginTimeoutMs = 5;
    try {
      const authReset = new AuthManager({
        browserStateDir: path.join(TEST_ROOT, "auth-reset-state"),
        chromeProfileDir: path.join(TEST_ROOT, "auth-reset-profile"),
        dataDir: TEST_ROOT,
      });
      const loginPromise = authReset.loginWithCredentials(
        mockCtxStuck,
        mockPageStuck,
        "u@example.com",
        "pw"
      );
      assert.equal(authReset.getAuthState(), "authenticating");
      await authReset.hardResetState();
      assert.equal(
        authReset.getAuthState(),
        "unauthenticated",
        "hardResetState must transition authenticating -> unauthenticated"
      );
      loginGate.reject(new Error("cancelled"));
      await loginPromise.catch(() => undefined);
    } finally {
      CONFIG.autoLoginTimeoutMs = prevLoginTimeout;
    }
  });
});
