/**
 * Settings Manager
 *
 * Handles persistent configuration for the NotebookLM MCP Server using
 * atomic writes, ESM-safe reads, corrupt JSON recovery, and Object.hasOwn lookups.
 */

import path from "node:path";
import { CONFIG } from "../config.js";
import { log } from "./logger.js";
import { Tool } from "@modelcontextprotocol/sdk/types.js";
import { atomicWriteFile, readJsonSafeSync } from "../primitives/fs-safe.js";
import { ALLOWED_PROFILES, type AllowedProfile } from "../core/security-policy.js";

export type ProfileName = AllowedProfile;

export interface Settings {
  profile: ProfileName;
  disabledTools: string[];
  customSettings?: Record<string, unknown>;
}

const DEFAULT_SETTINGS: Settings = {
  profile: "full",
  disabledTools: [],
};

const PROFILES: Readonly<Record<ProfileName, readonly string[]>> = {
  minimal: [
    "ask_question",
    "get_health",
    "list_notebooks",
    "select_notebook",
    "get_notebook",
  ],
  standard: [
    "ask_question",
    "get_health",
    "list_notebooks",
    "select_notebook",
    "get_notebook",
    "setup_auth",
    "list_sessions",
    "add_notebook",
    "update_notebook",
    "search_notebooks",
  ],
  full: ["*"],
};

function isAllowedProfile(value: unknown): value is ProfileName {
  return (
    typeof value === "string" &&
    (ALLOWED_PROFILES as readonly string[]).includes(value) &&
    Object.hasOwn(PROFILES, value)
  );
}

function validateSettingsSchema(raw: unknown): Settings | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const profile = isAllowedProfile(obj.profile) ? obj.profile : DEFAULT_SETTINGS.profile;
  const disabledTools =
    Array.isArray(obj.disabledTools) &&
    obj.disabledTools.every((item) => typeof item === "string")
      ? [...obj.disabledTools]
      : [];
  const customSettings =
    obj.customSettings &&
    typeof obj.customSettings === "object" &&
    !Array.isArray(obj.customSettings)
      ? (obj.customSettings as Record<string, unknown>)
      : undefined;

  return {
    profile,
    disabledTools,
    ...(customSettings !== undefined && { customSettings }),
  };
}

export class SettingsManager {
  private settingsPath: string;
  private settings: Settings;

  constructor(settingsPath?: string) {
    this.settingsPath = settingsPath ?? path.join(CONFIG.configDir, "settings.json");
    this.settings = this.loadSettings();
  }

  private loadSettings(): Settings {
    const result = readJsonSafeSync<Settings>(
      this.settingsPath,
      validateSettingsSchema,
      () => ({ ...DEFAULT_SETTINGS, disabledTools: [] }),
      { quarantineCorrupt: true }
    );
    if (result.recovered) {
      log.warning(
        `⚠️  Corrupt settings.json recovered to defaults (quarantined: ${result.quarantinedPath ?? "none"})`
      );
    }
    return result.value;
  }

  async saveSettings(newSettings: Partial<Settings>): Promise<void> {
    const nextProfile =
      newSettings.profile !== undefined && isAllowedProfile(newSettings.profile)
        ? newSettings.profile
        : this.settings.profile;

    const nextSettings: Settings = {
      profile: nextProfile,
      disabledTools: newSettings.disabledTools
        ? [...newSettings.disabledTools]
        : [...this.settings.disabledTools],
      ...(newSettings.customSettings !== undefined
        ? { customSettings: newSettings.customSettings }
        : this.settings.customSettings !== undefined
          ? { customSettings: this.settings.customSettings }
          : {}),
    };

    try {
      await atomicWriteFile(
        this.settingsPath,
        JSON.stringify(nextSettings, null, 2),
        { secret: false }
      );
      this.settings = nextSettings;
    } catch (error) {
      throw new Error(`Failed to save settings: ${error}`);
    }
  }

  getEffectiveSettings(): Settings {
    const envProfile = process.env.NOTEBOOKLM_PROFILE;
    const envDisabled = process.env.NOTEBOOKLM_DISABLED_TOOLS;

    const effectiveProfile: ProfileName = isAllowedProfile(envProfile)
      ? envProfile
      : this.settings.profile;

    let effectiveDisabled = [...this.settings.disabledTools];
    if (envDisabled) {
      const envDisabledList = envDisabled
        .split(",")
        .map((t) => t.trim())
        .filter((t) => t.length > 0);
      effectiveDisabled = [...new Set([...effectiveDisabled, ...envDisabledList])];
    }

    return {
      profile: effectiveProfile,
      disabledTools: effectiveDisabled,
      customSettings: this.settings.customSettings,
    };
  }

  filterTools(allTools: Tool[]): Tool[] {
    const { profile, disabledTools } = this.getEffectiveSettings();
    const allowedTools = PROFILES[profile];

    return allTools.filter((tool) => {
      if (!allowedTools.includes("*") && !allowedTools.includes(tool.name)) {
        return false;
      }
      if (disabledTools.includes(tool.name)) {
        return false;
      }
      return true;
    });
  }

  getSettingsPath(): string {
    return this.settingsPath;
  }

  getProfiles(): Record<ProfileName, string[]> {
    return {
      minimal: [...PROFILES.minimal],
      standard: [...PROFILES.standard],
      full: [...PROFILES.full],
    };
  }
}
