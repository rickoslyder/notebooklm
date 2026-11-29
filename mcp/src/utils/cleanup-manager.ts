/**
 * Cleanup Manager for NotebookLM MCP Server
 *
 * Enforces canonical CleanupModePolicy from core/security-policy.ts,
 * symlink-safe lstat/realpath path confinement from primitives/fs-safe.ts,
 * and strict separation between legacy (-nodejs) and current installation paths
 * so preserveLibrary=true is never violated.
 */

import path from "node:path";
import { globby } from "globby";
import envPaths from "env-paths";
import os from "node:os";
import { log } from "./logger.js";
import {
  isCleanupCategoryAllowed,
  type CleanupModePolicy,
} from "../core/security-policy.js";
import {
  assertPathConfined,
  pathExistsNoFollow,
  safeDirectorySize,
  safeRemoveConfined,
} from "../primitives/fs-safe.js";

export type CleanupMode = CleanupModePolicy;

export interface CleanupResult {
  success: boolean;
  mode: CleanupMode;
  deletedPaths: string[];
  failedPaths: string[];
  totalSizeBytes: number;
  categorySummary: Record<string, { count: number; bytes: number }>;
}

export interface CleanupCategory {
  name: string;
  description: string;
  paths: string[];
  totalBytes: number;
  optional: boolean;
}

export interface CleanupPaths {
  data: string;
  config: string;
  cache: string;
  log: string;
  temp: string;
}

export interface CleanupManagerOptions {
  readonly legacyPaths?: CleanupPaths;
  readonly currentPaths?: CleanupPaths;
  readonly homeDir?: string;
  readonly tempDir?: string;
}

interface ConfinedTarget {
  readonly targetPath: string;
  readonly rootDir: string;
  readonly allowEqual: boolean;
}

export class CleanupManager {
  private legacyPaths: CleanupPaths;
  private currentPaths: CleanupPaths;
  private homeDir: string;
  private tempDir: string;

  constructor(options: CleanupManagerOptions = {}) {
    this.legacyPaths = options.legacyPaths ?? envPaths("notebooklm-mcp");
    this.currentPaths =
      options.currentPaths ?? envPaths("notebooklm-mcp", { suffix: "" });
    this.homeDir = options.homeDir ?? os.homedir();
    this.tempDir = options.tempDir ?? os.tmpdir();
  }

  private getNpmCachePath(): string {
    return path.join(this.homeDir, ".npm");
  }

  private getClaudeCliCachePath(): string {
    const platform = process.platform;
    if (platform === "win32") {
      const localAppData =
        process.env.LOCALAPPDATA || path.join(this.homeDir, "AppData", "Local");
      return path.join(localAppData, "claude-cli-nodejs");
    }
    if (platform === "darwin") {
      return path.join(this.homeDir, "Library", "Caches", "claude-cli-nodejs");
    }
    return path.join(this.homeDir, ".cache", "claude-cli-nodejs");
  }

  private getClaudeProjectsPath(): string {
    const platform = process.platform;
    if (platform === "win32") {
      const appData =
        process.env.APPDATA || path.join(this.homeDir, "AppData", "Roaming");
      return path.join(appData, ".claude", "projects");
    }
    if (platform === "darwin") {
      return path.join(
        this.homeDir,
        "Library",
        "Application Support",
        "claude",
        "projects"
      );
    }
    return path.join(this.homeDir, ".claude", "projects");
  }

  private getEditorConfigPaths(): string[] {
    const platform = process.platform;
    if (platform === "win32") {
      const appData =
        process.env.APPDATA || path.join(this.homeDir, "AppData", "Roaming");
      return [
        path.join(appData, "Cursor", "logs"),
        path.join(appData, "Code", "logs"),
      ];
    }
    if (platform === "darwin") {
      return [
        path.join(this.homeDir, "Library", "Application Support", "Cursor", "logs"),
        path.join(this.homeDir, "Library", "Application Support", "Code", "logs"),
      ];
    }
    return [
      path.join(this.homeDir, ".config", "Cursor", "logs"),
      path.join(this.homeDir, ".config", "Code", "logs"),
    ];
  }

  private getTrashPath(): string | null {
    const platform = process.platform;
    if (platform === "darwin") {
      return path.join(this.homeDir, ".Trash");
    }
    if (platform === "linux") {
      return path.join(this.homeDir, ".local", "share", "Trash");
    }
    return null;
  }

  /**
   * Manual legacy paths ONLY for legacy `-nodejs` installations (never touches
   * active current `notebooklm-mcp` paths so preserveLibrary is strictly honored).
   */
  private getManualLegacyPaths(): string[] {
    const platform = process.platform;
    if (platform === "linux") {
      return [
        path.join(this.homeDir, ".config", "notebooklm-mcp-nodejs"),
        path.join(this.homeDir, ".local", "share", "notebooklm-mcp-nodejs"),
        path.join(this.homeDir, ".cache", "notebooklm-mcp-nodejs"),
        path.join(this.homeDir, ".local", "state", "notebooklm-mcp-nodejs"),
      ];
    }
    if (platform === "darwin") {
      return [
        path.join(this.homeDir, "Library", "Application Support", "notebooklm-mcp-nodejs"),
        path.join(this.homeDir, "Library", "Preferences", "notebooklm-mcp-nodejs"),
        path.join(this.homeDir, "Library", "Caches", "notebooklm-mcp-nodejs"),
        path.join(this.homeDir, "Library", "Logs", "notebooklm-mcp-nodejs"),
      ];
    }
    if (platform === "win32") {
      const localAppData =
        process.env.LOCALAPPDATA || path.join(this.homeDir, "AppData", "Local");
      const appData =
        process.env.APPDATA || path.join(this.homeDir, "AppData", "Roaming");
      return [
        path.join(localAppData, "notebooklm-mcp-nodejs"),
        path.join(appData, "notebooklm-mcp-nodejs"),
      ];
    }
    return [];
  }

  private async filterConfinedMatches(
    candidates: readonly string[],
    rootDir: string,
    allowEqual: boolean
  ): Promise<ConfinedTarget[]> {
    const safeTargets: ConfinedTarget[] = [];
    for (const candidate of candidates) {
      try {
        const confined = await assertPathConfined(candidate, rootDir, {
          allowEqual,
          allowNonExistent: false,
        });
        safeTargets.push({ targetPath: confined, rootDir, allowEqual });
      } catch {
        // Reject symlinks and out-of-root paths silently during discovery
      }
    }
    return safeTargets;
  }

  private async findNpmCache(): Promise<ConfinedTarget[]> {
    try {
      const npxPath = path.join(this.getNpmCachePath(), "_npx");
      if (!(await pathExistsNoFollow(npxPath))) {
        return [];
      }
      const pattern = path.join(npxPath, "*/node_modules/notebooklm-mcp");
      const matches = await globby(pattern, {
        onlyDirectories: true,
        absolute: true,
        followSymbolicLinks: false,
      });
      return this.filterConfinedMatches(matches, npxPath, false);
    } catch (error) {
      log.warning(`⚠️  Error searching NPM cache: ${error}`);
      return [];
    }
  }

  private async findClaudeCliLogs(): Promise<ConfinedTarget[]> {
    try {
      const claudeCliPath = this.getClaudeCliCachePath();
      if (!(await pathExistsNoFollow(claudeCliPath))) {
        return [];
      }
      const patterns = [
        path.join(claudeCliPath, "*/mcp-logs-notebooklm"),
        path.join(claudeCliPath, "*notebooklm-mcp*"),
      ];
      const found: string[] = [];
      for (const pattern of patterns) {
        const matches = await globby(pattern, {
          onlyDirectories: true,
          absolute: true,
          followSymbolicLinks: false,
        });
        found.push(...matches);
      }
      return this.filterConfinedMatches(found, claudeCliPath, false);
    } catch (error) {
      log.warning(`⚠️  Error searching Claude CLI cache: ${error}`);
      return [];
    }
  }

  private async findClaudeProjects(): Promise<ConfinedTarget[]> {
    try {
      const projectsPath = this.getClaudeProjectsPath();
      if (!(await pathExistsNoFollow(projectsPath))) {
        return [];
      }
      const pattern = path.join(projectsPath, "*notebooklm-mcp*");
      const matches = await globby(pattern, {
        onlyDirectories: true,
        absolute: true,
        followSymbolicLinks: false,
      });
      return this.filterConfinedMatches(matches, projectsPath, false);
    } catch (error) {
      log.warning(`⚠️  Error searching Claude projects: ${error}`);
      return [];
    }
  }

  private async findTemporaryBackups(): Promise<ConfinedTarget[]> {
    try {
      const pattern = path.join(this.tempDir, "notebooklm-backup-*");
      const matches = await globby(pattern, {
        onlyDirectories: true,
        absolute: true,
        followSymbolicLinks: false,
      });
      return this.filterConfinedMatches(matches, this.tempDir, false);
    } catch (error) {
      log.warning(`⚠️  Error searching temp backups: ${error}`);
      return [];
    }
  }

  private async findEditorLogs(): Promise<ConfinedTarget[]> {
    const found: ConfinedTarget[] = [];
    try {
      for (const editorPath of this.getEditorConfigPaths()) {
        if (!(await pathExistsNoFollow(editorPath))) {
          continue;
        }
        const pattern = path.join(editorPath, "**/exthost/**/*notebooklm*.log");
        const matches = await globby(pattern, {
          onlyFiles: true,
          absolute: true,
          followSymbolicLinks: false,
        });
        found.push(...(await this.filterConfinedMatches(matches, editorPath, false)));
      }
    } catch (error) {
      log.warning(`⚠️  Error searching editor logs: ${error}`);
    }
    return found;
  }

  private async findTrashFiles(): Promise<ConfinedTarget[]> {
    try {
      const trashPath = this.getTrashPath();
      if (!trashPath || !(await pathExistsNoFollow(trashPath))) {
        return [];
      }
      const pattern = path.join(trashPath, "**/*notebooklm*");
      const matches = await globby(pattern, {
        absolute: true,
        followSymbolicLinks: false,
      });
      return this.filterConfinedMatches(matches, trashPath, false);
    } catch (error) {
      log.warning(`⚠️  Error searching trash: ${error}`);
      return [];
    }
  }

  private async collectCleanupPlan(
    mode: CleanupMode,
    preserveLibrary: boolean
  ): Promise<{
    categories: CleanupCategory[];
    targetsByCategory: Map<string, ConfinedTarget[]>;
    totalPaths: string[];
    totalSizeBytes: number;
  }> {
    const categories: CleanupCategory[] = [];
    const targetsByCategory = new Map<string, ConfinedTarget[]>();
    const seenPaths = new Set<string>();
    let totalSizeBytes = 0;

    const addCategory = async (
      name: string,
      description: string,
      optional: boolean,
      targets: ConfinedTarget[]
    ): Promise<void> => {
      const uniqueTargets: ConfinedTarget[] = [];
      let categoryBytes = 0;
      for (const target of targets) {
        if (seenPaths.has(target.targetPath)) continue;
        seenPaths.add(target.targetPath);
        categoryBytes += await safeDirectorySize(target.targetPath);
        uniqueTargets.push(target);
      }
      if (uniqueTargets.length > 0) {
        categories.push({
          name,
          description,
          paths: uniqueTargets.map((t) => t.targetPath),
          totalBytes: categoryBytes,
          optional,
        });
        targetsByCategory.set(name, uniqueTargets);
        totalSizeBytes += categoryBytes;
      }
    };

    // Category 1: Legacy Installation (-nodejs only)
    if (isCleanupCategoryAllowed(mode, "legacy_installation")) {
      const legacyCandidates = [
        this.legacyPaths.data,
        this.legacyPaths.config,
        this.legacyPaths.cache,
        this.legacyPaths.log,
        this.legacyPaths.temp,
        ...this.getManualLegacyPaths(),
      ];
      const legacyTargets: ConfinedTarget[] = [];
      for (const dir of legacyCandidates) {
        if (await pathExistsNoFollow(dir)) {
          try {
            const confined = await assertPathConfined(dir, path.dirname(dir), {
              allowEqual: false,
              allowNonExistent: false,
            });
            legacyTargets.push({
              targetPath: confined,
              rootDir: path.dirname(confined),
              allowEqual: false,
            });
          } catch {
            // Skip symlink
          }
        }
      }
      await addCategory(
        "Legacy Installation (notebooklm-mcp-nodejs)",
        "Old installation data with -nodejs suffix and legacy config files",
        false,
        legacyTargets
      );
    }

    // Category 2: Current Installation
    if (isCleanupCategoryAllowed(mode, "current_installation")) {
      const currentDirs = preserveLibrary
        ? [
            this.currentPaths.config,
            this.currentPaths.cache,
            this.currentPaths.log,
            this.currentPaths.temp,
            path.join(this.currentPaths.data, "browser_state"),
            path.join(this.currentPaths.data, "chrome_profile"),
            path.join(this.currentPaths.data, "chrome_profile_instances"),
          ]
        : [
            this.currentPaths.data,
            this.currentPaths.config,
            this.currentPaths.cache,
            this.currentPaths.log,
            this.currentPaths.temp,
          ];

      const currentTargets: ConfinedTarget[] = [];
      for (const dir of currentDirs) {
        if (await pathExistsNoFollow(dir)) {
          try {
            const confined = await assertPathConfined(dir, path.dirname(dir), {
              allowEqual: false,
              allowNonExistent: false,
            });
            currentTargets.push({
              targetPath: confined,
              rootDir: path.dirname(confined),
              allowEqual: false,
            });
          } catch {
            // Skip symlink
          }
        }
      }

      const description = preserveLibrary
        ? "Active installation data and browser profiles (library.json will be preserved)"
        : "Active installation data and browser profiles";

      await addCategory(
        "Current Installation (notebooklm-mcp)",
        description,
        false,
        currentTargets
      );
    }

    // Category 3: NPM Cache
    if (isCleanupCategoryAllowed(mode, "npm_cache")) {
      const npmTargets = await this.findNpmCache();
      await addCategory(
        "NPM/NPX Cache",
        "NPX cached installations of notebooklm-mcp",
        false,
        npmTargets
      );
    }

    // Category 4: Claude CLI Logs
    if (isCleanupCategoryAllowed(mode, "claude_cli_logs")) {
      const cliTargets = await this.findClaudeCliLogs();
      await addCategory(
        "Claude CLI MCP Logs",
        "MCP server logs from Claude CLI",
        false,
        cliTargets
      );
    }

    // Category 5: Temporary Backups
    if (isCleanupCategoryAllowed(mode, "temp_backups")) {
      const backupTargets = await this.findTemporaryBackups();
      await addCategory(
        "Temporary Backups",
        "Temporary backup directories in system temp",
        false,
        backupTargets
      );
    }

    // Category 6: Claude Projects (deep mode only)
    if (isCleanupCategoryAllowed(mode, "claude_projects")) {
      const projectTargets = await this.findClaudeProjects();
      await addCategory(
        "Claude Projects Cache",
        "Project-specific cache in Claude config",
        true,
        projectTargets
      );
    }

    // Category 7: Editor Logs (deep mode only)
    if (isCleanupCategoryAllowed(mode, "editor_logs")) {
      const editorTargets = await this.findEditorLogs();
      await addCategory(
        "Editor Logs (Cursor/VSCode)",
        "MCP logs from code editors",
        true,
        editorTargets
      );
    }

    // Category 8: Trash Files (deep mode only)
    if (isCleanupCategoryAllowed(mode, "trash_files")) {
      const trashTargets = await this.findTrashFiles();
      await addCategory(
        "Trash Files",
        "Deleted notebooklm files in system trash",
        true,
        trashTargets
      );
    }

    return {
      categories,
      targetsByCategory,
      totalPaths: Array.from(seenPaths),
      totalSizeBytes,
    };
  }

  async getCleanupPaths(
    mode: CleanupMode,
    preserveLibrary: boolean = false
  ): Promise<{
    categories: CleanupCategory[];
    totalPaths: string[];
    totalSizeBytes: number;
  }> {
    const plan = await this.collectCleanupPlan(mode, preserveLibrary);
    return {
      categories: plan.categories,
      totalPaths: plan.totalPaths,
      totalSizeBytes: plan.totalSizeBytes,
    };
  }

  async performCleanup(
    mode: CleanupMode,
    preserveLibrary: boolean = false
  ): Promise<CleanupResult> {
    log.info(`🧹 Starting cleanup in "${mode}" mode...`);
    if (preserveLibrary) {
      log.info("📚 Library preservation enabled - library.json will be kept!");
    }

    const plan = await this.collectCleanupPlan(mode, preserveLibrary);
    const deletedPaths: string[] = [];
    const failedPaths: string[] = [];
    const categorySummary: Record<string, { count: number; bytes: number }> = {};

    for (const category of plan.categories) {
      const targets = plan.targetsByCategory.get(category.name) ?? [];
      let categoryDeleted = 0;
      let categoryBytes = 0;

      for (const target of targets) {
        try {
          if (await pathExistsNoFollow(target.targetPath)) {
            const size = await safeDirectorySize(target.targetPath);
            log.info(`  🗑️  Deleting: ${target.targetPath}`);
            const removed = await safeRemoveConfined(target.targetPath, target.rootDir, {
              allowEqual: target.allowEqual,
            });
            if (removed) {
              deletedPaths.push(target.targetPath);
              categoryDeleted++;
              categoryBytes += size;
            }
          }
        } catch (error) {
          log.error(`  ❌ Failed to delete: ${target.targetPath} - ${error}`);
          failedPaths.push(target.targetPath);
        }
      }

      categorySummary[category.name] = {
        count: categoryDeleted,
        bytes: categoryBytes,
      };
    }

    const success = failedPaths.length === 0;
    return {
      success,
      mode,
      deletedPaths,
      failedPaths,
      totalSizeBytes: plan.totalSizeBytes,
      categorySummary,
    };
  }

  formatBytes(bytes: number): string {
    if (bytes <= 0) return "0 Bytes";
    const k = 1024;
    const sizes = ["Bytes", "KB", "MB", "GB", "TB"];
    const i = Math.min(
      Math.floor(Math.log(bytes) / Math.log(k)),
      sizes.length - 1
    );
    return `${Number.parseFloat((bytes / Math.pow(k, i)).toFixed(2))} ${sizes[i]}`;
  }

  getPlatformInfo(): {
    platform: string;
    legacyBasePath: string;
    currentBasePath: string;
    npmCachePath: string;
    claudeCliCachePath: string;
    claudeProjectsPath: string;
  } {
    const platform = process.platform;
    let platformName = "Unknown";
    switch (platform) {
      case "win32":
        platformName = "Windows";
        break;
      case "darwin":
        platformName = "macOS";
        break;
      case "linux":
        platformName = "Linux";
        break;
    }

    return {
      platform: platformName,
      legacyBasePath: this.legacyPaths.data,
      currentBasePath: this.currentPaths.data,
      npmCachePath: this.getNpmCachePath(),
      claudeCliCachePath: this.getClaudeCliCachePath(),
      claudeProjectsPath: this.getClaudeProjectsPath(),
    };
  }
}
