/**
 * Configuration for NotebookLM MCP Server
 *
 * Config Priority (highest to lowest):
 * 1. Tool Parameters (passed at runtime)
 * 2. Environment Variables
 * 3. Defaults
 */

import envPaths from "env-paths";
import fs from "node:fs";
import path from "node:path";
import { SECURITY_LIMITS } from "./core/security-policy.js";

const paths = envPaths("notebooklm-mcp", { suffix: "" });

export const NOTEBOOKLM_AUTH_URL =
  "https://accounts.google.com/v3/signin/identifier?continue=https%3A%2F%2Fnotebooklm.google.com%2F&flowName=GlifWebSignIn&flowEntry=ServiceLogin";

export type ProfileStrategy = "auto" | "single" | "isolated";

export interface Config {
  notebookUrl: string;

  // Browser Settings
  headless: boolean;
  browserTimeout: number;
  viewport: { width: number; height: number };

  // Session Management
  maxSessions: number;
  sessionTimeout: number; // in seconds

  // Authentication
  autoLoginEnabled: boolean;
  loginEmail: string;
  loginPassword: string;
  autoLoginTimeoutMs: number;

  // Stealth Settings
  stealthEnabled: boolean;
  stealthRandomDelays: boolean;
  stealthHumanTyping: boolean;
  stealthMouseMovements: boolean;
  typingWpmMin: number;
  typingWpmMax: number;
  minDelayMs: number;
  maxDelayMs: number;

  // Paths
  configDir: string;
  dataDir: string;
  browserStateDir: string;
  chromeProfileDir: string;
  chromeInstancesDir: string;
  exportDir: string;

  // Library Configuration
  notebookDescription: string;
  notebookTopics: string[];
  notebookContentTypes: string[];
  notebookUseCases: string[];

  // Multi-instance profile strategy
  profileStrategy: ProfileStrategy;
  cloneProfileOnIsolated: boolean;
  cleanupInstancesOnStartup: boolean;
  cleanupInstancesOnShutdown: boolean;
  instanceProfileTtlHours: number;
  instanceProfileMaxCount: number;
}

const resolvedDataDir = process.env.NOTEBOOKLM_DATA_DIR || paths.data;
const resolvedConfigDir = process.env.NOTEBOOKLM_CONFIG_DIR || paths.config;
const resolvedExportDir =
  process.env.NOTEBOOKLM_EXPORT_DIR || path.join(resolvedDataDir, "exports");

const DEFAULTS: Config = {
  notebookUrl: "",

  headless: true,
  browserTimeout: 30000,
  viewport: { width: 1024, height: 768 },

  maxSessions: 10,
  sessionTimeout: 900,

  autoLoginEnabled: false,
  loginEmail: "",
  loginPassword: "",
  autoLoginTimeoutMs: 120000,

  stealthEnabled: true,
  stealthRandomDelays: true,
  stealthHumanTyping: true,
  stealthMouseMovements: true,
  typingWpmMin: 160,
  typingWpmMax: 240,
  minDelayMs: 100,
  maxDelayMs: 400,

  configDir: resolvedConfigDir,
  dataDir: resolvedDataDir,
  browserStateDir: path.join(resolvedDataDir, "browser_state"),
  chromeProfileDir: path.join(resolvedDataDir, "chrome_profile"),
  chromeInstancesDir: path.join(resolvedDataDir, "chrome_profile_instances"),
  exportDir: resolvedExportDir,

  notebookDescription: "General knowledge base",
  notebookTopics: ["General topics"],
  notebookContentTypes: ["documentation", "examples"],
  notebookUseCases: ["General research"],

  profileStrategy: "auto",
  cloneProfileOnIsolated: false,
  cleanupInstancesOnStartup: true,
  cleanupInstancesOnShutdown: true,
  instanceProfileTtlHours: 72,
  instanceProfileMaxCount: 20,
};

function parseBoolean(value: string | undefined, defaultValue: boolean): boolean {
  if (value === undefined) return defaultValue;
  const lower = value.toLowerCase();
  if (lower === "true" || lower === "1") return true;
  if (lower === "false" || lower === "0") return false;
  return defaultValue;
}

function parseInteger(value: string | undefined, defaultValue: number): number {
  if (value === undefined) return defaultValue;
  const parsed = Number.parseInt(value, 10);
  return Number.isNaN(parsed) ? defaultValue : parsed;
}

function parseArray(value: string | undefined, defaultValue: string[]): string[] {
  if (!value) return defaultValue;
  return value
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function parseProfileStrategy(
  value: string | undefined,
  defaultValue: ProfileStrategy
): ProfileStrategy {
  if (value === "auto" || value === "single" || value === "isolated") {
    return value;
  }
  return defaultValue;
}

function applyEnvOverrides(config: Config): Config {
  const rawMaxSessions = parseInteger(process.env.MAX_SESSIONS, config.maxSessions);
  const clampedMaxSessions = Math.max(
    1,
    Math.min(rawMaxSessions, SECURITY_LIMITS.maxSessionsCeiling)
  );
  const rawTimeout = parseInteger(process.env.SESSION_TIMEOUT, config.sessionTimeout);

  return {
    ...config,
    notebookUrl: process.env.NOTEBOOK_URL || config.notebookUrl,
    headless: parseBoolean(process.env.HEADLESS, config.headless),
    browserTimeout: Math.max(
      1000,
      parseInteger(process.env.BROWSER_TIMEOUT, config.browserTimeout)
    ),
    maxSessions: clampedMaxSessions,
    sessionTimeout: Math.max(10, rawTimeout),
    autoLoginEnabled: parseBoolean(
      process.env.AUTO_LOGIN_ENABLED,
      config.autoLoginEnabled
    ),
    loginEmail: process.env.LOGIN_EMAIL || config.loginEmail,
    loginPassword: process.env.LOGIN_PASSWORD || config.loginPassword,
    autoLoginTimeoutMs: Math.max(
      5000,
      parseInteger(process.env.AUTO_LOGIN_TIMEOUT_MS, config.autoLoginTimeoutMs)
    ),
    stealthEnabled: parseBoolean(process.env.STEALTH_ENABLED, config.stealthEnabled),
    stealthRandomDelays: parseBoolean(
      process.env.STEALTH_RANDOM_DELAYS,
      config.stealthRandomDelays
    ),
    stealthHumanTyping: parseBoolean(
      process.env.STEALTH_HUMAN_TYPING,
      config.stealthHumanTyping
    ),
    stealthMouseMovements: parseBoolean(
      process.env.STEALTH_MOUSE_MOVEMENTS,
      config.stealthMouseMovements
    ),
    typingWpmMin: Math.max(20, parseInteger(process.env.TYPING_WPM_MIN, config.typingWpmMin)),
    typingWpmMax: Math.max(20, parseInteger(process.env.TYPING_WPM_MAX, config.typingWpmMax)),
    minDelayMs: Math.max(0, parseInteger(process.env.MIN_DELAY_MS, config.minDelayMs)),
    maxDelayMs: Math.max(0, parseInteger(process.env.MAX_DELAY_MS, config.maxDelayMs)),
    notebookDescription:
      process.env.NOTEBOOK_DESCRIPTION || config.notebookDescription,
    notebookTopics: parseArray(process.env.NOTEBOOK_TOPICS, config.notebookTopics),
    notebookContentTypes: parseArray(
      process.env.NOTEBOOK_CONTENT_TYPES,
      config.notebookContentTypes
    ),
    notebookUseCases: parseArray(
      process.env.NOTEBOOK_USE_CASES,
      config.notebookUseCases
    ),
    profileStrategy: parseProfileStrategy(
      process.env.NOTEBOOK_PROFILE_STRATEGY,
      config.profileStrategy
    ),
    cloneProfileOnIsolated: parseBoolean(
      process.env.NOTEBOOK_CLONE_PROFILE,
      config.cloneProfileOnIsolated
    ),
    cleanupInstancesOnStartup: parseBoolean(
      process.env.NOTEBOOK_CLEANUP_ON_STARTUP,
      config.cleanupInstancesOnStartup
    ),
    cleanupInstancesOnShutdown: parseBoolean(
      process.env.NOTEBOOK_CLEANUP_ON_SHUTDOWN,
      config.cleanupInstancesOnShutdown
    ),
    instanceProfileTtlHours: Math.max(
      0,
      parseInteger(process.env.NOTEBOOK_INSTANCE_TTL_HOURS, config.instanceProfileTtlHours)
    ),
    instanceProfileMaxCount: Math.max(
      0,
      parseInteger(process.env.NOTEBOOK_INSTANCE_MAX_COUNT, config.instanceProfileMaxCount)
    ),
  };
}

function buildConfig(): Config {
  return applyEnvOverrides(DEFAULTS);
}

export const CONFIG: Config = buildConfig();

export function ensureDirectories(): void {
  const standardDirs = [
    CONFIG.dataDir,
    CONFIG.chromeProfileDir,
    CONFIG.chromeInstancesDir,
    CONFIG.exportDir,
  ];

  for (const dir of standardDirs) {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  if (!fs.existsSync(CONFIG.browserStateDir)) {
    fs.mkdirSync(CONFIG.browserStateDir, { recursive: true, mode: 0o700 });
  }
}

export interface BrowserOptions {
  show?: boolean;
  headless?: boolean;
  timeout_ms?: number;
  stealth?: {
    enabled?: boolean;
    random_delays?: boolean;
    human_typing?: boolean;
    mouse_movements?: boolean;
    typing_wpm_min?: number;
    typing_wpm_max?: number;
    delay_min_ms?: number;
    delay_max_ms?: number;
  };
  viewport?: {
    width?: number;
    height?: number;
  };
}

/**
 * Apply browser options to CONFIG (returns modified copy, doesn't mutate global CONFIG)
 */
export function applyBrowserOptions(
  options?: BrowserOptions,
  legacyShowBrowser?: boolean
): Config {
  const config: Config = {
    ...CONFIG,
    viewport: { ...CONFIG.viewport },
  };

  if (legacyShowBrowser !== undefined) {
    config.headless = !legacyShowBrowser;
  }

  if (options) {
    if (options.show !== undefined) {
      config.headless = !options.show;
    }
    if (options.headless !== undefined) {
      config.headless = options.headless;
    }
    if (options.timeout_ms !== undefined && Number.isFinite(options.timeout_ms)) {
      config.browserTimeout = Math.max(1000, Math.min(options.timeout_ms, 300_000));
    }
    if (options.stealth) {
      const s = options.stealth;
      if (s.enabled !== undefined) config.stealthEnabled = s.enabled;
      if (s.random_delays !== undefined) config.stealthRandomDelays = s.random_delays;
      if (s.human_typing !== undefined) config.stealthHumanTyping = s.human_typing;
      if (s.mouse_movements !== undefined) config.stealthMouseMovements = s.mouse_movements;
      if (s.typing_wpm_min !== undefined) config.typingWpmMin = Math.max(20, s.typing_wpm_min);
      if (s.typing_wpm_max !== undefined) config.typingWpmMax = Math.max(20, s.typing_wpm_max);
      if (s.delay_min_ms !== undefined) config.minDelayMs = Math.max(0, s.delay_min_ms);
      if (s.delay_max_ms !== undefined) config.maxDelayMs = Math.max(0, s.delay_max_ms);
    }
    if (options.viewport) {
      config.viewport = {
        width: options.viewport.width ?? config.viewport.width,
        height: options.viewport.height ?? config.viewport.height,
      };
    }
  }

  return config;
}

ensureDirectories();
