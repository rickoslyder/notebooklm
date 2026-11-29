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
});
