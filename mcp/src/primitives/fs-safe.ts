/**
 * Safe Filesystem & Path-Confinement Primitive (Layer 0)
 *
 * Sole owner of atomic persistence, secret-file permissions (0o600),
 * corrupt JSON recovery, and symlink-safe path confinement.
 */

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { SECURITY_LIMITS } from "../core/security-policy.js";

export interface AtomicWriteOptions {
  /** If true, enforces mode 0o600 on the written file and 0o700 on created parent dirs. */
  readonly secret?: boolean;
}

export interface ConfineOptions {
  /** Whether targetPath may resolve to the exact allowedRoot itself (default: false). */
  readonly allowEqual?: boolean;
  /** Whether targetPath may not yet exist on disk (default: false). */
  readonly allowNonExistent?: boolean;
}

export interface JsonReadResult<T> {
  readonly ok: boolean;
  readonly value: T;
  readonly recovered: boolean;
  readonly quarantinedPath?: string;
}

function isWithinRoot(resolvedTarget: string, resolvedRoot: string, allowEqual: boolean): boolean {
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (rel === "") {
    return allowEqual;
  }
  return !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * Canonicalize an allowed root directory via realpath (walking up if the root
 * itself does not yet exist). Symlinks at or above the trusted root (e.g.,
 * macOS /tmp -> /private/tmp or a user-configured symlinked export root) are
 * resolved rather than rejected.
 */
function resolveRootCanonicalSync(rootPath: string): string {
  const absRoot = path.resolve(rootPath);
  const trailingSegments: string[] = [];
  let cursor = absRoot;

  while (true) {
    try {
      const realBase = fs.realpathSync(cursor);
      return trailingSegments.length > 0
        ? path.join(realBase, ...trailingSegments.reverse())
        : realBase;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        const parent = path.dirname(cursor);
        if (parent === cursor) {
          throw new Error(`No existing ancestor directory for root: ${absRoot}`);
        }
        trailingSegments.push(path.basename(cursor));
        cursor = parent;
        continue;
      }
      throw err;
    }
  }
}

async function resolveRootCanonicalAsync(rootPath: string): Promise<string> {
  const absRoot = path.resolve(rootPath);
  const trailingSegments: string[] = [];
  let cursor = absRoot;

  while (true) {
    try {
      const realBase = await fsp.realpath(cursor);
      return trailingSegments.length > 0
        ? path.join(realBase, ...trailingSegments.reverse())
        : realBase;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        const parent = path.dirname(cursor);
        if (parent === cursor) {
          throw new Error(`No existing ancestor directory for root: ${absRoot}`);
        }
        trailingSegments.push(path.basename(cursor));
        cursor = parent;
        continue;
      }
      throw err;
    }
  }
}

function resolveRelativeSegmentsBeneathRoot(
  absTarget: string,
  absRoot: string,
  realRoot: string
): string[] | null {
  const relFromAbs = path.relative(absRoot, absTarget);
  if (relFromAbs === "" || (!relFromAbs.startsWith("..") && !path.isAbsolute(relFromAbs))) {
    return relFromAbs === "" ? [] : relFromAbs.split(path.sep).filter(Boolean);
  }
  const relFromReal = path.relative(realRoot, absTarget);
  if (relFromReal === "" || (!relFromReal.startsWith("..") && !path.isAbsolute(relFromReal))) {
    return relFromReal === "" ? [] : relFromReal.split(path.sep).filter(Boolean);
  }
  return null;
}

/**
 * Verify that targetPath does not traverse via symlinks or `..` outside allowedRoot.
 * Canonicalizes allowedRoot via realpath (supporting symlinked roots such as
 * /tmp -> /private/tmp) and walks every relative component strictly beneath the
 * resolved root with lstat, rejecting ALL symlinks inside the confined subtree.
 */
export function assertPathConfinedSync(
  targetPath: string,
  allowedRoot: string,
  options: ConfineOptions = {}
): string {
  const { allowEqual = false, allowNonExistent = false } = options;
  if (!targetPath || targetPath.includes("\0")) {
    throw new Error("Invalid path");
  }

  const absRoot = path.resolve(allowedRoot);
  const absTarget = path.resolve(targetPath);
  const realRoot = resolveRootCanonicalSync(absRoot);

  const segments = resolveRelativeSegmentsBeneathRoot(absTarget, absRoot, realRoot);
  if (segments === null) {
    throw new Error(`Path escapes allowed boundary: ${path.basename(targetPath)}`);
  }

  if (segments.length === 0) {
    if (!allowEqual) {
      throw new Error(`Path escapes allowed boundary: ${path.basename(targetPath)}`);
    }
    if (!allowNonExistent) {
      fs.statSync(realRoot);
    }
    return realRoot;
  }

  let current = realRoot;
  for (let i = 0; i < segments.length; i++) {
    current = path.join(current, segments[i]);
    try {
      const st = fs.lstatSync(current);
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing symlink path: ${current}`);
      }
      if (i < segments.length - 1 && !st.isDirectory()) {
        throw new Error(`Path component is not a directory: ${current}`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT" && allowNonExistent) {
        current = path.join(current, ...segments.slice(i + 1));
        break;
      }
      throw err;
    }
  }

  if (!isWithinRoot(current, realRoot, allowEqual)) {
    throw new Error(`Path escapes allowed boundary: ${path.basename(targetPath)}`);
  }

  return current;
}

/**
 * Async variant of assertPathConfinedSync.
 */
export async function assertPathConfined(
  targetPath: string,
  allowedRoot: string,
  options: ConfineOptions = {}
): Promise<string> {
  const { allowEqual = false, allowNonExistent = false } = options;
  if (!targetPath || targetPath.includes("\0")) {
    throw new Error("Invalid path");
  }

  const absRoot = path.resolve(allowedRoot);
  const absTarget = path.resolve(targetPath);
  const realRoot = await resolveRootCanonicalAsync(absRoot);

  const segments = resolveRelativeSegmentsBeneathRoot(absTarget, absRoot, realRoot);
  if (segments === null) {
    throw new Error(`Path escapes allowed boundary: ${path.basename(targetPath)}`);
  }

  if (segments.length === 0) {
    if (!allowEqual) {
      throw new Error(`Path escapes allowed boundary: ${path.basename(targetPath)}`);
    }
    if (!allowNonExistent) {
      await fsp.stat(realRoot);
    }
    return realRoot;
  }

  let current = realRoot;
  for (let i = 0; i < segments.length; i++) {
    current = path.join(current, segments[i]);
    try {
      const st = await fsp.lstat(current);
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing symlink path: ${current}`);
      }
      if (i < segments.length - 1 && !st.isDirectory()) {
        throw new Error(`Path component is not a directory: ${current}`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT" && allowNonExistent) {
        current = path.join(current, ...segments.slice(i + 1));
        break;
      }
      throw err;
    }
  }

  if (!isWithinRoot(current, realRoot, allowEqual)) {
    throw new Error(`Path escapes allowed boundary: ${path.basename(targetPath)}`);
  }

  return current;
}

/**
 * Resolve a user-supplied or default export path strictly inside exportRoot.
 * Rejects absolute paths outside exportRoot, `..` traversal, control characters, and symlinks.
 */
export function resolveConfinedExportPathSync(
  requestedPath: string | undefined,
  defaultFilename: string,
  exportRoot: string
): string {
  fs.mkdirSync(exportRoot, { recursive: true });
  const safeDefault = defaultFilename.replace(/[^a-zA-Z0-9._-]/g, "_");
  const candidate =
    requestedPath && requestedPath.trim().length > 0
      ? path.isAbsolute(requestedPath.trim())
        ? requestedPath.trim()
        : path.join(exportRoot, requestedPath.trim())
      : path.join(exportRoot, safeDefault);

  const confined = assertPathConfinedSync(candidate, exportRoot, {
    allowEqual: false,
    allowNonExistent: true,
  });

  const parentDir = path.dirname(confined);
  fs.mkdirSync(parentDir, { recursive: true });
  // Re-verify parent after creation
  assertPathConfinedSync(parentDir, exportRoot, {
    allowEqual: true,
    allowNonExistent: false,
  });
  return confined;
}

function tryFsyncDirSync(dirPath: string): void {
  let dirFd: number | null = null;
  try {
    dirFd = fs.openSync(dirPath, fs.constants.O_RDONLY);
    fs.fsyncSync(dirFd);
  } catch {
    // Some filesystems/OSes do not support fsync on directory fds
  } finally {
    if (dirFd !== null) {
      try {
        fs.closeSync(dirFd);
      } catch {
        // Ignore close error
      }
    }
  }
}

async function tryFsyncDir(dirPath: string): Promise<void> {
  let handle: fsp.FileHandle | null = null;
  try {
    handle = await fsp.open(dirPath, fs.constants.O_RDONLY);
    await handle.sync();
  } catch {
    // Some filesystems/OSes do not support fsync on directory handles
  } finally {
    if (handle !== null) {
      try {
        await handle.close();
      } catch {
        // Ignore close error
      }
    }
  }
}

/**
 * Atomic file write (sync): O_EXCL temp file + write + fsync + rename + parent dir fsync.
 * Secret files get strict 0o600 permissions; non-secret files respect process umask (0o666).
 */
export function atomicWriteFileSync(
  targetPath: string,
  data: string | Buffer,
  options: AtomicWriteOptions = {}
): void {
  const absTarget = path.resolve(targetPath);
  const parentDir = path.dirname(absTarget);

  if (options.secret) {
    fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 });
  } else {
    fs.mkdirSync(parentDir, { recursive: true });
  }

  // Reject writing over an existing symlink at the target path
  try {
    const existing = fs.lstatSync(absTarget);
    if (existing.isSymbolicLink()) {
      throw new Error(`Refusing atomic write onto symlink target: ${absTarget}`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }

  const nonce = crypto.randomBytes(8).toString("hex");
  const tempPath = path.join(parentDir, `.${path.basename(absTarget)}.${process.pid}.${nonce}.tmp`);
  const mode = options.secret ? 0o600 : 0o666;
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL;
  const buf = typeof data === "string" ? Buffer.from(data, "utf-8") : data;

  let fd: number | null = null;
  try {
    fd = fs.openSync(tempPath, flags, mode);
    let offset = 0;
    while (offset < buf.length) {
      offset += fs.writeSync(fd, buf, offset, buf.length - offset);
    }
    if (options.secret) {
      fs.fchmodSync(fd, 0o600);
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;

    fs.renameSync(tempPath, absTarget);
    tryFsyncDirSync(parentDir);
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error
      }
    }
    try {
      fs.unlinkSync(tempPath);
    } catch {
      // Ignore cleanup error
    }
    throw err;
  }
}

/**
 * Atomic file write (async): O_EXCL temp file + write + fsync + rename + parent dir fsync.
 */
export async function atomicWriteFile(
  targetPath: string,
  data: string | Buffer,
  options: AtomicWriteOptions = {}
): Promise<void> {
  const absTarget = path.resolve(targetPath);
  const parentDir = path.dirname(absTarget);

  if (options.secret) {
    await fsp.mkdir(parentDir, { recursive: true, mode: 0o700 });
  } else {
    await fsp.mkdir(parentDir, { recursive: true });
  }

  try {
    const existing = await fsp.lstat(absTarget);
    if (existing.isSymbolicLink()) {
      throw new Error(`Refusing atomic write onto symlink target: ${absTarget}`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }

  const nonce = crypto.randomBytes(8).toString("hex");
  const tempPath = path.join(parentDir, `.${path.basename(absTarget)}.${process.pid}.${nonce}.tmp`);
  const mode = options.secret ? 0o600 : 0o666;
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL;
  const buf = typeof data === "string" ? Buffer.from(data, "utf-8") : data;

  let handle: fsp.FileHandle | null = null;
  try {
    handle = await fsp.open(tempPath, flags, mode);
    await handle.writeFile(buf);
    if (options.secret) {
      await handle.chmod(0o600);
    }
    await handle.sync();
    await handle.close();
    handle = null;

    await fsp.rename(tempPath, absTarget);
    await tryFsyncDir(parentDir);
  } catch (err) {
    if (handle !== null) {
      try {
        await handle.close();
      } catch {
        // Ignore close error
      }
    }
    try {
      await fsp.unlink(tempPath);
    } catch {
      // Ignore cleanup error
    }
    throw err;
  }
}

/**
 * Read and validate JSON synchronously with corrupt-file quarantine recovery.
 * Uses lstatSync (not existsSync) so dangling leaf symlinks are detected and rejected.
 */
export function readJsonSafeSync<T>(
  filePath: string,
  validate: (raw: unknown) => T | null,
  fallback: () => T,
  options: { readonly quarantineCorrupt?: boolean; readonly maxBytes?: number } = {}
): JsonReadResult<T> {
  const { quarantineCorrupt = true, maxBytes = SECURITY_LIMITS.maxHttpResponseBytes } = options;
  const absPath = path.resolve(filePath);

  let origStat: fs.Stats | null = null;
  try {
    origStat = fs.lstatSync(absPath);
    if (origStat.isSymbolicLink() || !origStat.isFile() || origStat.size > maxBytes) {
      throw new Error("File is not a valid regular file within size limits");
    }
    const rawText = fs.readFileSync(absPath, "utf-8");
    const parsed: unknown = JSON.parse(rawText);
    const validated = validate(parsed);
    if (validated !== null) {
      return { ok: true, value: validated, recovered: false };
    }
    throw new Error("JSON failed schema validation");
  } catch (err) {
    if (origStat === null && (err as NodeJS.ErrnoException).code === "ENOENT") {
      return { ok: false, value: fallback(), recovered: false };
    }
    let quarantinedPath: string | undefined;
    if (quarantineCorrupt && origStat !== null && !origStat.isSymbolicLink() && origStat.isFile()) {
      try {
        const currentSt = fs.lstatSync(absPath);
        if (
          !currentSt.isSymbolicLink() &&
          currentSt.isFile() &&
          currentSt.dev === origStat.dev &&
          currentSt.ino === origStat.ino
        ) {
          const nonce = crypto.randomBytes(4).toString("hex");
          quarantinedPath = `${absPath}.corrupt.${Date.now()}.${nonce}`;
          fs.renameSync(absPath, quarantinedPath);
        }
      } catch {
        // Ignore quarantine failure
      }
    }
    return { ok: false, value: fallback(), recovered: true, quarantinedPath };
  }
}

/**
 * Read and validate JSON asynchronously with corrupt-file quarantine recovery
 * and (dev, ino) verification so a concurrent atomicWriteFile replacement is never quarantined.
 */
export async function readJsonSafe<T>(
  filePath: string,
  validate: (raw: unknown) => T | null,
  fallback: () => T,
  options: { readonly quarantineCorrupt?: boolean; readonly maxBytes?: number } = {}
): Promise<JsonReadResult<T>> {
  const { quarantineCorrupt = true, maxBytes = SECURITY_LIMITS.maxHttpResponseBytes } = options;
  const absPath = path.resolve(filePath);

  let origStat: fs.Stats | null = null;
  try {
    origStat = await fsp.lstat(absPath);
    if (origStat.isSymbolicLink() || !origStat.isFile() || origStat.size > maxBytes) {
      throw new Error("File is not a valid regular file within size limits");
    }
    const rawText = await fsp.readFile(absPath, "utf-8");
    const parsed: unknown = JSON.parse(rawText);
    const validated = validate(parsed);
    if (validated !== null) {
      return { ok: true, value: validated, recovered: false };
    }
    throw new Error("JSON failed schema validation");
  } catch (err) {
    if (origStat === null && (err as NodeJS.ErrnoException).code === "ENOENT") {
      return { ok: false, value: fallback(), recovered: false };
    }
    let quarantinedPath: string | undefined;
    if (quarantineCorrupt && origStat !== null && !origStat.isSymbolicLink() && origStat.isFile()) {
      try {
        const currentSt = await fsp.lstat(absPath);
        if (
          !currentSt.isSymbolicLink() &&
          currentSt.isFile() &&
          currentSt.dev === origStat.dev &&
          currentSt.ino === origStat.ino
        ) {
          const nonce = crypto.randomBytes(4).toString("hex");
          quarantinedPath = `${absPath}.corrupt.${Date.now()}.${nonce}`;
          await fsp.rename(absPath, quarantinedPath);
        }
      } catch {
        // Ignore quarantine failure
      }
    }
    return { ok: false, value: fallback(), recovered: true, quarantinedPath };
  }
}

/**
 * Safely compute directory size using lstat (never follows symlinks; prevents cycles/escapes).
 */
export async function safeDirectorySize(dirPath: string): Promise<number> {
  try {
    const st = await fsp.lstat(dirPath);
    if (st.isSymbolicLink()) {
      return 0;
    }
    if (!st.isDirectory()) {
      return st.size;
    }

    let total = 0;
    const entries = await fsp.readdir(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        continue;
      }
      const entryPath = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        total += await safeDirectorySize(entryPath);
      } else if (entry.isFile()) {
        try {
          const fileStat = await fsp.lstat(entryPath);
          total += fileStat.size;
        } catch {
          // Ignore vanished file
        }
      }
    }
    return total;
  } catch {
    return 0;
  }
}

/**
 * Safely remove a path strictly confined within allowedRoot, refusing symlinks.
 */
export async function safeRemoveConfined(
  targetPath: string,
  allowedRoot: string,
  options: { readonly allowEqual?: boolean } = {}
): Promise<boolean> {
  const { allowEqual = false } = options;
  let st: fs.Stats;
  try {
    st = await fsp.lstat(targetPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    throw err;
  }

  if (st.isSymbolicLink()) {
    throw new Error(`Refusing to delete symlink: ${targetPath}`);
  }

  const confined = await assertPathConfined(targetPath, allowedRoot, {
    allowEqual,
    allowNonExistent: false,
  });

  await fsp.rm(confined, { recursive: true, force: true });
  return true;
}

/**
 * Check whether path exists without following symlinks at the leaf.
 */
export async function pathExistsNoFollow(targetPath: string): Promise<boolean> {
  try {
    await fsp.lstat(targetPath);
    return true;
  } catch {
    return false;
  }
}
