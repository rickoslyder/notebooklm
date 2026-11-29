/**
 * NotebookLM Library Manager
 *
 * Manages a persistent library of NotebookLM notebooks using atomic writes,
 * schema validation, and corrupt-JSON recovery via primitives/fs-safe.ts.
 */

import path from "node:path";
import { CONFIG } from "../config.js";
import { log } from "../utils/logger.js";
import { atomicWriteFileSync, readJsonSafeSync } from "../primitives/fs-safe.js";
import { validateUrlForProfile } from "../core/security-policy.js";
import type {
  NotebookEntry,
  Library,
  AddNotebookInput,
  UpdateNotebookInput,
  LibraryStats,
} from "./types.js";

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isValidNotebookEntry(raw: unknown): raw is NotebookEntry {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;
  return (
    typeof obj.id === "string" &&
    obj.id.length > 0 &&
    typeof obj.url === "string" &&
    typeof obj.name === "string" &&
    typeof obj.description === "string" &&
    isStringArray(obj.topics) &&
    isStringArray(obj.content_types) &&
    isStringArray(obj.use_cases) &&
    typeof obj.added_at === "string" &&
    typeof obj.last_used === "string" &&
    typeof obj.use_count === "number" &&
    Number.isFinite(obj.use_count) &&
    (obj.tags === undefined || isStringArray(obj.tags))
  );
}

function validateLibrarySchema(raw: unknown): Library | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.notebooks)) return null;
  const validNotebooks = obj.notebooks.filter(isValidNotebookEntry);
  if (validNotebooks.length !== obj.notebooks.length) return null;

  const activeId =
    typeof obj.active_notebook_id === "string" &&
    validNotebooks.some((nb) => nb.id === obj.active_notebook_id)
      ? obj.active_notebook_id
      : validNotebooks.length > 0
        ? validNotebooks[0].id
        : null;

  return {
    notebooks: validNotebooks,
    active_notebook_id: activeId,
    last_modified:
      typeof obj.last_modified === "string"
        ? obj.last_modified
        : new Date().toISOString(),
    version: typeof obj.version === "string" ? obj.version : "1.0.0",
  };
}

export class NotebookLibrary {
  private libraryPath: string;
  private library: Library;

  constructor(libraryPath?: string) {
    this.libraryPath = libraryPath ?? path.join(CONFIG.dataDir, "library.json");
    this.library = this.loadLibrary();

    log.info("📚 NotebookLibrary initialized");
    log.info(`  Library path: ${this.libraryPath}`);
    log.info(`  Notebooks: ${this.library.notebooks.length}`);
    if (this.library.active_notebook_id) {
      log.info(`  Active: ${this.library.active_notebook_id}`);
    }
  }

  private loadLibrary(): Library {
    const readResult = readJsonSafeSync<Library>(
      this.libraryPath,
      validateLibrarySchema,
      () => this.createDefaultLibrary(),
      { quarantineCorrupt: true }
    );

    if (readResult.ok) {
      log.success(
        `  ✅ Loaded library with ${readResult.value.notebooks.length} notebooks`
      );
      return readResult.value;
    }

    if (readResult.recovered) {
      log.warning(
        `  ⚠️  Corrupt library.json quarantined to ${readResult.quarantinedPath ?? "(none)"}; rebuilding defaults`
      );
    } else {
      log.info("  🆕 Creating new library...");
    }

    this.saveLibrary(readResult.value);
    return readResult.value;
  }

  private createDefaultLibrary(): Library {
    const hasConfig =
      Boolean(CONFIG.notebookUrl) &&
      Boolean(CONFIG.notebookDescription) &&
      CONFIG.notebookDescription !==
        "General knowledge base - configure NOTEBOOK_DESCRIPTION to help Claude understand what's in this notebook";

    const notebooks: NotebookEntry[] = [];

    if (hasConfig) {
      const urlCheck = validateUrlForProfile(CONFIG.notebookUrl, "notebooklm");
      if (urlCheck.ok && urlCheck.normalizedUrl) {
        const id = this.generateId(CONFIG.notebookDescription, notebooks);
        notebooks.push({
          id,
          url: urlCheck.normalizedUrl,
          name: CONFIG.notebookDescription.substring(0, 50),
          description: CONFIG.notebookDescription,
          topics: [...CONFIG.notebookTopics],
          content_types: [...CONFIG.notebookContentTypes],
          use_cases: [...CONFIG.notebookUseCases],
          added_at: new Date().toISOString(),
          last_used: new Date().toISOString(),
          use_count: 0,
          tags: [],
        });
        log.success(`  ✅ Created default notebook: ${id}`);
      }
    }

    return {
      notebooks,
      active_notebook_id: notebooks.length > 0 ? notebooks[0].id : null,
      last_modified: new Date().toISOString(),
      version: "1.0.0",
    };
  }

  private saveLibrary(library: Library): void {
    try {
      const nextLibrary: Library = {
        ...library,
        last_modified: new Date().toISOString(),
      };
      const data = JSON.stringify(nextLibrary, null, 2);
      atomicWriteFileSync(this.libraryPath, data, { secret: false });
      this.library = nextLibrary;
      log.success(`  💾 Library saved (${nextLibrary.notebooks.length} notebooks)`);
    } catch (error) {
      log.error(`  ❌ Failed to save library: ${error}`);
      throw error;
    }
  }

  private generateId(name: string, existing: readonly NotebookEntry[] = this.library.notebooks): string {
    const slug = name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .substring(0, 30);

    const base = slug.length > 0 ? slug : "notebook";

    let id = base;
    let counter = 1;
    while (existing.some((n) => n.id === id)) {
      id = `${base}-${counter}`;
      counter++;
    }

    return id;
  }

  addNotebook(input: AddNotebookInput): NotebookEntry {
    log.info(`📝 Adding notebook: ${input.name}`);

    const urlCheck = validateUrlForProfile(input.url, "notebooklm");
    if (!urlCheck.ok || !urlCheck.normalizedUrl) {
      throw new Error(urlCheck.error || "Invalid NotebookLM URL");
    }

    const id = this.generateId(input.name);

    const notebook: NotebookEntry = {
      id,
      url: urlCheck.normalizedUrl,
      name: input.name,
      description: input.description,
      topics: [...input.topics],
      content_types: input.content_types
        ? [...input.content_types]
        : ["documentation", "examples"],
      use_cases: input.use_cases
        ? [...input.use_cases]
        : [
            `Learning about ${input.name}`,
            `Implementing features with ${input.name}`,
          ],
      added_at: new Date().toISOString(),
      last_used: new Date().toISOString(),
      use_count: 0,
      tags: input.tags ? [...input.tags] : [],
    };

    const nextNotebooks = [...this.library.notebooks, notebook];
    const updated: Library = {
      ...this.library,
      notebooks: nextNotebooks,
      active_notebook_id:
        nextNotebooks.length === 1 ? id : this.library.active_notebook_id,
    };

    this.saveLibrary(updated);
    log.success(`✅ Notebook added: ${id}`);

    return notebook;
  }

  listNotebooks(): NotebookEntry[] {
    return this.library.notebooks.map((n) => ({ ...n }));
  }

  getNotebook(id: string): NotebookEntry | null {
    const found = this.library.notebooks.find((n) => n.id === id);
    return found ? { ...found } : null;
  }

  getActiveNotebook(): NotebookEntry | null {
    if (!this.library.active_notebook_id) {
      return null;
    }
    return this.getNotebook(this.library.active_notebook_id);
  }

  selectNotebook(id: string): NotebookEntry {
    const notebookIndex = this.library.notebooks.findIndex((n) => n.id === id);
    if (notebookIndex === -1) {
      throw new Error(`Notebook not found: ${id}`);
    }

    log.info(`🎯 Selecting notebook: ${id}`);

    const nextNotebooks = [...this.library.notebooks];
    const updatedEntry: NotebookEntry = {
      ...nextNotebooks[notebookIndex],
      last_used: new Date().toISOString(),
    };
    nextNotebooks[notebookIndex] = updatedEntry;

    this.saveLibrary({
      ...this.library,
      active_notebook_id: id,
      notebooks: nextNotebooks,
    });
    log.success(`✅ Active notebook: ${id}`);

    return updatedEntry;
  }

  updateNotebook(input: UpdateNotebookInput): NotebookEntry {
    const index = this.library.notebooks.findIndex((n) => n.id === input.id);
    if (index === -1) {
      throw new Error(`Notebook not found: ${input.id}`);
    }

    let validatedUrl: string | undefined;
    if (input.url !== undefined) {
      const urlCheck = validateUrlForProfile(input.url, "notebooklm");
      if (!urlCheck.ok || !urlCheck.normalizedUrl) {
        throw new Error(urlCheck.error || "Invalid NotebookLM URL");
      }
      validatedUrl = urlCheck.normalizedUrl;
    }

    log.info(`📝 Updating notebook: ${input.id}`);

    const nextNotebooks = [...this.library.notebooks];
    const current = nextNotebooks[index];
    const updatedEntry: NotebookEntry = {
      ...current,
      ...(input.name !== undefined && { name: input.name }),
      ...(input.description !== undefined && { description: input.description }),
      ...(input.topics !== undefined && { topics: [...input.topics] }),
      ...(input.content_types !== undefined && {
        content_types: [...input.content_types],
      }),
      ...(input.use_cases !== undefined && { use_cases: [...input.use_cases] }),
      ...(input.tags !== undefined && { tags: [...input.tags] }),
      ...(validatedUrl !== undefined && { url: validatedUrl }),
    };
    nextNotebooks[index] = updatedEntry;

    this.saveLibrary({
      ...this.library,
      notebooks: nextNotebooks,
    });
    log.success(`✅ Notebook updated: ${input.id}`);

    return updatedEntry;
  }

  removeNotebook(id: string): boolean {
    if (!this.library.notebooks.some((n) => n.id === id)) {
      return false;
    }

    log.info(`🗑️  Removing notebook: ${id}`);

    const nextNotebooks = this.library.notebooks.filter((n) => n.id !== id);
    const nextActive =
      this.library.active_notebook_id === id
        ? nextNotebooks.length > 0
          ? nextNotebooks[0].id
          : null
        : this.library.active_notebook_id;

    this.saveLibrary({
      ...this.library,
      notebooks: nextNotebooks,
      active_notebook_id: nextActive,
    });
    log.success(`✅ Notebook removed: ${id}`);

    return true;
  }

  incrementUseCount(id: string): NotebookEntry | null {
    const notebookIndex = this.library.notebooks.findIndex((n) => n.id === id);
    if (notebookIndex === -1) {
      return null;
    }

    const nextNotebooks = [...this.library.notebooks];
    const notebook = nextNotebooks[notebookIndex];
    const updatedNotebook: NotebookEntry = {
      ...notebook,
      use_count: notebook.use_count + 1,
      last_used: new Date().toISOString(),
    };
    nextNotebooks[notebookIndex] = updatedNotebook;

    this.saveLibrary({
      ...this.library,
      notebooks: nextNotebooks,
    });

    return updatedNotebook;
  }

  getStats(): LibraryStats {
    const totalQueries = this.library.notebooks.reduce(
      (sum, n) => sum + n.use_count,
      0
    );

    const mostUsed = this.library.notebooks.reduce(
      (max, n) => (n.use_count > (max?.use_count ?? 0) ? n : max),
      null as NotebookEntry | null
    );

    return {
      total_notebooks: this.library.notebooks.length,
      active_notebook: this.library.active_notebook_id,
      most_used_notebook: mostUsed?.id ?? null,
      total_queries: totalQueries,
      last_modified: this.library.last_modified,
    };
  }

  searchNotebooks(query: string): NotebookEntry[] {
    const lowerQuery = query.toLowerCase();
    return this.library.notebooks
      .filter(
        (n) =>
          n.name.toLowerCase().includes(lowerQuery) ||
          n.description.toLowerCase().includes(lowerQuery) ||
          n.topics.some((t) => t.toLowerCase().includes(lowerQuery)) ||
          Boolean(n.tags?.some((t) => t.toLowerCase().includes(lowerQuery)))
      )
      .map((n) => ({ ...n }));
  }
}
