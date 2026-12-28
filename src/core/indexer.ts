/**
 * Documentation indexer: crawl, chunk, embed, and upsert into vector store.
 * Supports incremental indexing via mtime cache.
 */

import {
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { glob } from "glob";
import { chunkMarkdown, computeDocid } from "./chunker.js";
import { EmbedError, EmbedderUnavailableError, isFatalEmbedKind } from "./embedder.js";
import {
  EXT_REF_SCHEME,
  extKey,
  extRootPrefix,
  isValidRootName,
  parseExtKey,
  rootNamesOfKeys,
} from "./extraRoots.js";
import {
  canonicalRoot,
  isSymlinkOrEscapes,
  PathTraversalError,
  resolveSafePath,
  resolveWithinBase,
} from "./safePath.js";
import type {
  CompactStats,
  EmbedFailureKind,
  EmbedIdentity,
  IndexerConfig,
  IndexMeta,
  IndexStats,
  IndexStatus,
  PathContext,
  ReindexLockInfo,
} from "./types.js";
import { COMPACT_VERSION_THRESHOLD } from "./vectorstore.js";
import type { LanceVectorStore, VectorRecord } from "./vectorstore.js";

/**
 * Layout version of the on-disk index. Bump when the LanceDB table schema or
 * the meaning of index-meta.json changes; every older index is then rebuilt
 * once on its next reindex.
 *
 * 1: no metadata file, `file` column only.
 * 2: index-meta.json + `fileHash` column (delete-by-hash).
 */
export const INDEX_SCHEMA_VERSION = 2;

/**
 * Read a file and its mtime through one descriptor, so both describe the same
 * file even if the path is replaced meanwhile. The mtime is taken before the
 * read: a write in between leaves an mtime that is too old, never too new, and
 * the next run then indexes the file again.
 */
function readFileWithMtime(filePath: string): { mtime: string; content: string } {
  const fd = openSync(filePath, "r");
  try {
    const mtime = String(fstatSync(fd).mtimeMs);
    return { mtime, content: readFileSync(fd, "utf8") };
  } finally {
    closeSync(fd);
  }
}

/** Per-file entry in the mtime cache. Supports both old (string) and new (object) formats. */
interface MtimeCacheEntry {
  mtime: string;
  docid: string;
}

interface MtimeCache {
  [relPath: string]: string | MtimeCacheEntry;
}

/** Let pending I/O and timers run; one macrotask turn. */
function yieldToEventLoop(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

/** Normalize a cache entry to the new object format. */
function normalizeCacheEntry(entry: string | MtimeCacheEntry): MtimeCacheEntry {
  if (typeof entry === "string") {
    return { mtime: entry, docid: "" };
  }
  return entry;
}

/**
 * Thrown when reindex() finds another reindex holding the index lock.
 *
 * Three writers can share one index directory — the extension's file watcher,
 * a CLI `reindex`, an MCP `reindex_docs` — and two of them interleaving
 * deletes, upserts and cache writes leaves duplicated or missing chunks.
 * The message is complete on its own so CLI and MCP callers can surface it
 * verbatim.
 */
export class ReindexInProgressError extends Error {
  readonly pid: number;
  readonly startedAt: string;

  constructor(pid: number, startedAt: string) {
    super(
      `Another reindex is already running (pid ${pid}, started ${startedAt}). ` +
        `Wait for it to finish and try again.`,
    );
    this.name = "ReindexInProgressError";
    this.pid = pid;
    this.startedAt = startedAt;
  }
}

/** Options for `Indexer.reindex` beyond `force` and progress reporting. */
export interface ReindexOptions {
  /**
   * External roots whose entries this run removes from the index. The only
   * way a process that does not own the root configuration (MCP server, CLI)
   * removes a root: entries under a root it was not configured with are kept
   * otherwise. A name that is configured for this run is refused.
   */
  dropRoots?: string[];
}

/**
 * Env vars that hand a reader process the roots the writer indexed. Named in
 * every message about unconfigured roots so the fix is one read away.
 */
export const UNCONFIGURED_ROOT_FIX =
  "set DOC_SEARCH_EXTRA_ROOTS in the server's env (the extension's Generate .mcp.json " +
  "command writes it), or DOC_SEARCH_TRUST_WORKSPACE_SETTINGS=1 for a workspace whose " +
  ".vscode/settings.json you wrote yourself";

/** Contents of reindex.lock. */
interface LockHolder {
  pid: number;
  startedAt: string;
}

/**
 * How often a running reindex touches its lock file. The lock's mtime is
 * its heartbeat: a holder that stops touching it — killed, hung, or a pid
 * that has since been recycled by an unrelated process — is stale once the
 * heartbeat is older than `LOCK_STALE_AFTER_MS`.
 */
export const LOCK_HEARTBEAT_MS = 30_000;
/**
 * A lock whose heartbeat is older than this is stale even if its pid is
 * alive (pid reuse). Generous on purpose: the cost of a false "stale" is two
 * writers interleaving on one index, the very thing the lock prevents.
 */
export const LOCK_STALE_AFTER_MS = 10 * 60_000;

function inspectLock(lockPath: string, now = Date.now()): ReindexLockInfo | null {
  let heartbeatAt: Date;
  try {
    heartbeatAt = new Date(statSync(lockPath).mtimeMs);
  } catch {
    return null;
  }
  const holder = readLockHolder(lockPath);
  if (!holder) {
    return { pid: 0, startedAt: "unknown", heartbeatAt, stale: true, staleReason: "unreadable" };
  }
  if (!isProcessAlive(holder.pid)) {
    return { ...holder, heartbeatAt, stale: true, staleReason: "holder-dead" };
  }
  if (now - heartbeatAt.getTime() > LOCK_STALE_AFTER_MS) {
    return { ...holder, heartbeatAt, stale: true, staleReason: "heartbeat-expired" };
  }
  return { ...holder, heartbeatAt, stale: false };
}

function readLockHolder(lockPath: string): LockHolder | null {
  try {
    const parsed = JSON.parse(readFileSync(lockPath, "utf8")) as Partial<LockHolder>;
    if (typeof parsed.pid !== "number" || !Number.isInteger(parsed.pid) || parsed.pid <= 0) {
      return null;
    }
    return { pid: parsed.pid, startedAt: String(parsed.startedAt ?? "unknown") };
  } catch {
    return null;
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process exists but belongs to another user — still alive.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

// ---------------------------------------------------------------------------
// Path-context entries (sec 2.3: bounded, sanitized, dated)
// ---------------------------------------------------------------------------

/** Longest context text accepted by `setContext`, after sanitizing. */
export const MAX_CONTEXT_TEXT_CHARS = 200;
/** Most context entries one index may hold. */
export const MAX_CONTEXT_ENTRIES = 100;
/** Longest path prefix accepted as a context key. */
export const MAX_CONTEXT_PREFIX_CHARS = 1024;

/** A stored context entry: the sanitized text and when it was last written. */
export interface ContextEntry {
  text: string;
  updatedAt: string;
}

/** On-disk / in-memory shape of `context.json`. */
type ContextEntries = Record<string, ContextEntry>;

/** Thrown by `setContext` when the prefix or text violates a cap or rule. */
export class ContextValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ContextValidationError";
  }
}

/**
 * Write JSON via a temp file + rename so a reader never sees a half-written
 * file and a crash mid-write leaves the previous version intact.
 */
function writeJsonAtomic(filePath: string, data: unknown): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(data, null, 2));
  renameSync(tmpPath, filePath);
}

/** The metadata this run would write, before the vector dimension is known. */
type ExpectedMeta = Omit<IndexMeta, "dim" | "createdAt"> & { dim?: number };

/**
 * Explain why the on-disk index cannot be incrementally updated by a run
 * with `expected` settings, or null when it can.
 *
 * A missing metadata file on a non-empty index is a schema-1 index: its
 * `file`-only table cannot be deleted from by hash, so it is rebuilt too.
 * The dimension is only compared when the provider knows it up front; a
 * provider that learns it on the first embed is checked then (see reindex).
 */
function describeMetaMismatch(
  onDisk: IndexMeta | null,
  expected: ExpectedMeta,
  indexNonEmpty: boolean,
): string | null {
  if (!onDisk) {
    return indexNonEmpty
      ? `index predates metadata (schema v1); rebuilding as schema v${expected.schemaVersion}`
      : null;
  }
  const diffs: string[] = [];
  if (onDisk.schemaVersion !== expected.schemaVersion) {
    diffs.push(`schema v${onDisk.schemaVersion} → v${expected.schemaVersion}`);
  }
  if (onDisk.provider !== expected.provider) {
    diffs.push(`provider ${onDisk.provider} → ${expected.provider}`);
  }
  if (onDisk.model !== expected.model) {
    diffs.push(`model ${onDisk.model} → ${expected.model}`);
  }
  if (expected.dim !== undefined && onDisk.dim !== expected.dim) {
    diffs.push(`vector dimension ${onDisk.dim} → ${expected.dim}`);
  }
  if (onDisk.maxChunkChars !== expected.maxChunkChars) {
    diffs.push(`maxChunkChars ${onDisk.maxChunkChars} → ${expected.maxChunkChars}`);
  }
  if (onDisk.headingDepth !== expected.headingDepth) {
    diffs.push(`headingDepth ${onDisk.headingDepth} → ${expected.headingDepth}`);
  }
  return diffs.length > 0 ? diffs.join(", ") : null;
}

/**
 * Make caller-supplied context text safe to prepend to every excerpt:
 * line breaks and tabs become single spaces; remaining control (Cc) and
 * format (Cf — bidi overrides, zero-width) characters are dropped; `[`/`]`
 * become `(`/`)` so the text cannot close or forge a `[Context: ...]`
 * marker; runs of whitespace collapse; result is trimmed.
 */
export function sanitizeContextText(raw: string): string {
  return raw
    .replace(/[\r\n\t\v\f]+/g, " ")
    .replace(/[\p{Cc}\p{Cf}]/gu, "")
    .replace(/\[/g, "(")
    .replace(/\]/g, ")")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Coerce one raw `context.json` value into a `ContextEntry`. Legacy files
 * hold bare strings; those get an empty `updatedAt`. Anything else is
 * dropped. Text is re-sanitized and hard-capped so a hand-edited or
 * pre-cap file cannot smuggle an unbounded entry past `setContext`.
 */
function normalizeContextEntry(value: unknown): ContextEntry | null {
  let text: unknown;
  let updatedAt = "";
  if (typeof value === "string") {
    text = value;
  } else if (value && typeof value === "object") {
    text = (value as { text?: unknown }).text;
    const at = (value as { updatedAt?: unknown }).updatedAt;
    if (typeof at === "string") updatedAt = at;
  }
  if (typeof text !== "string") return null;
  const sanitized = sanitizeContextText(text).slice(0, MAX_CONTEXT_TEXT_CHARS);
  if (!sanitized) return null;
  return { text: sanitized, updatedAt };
}

/**
 * Canonical form of a context prefix: POSIX slashes, no trailing slash, so
 * `doc/`, `doc\\` and `doc` name the same subtree. The empty string (root)
 * is left alone; validation of absolute / `..` prefixes happens in
 * `setContext` on the caller's spelling.
 */
export function normalizeContextPrefix(prefix: string): string {
  return prefix.replace(/\\/g, "/").replace(/\/+$/, "");
}

export class Indexer {
  private config: IndexerConfig;
  private store: LanceVectorStore;
  private _contextCache: ContextEntries | null = null;

  /**
   * Consecutive per-file embed failures tolerated before abandoning the run.
   * Non-fatal errors can be genuinely file-specific, so allow a few; a longer
   * streak means the provider itself is broken.
   */
  private static readonly MAX_CONSECUTIVE_EMBED_FAILURES = 3;

  /** Below this many files to index, skip the preflight probe (see reindex). */
  private static readonly MIN_FILES_FOR_PREFLIGHT = 5;
  /** Unchanged files stat'ed between event-loop yields (processed files always yield). */
  private static readonly SKIP_YIELD_EVERY = 200;
  /** Persist the mtime cache after this many indexed files (crash resumability). */
  private static readonly CACHE_CHECKPOINT_FILES = 25;

  constructor(config: IndexerConfig, store: LanceVectorStore) {
    // Normalize: callers constructing a config by hand may omit extraRoots.
    this.config = { ...config, extraRoots: config.extraRoots ?? [] };
    this.store = store;
  }

  /** Returns the absolute workspace root path. */
  getWorkspaceRoot(): string {
    return this.config.workspaceRoot;
  }

  /**
   * Map an absolute file path back to its index key: an `ext://<name>/<rel>`
   * key when the path lives under a configured external root, otherwise the
   * workspace-relative path. Used for display in tool responses.
   */
  keyForAbsPath(absPath: string): string {
    const abs = path.resolve(absPath);
    for (const root of this.config.extraRoots) {
      const base = path.resolve(root.path);
      const baseWithSep = base.endsWith(path.sep) ? base : base + path.sep;
      if (abs.startsWith(baseWithSep)) {
        return extKey(root.name, path.relative(base, abs));
      }
    }
    return path.relative(this.config.workspaceRoot, abs).replace(/\\/g, "/");
  }

  /**
   * The configured root directory that contains `absPath`: the matching
   * external root's path, else the workspace root. Callers that read file
   * content pass this to `assertRealpathWithin` so a symlink under the root
   * cannot lead the read outside it.
   */
  rootForAbsPath(absPath: string): string {
    const abs = path.resolve(absPath);
    for (const root of this.config.extraRoots) {
      // resolveExtKey hands back canonical paths, so match the canonical root
      // as well as the configured spelling (a root under /tmp, ~/repos, ...
      // is routinely a symlink).
      const bases = [path.resolve(root.path)];
      try {
        bases.push(realpathSync(root.path));
      } catch {
        // Missing root: the configured spelling is the only form to match.
      }
      for (const base of bases) {
        const baseWithSep = base.endsWith(path.sep) ? base : base + path.sep;
        if (abs === base || abs.startsWith(baseWithSep)) {
          return root.path;
        }
      }
    }
    return this.config.workspaceRoot;
  }

  /**
   * Enumerate every file the index should contain, as { absPath, key } pairs:
   * workspace files keyed by workspace-relative path, external-root files
   * keyed as `ext://<name>/<rel>`.
   *
   * A configured root whose directory is missing (unmounted disk, not yet
   * cloned) is skipped for scanning AND excluded from pruning — its existing
   * index entries survive until the root reappears or is unconfigured.
   */
  private async scanFiles(): Promise<{
    entries: Array<{ absPath: string; key: string }>;
    missingRootPrefixes: string[];
  }> {
    const entries: Array<{ absPath: string; key: string }> = [];

    // Symlink containment (sec 2.3): glob follows one level of symlinked
    // directories even with `follow: false`, and a committed link can point
    // anywhere on the machine. Every match is checked with lstat (drop links
    // outright) and realpath (drop files under a link that leaves the root).
    // The root is canonicalized once per scan; a root that cannot be
    // canonicalized yields no files (fail closed).
    let realWorkspace: string | null;
    try {
      realWorkspace = canonicalRoot(this.config.workspaceRoot);
    } catch {
      realWorkspace = null;
    }

    const mdFiles = realWorkspace
      ? await glob(this.config.docGlob, {
          cwd: this.config.workspaceRoot,
          absolute: true,
          ignore: ["**/node_modules/**"],
          nodir: true,
          follow: false,
        })
      : [];
    mdFiles.sort();
    for (const filePath of mdFiles) {
      const rel = path.relative(this.config.workspaceRoot, filePath).replace(/\\/g, "/");
      // Path traversal validation
      if (rel.startsWith("..") || path.isAbsolute(rel)) {
        console.warn(`Path traversal blocked: ${filePath} is outside workspace`);
        continue;
      }
      if (isSymlinkOrEscapes(realWorkspace as string, filePath)) {
        console.warn(`Symlink skipped: ${rel} is a link or resolves outside the workspace`);
        continue;
      }
      entries.push({ absPath: filePath, key: rel });
    }

    const missingRootPrefixes: string[] = [];
    for (const root of this.config.extraRoots) {
      let realRoot: string;
      try {
        realRoot = canonicalRoot(root.path);
      } catch {
        missingRootPrefixes.push(`${EXT_REF_SCHEME}${root.name}/`);
        console.warn(
          `Extra root "${root.name}" not found on disk; keeping its existing index entries`,
        );
        continue;
      }
      const rootFiles = await glob(root.glob, {
        cwd: root.path,
        absolute: true,
        ignore: ["**/node_modules/**"],
        nodir: true,
        follow: false,
      });
      rootFiles.sort();
      for (const filePath of rootFiles) {
        const rel = path.relative(root.path, filePath).replace(/\\/g, "/");
        if (rel.startsWith("..") || path.isAbsolute(rel)) continue;
        if (isSymlinkOrEscapes(realRoot, filePath)) {
          console.warn(
            `Symlink skipped: ${extKey(root.name, rel)} is a link or resolves outside its root`,
          );
          continue;
        }
        entries.push({ absPath: filePath, key: extKey(root.name, rel) });
      }
    }

    return { entries, missingRootPrefixes };
  }

  /**
   * Crawl doc files, embed changed files, upsert into vector store.
   * Returns stats: { indexed, skipped, totalChunks, durationMs, pruned }
   *
   * Holds `<indexDir>/reindex.lock` for the whole run (compaction included);
   * a concurrent reindex from another process throws ReindexInProgressError.
   *
   * Throws EmbedderUnavailableError when the embedding provider is unusable —
   * either at preflight or after repeated failures mid-run.
   *
   * External roots: entries under a root this run is not configured with are
   * kept and reported in `unconfiguredRoots` (with a warning), unless the
   * root is named in `options.dropRoots` or this process owns the root
   * configuration (`IndexerConfig.ownsRootConfig`). A reader that was simply
   * not given the writer's roots must never prune what it cannot see.
   *
   * @param force - Re-index all files even if unchanged
   * @param onProgress - Optional callback invoked after each file is processed.
   *   Receives (processedCount, totalToProcess, currentFile, phase) where
   *   phase is "scanning" before the loop starts, "loading" while the provider
   *   is being probed, "indexing" after a file is stored, or "failed" after a
   *   file could not be embedded.
   */
  async reindex(
    force = false,
    onProgress?: (
      processed: number,
      total: number,
      file: string,
      phase: "scanning" | "loading" | "indexing" | "failed",
    ) => void,
    options: ReindexOptions = {},
  ): Promise<IndexStats> {
    const dropRoots = this.validateDropRoots(options.dropRoots ?? []);
    const releaseLock = this.acquireReindexLock();
    try {
      return await this.reindexLocked(force, onProgress, dropRoots);
    } finally {
      releaseLock();
    }
  }

  private async reindexLocked(
    force: boolean,
    onProgress?: (
      processed: number,
      total: number,
      file: string,
      phase: "scanning" | "loading" | "indexing" | "failed",
    ) => void,
    dropRoots: string[] = [],
  ): Promise<IndexStats> {
    const t0 = Date.now();
    // Always load real cache for prune sweep; force only clears the embed decision
    let cache: MtimeCache = this.loadMtimeCache();
    let newCache: MtimeCache = {};

    onProgress?.(0, 0, "", "scanning");

    const { entries, missingRootPrefixes } = await this.scanFiles();

    // External roots the index holds entries for but this run was not
    // configured with. Kept unless dropped explicitly (or by the owner of the
    // root configuration): a reader started without the writer's roots would
    // otherwise delete every ext:// entry it cannot see.
    const { kept: keptRoots, dropped: droppedRoots } = this.partitionUnconfiguredRoots(
      Object.keys(cache),
      dropRoots,
    );
    if (keptRoots.length > 0) {
      console.warn(
        `Keeping index entries of external root(s) not configured for this process: ` +
          `${keptRoots.join(", ")}. To read and refresh them from this process, ${UNCONFIGURED_ROOT_FIX}. ` +
          `To remove them, reindex with --drop-root <name>.`,
      );
    }
    const keptPrefixes = keptRoots.map(extRootPrefix);
    const droppedPrefixes = droppedRoots.map(extRootPrefix);

    // Index metadata: vectors from a different model, or chunks cut with
    // different settings, cannot be mixed into the existing table. Decide up
    // front whether this run patches the index or replaces it.
    const identity = this.config.embedProvider.identity?.();
    const expectedMeta = this.expectedMeta(identity);
    const onDiskMeta = this.loadIndexMeta();
    let rebuiltReason: string | undefined;
    let staleKeys: string[] = [];

    // Drop everything: table, mtime cache, prune list. Every file is then
    // re-embedded, which is the only way the index and the cache stay in step
    // — merging the old cache back in is exactly what used to lose files.
    //
    // The empty cache goes to disk right away. If this run is killed before
    // it finishes, the next one must see "nothing indexed yet" — with the old
    // cache still on disk it would take the incremental path, skip every
    // file whose mtime it recognises, and leave a table holding a fraction of
    // the corpus while claiming to be complete.
    const beginRebuild = async (reason: string): Promise<void> => {
      rebuiltReason = reason;
      console.warn(`Rebuilding index: ${reason}`);
      if (keptRoots.length > 0) {
        console.warn(
          `Rebuilding discards the entries of external root(s) ${keptRoots.join(", ")}, ` +
            `which this process was not configured with; a reindex by a process that is ` +
            `configured with them restores them`,
        );
      }
      await this.store.dropTable();
      cache = {};
      newCache = {};
      staleKeys = [];
      this.saveMtimeCache({});
    };

    const mismatch = describeMetaMismatch(onDiskMeta, expectedMeta, (await this.store.count()) > 0);
    if (mismatch) {
      await beginRebuild(mismatch);
    } else {
      // Prune: remove vector store entries for files no longer on disk / in glob.
      // Keys under a currently-missing external root, and under a root this
      // run was not configured with (see above), are kept, not pruned.
      // Explicitly dropped roots are removed even when their directory is
      // missing.
      const currentSet = new Set(entries.map((e) => e.key));
      const protectedPrefixes = [...missingRootPrefixes, ...keptPrefixes];
      staleKeys = Object.keys(cache).filter(
        (rel) =>
          droppedPrefixes.some((p) => rel.startsWith(p)) ||
          (!currentSet.has(rel) && !protectedPrefixes.some((p) => rel.startsWith(p))),
      );
      for (const rel of staleKeys) {
        try {
          await this.store.deleteByFile(rel);
        } catch (err) {
          console.warn(
            `Prune: failed to delete chunks for ${rel}: ${err instanceof Error ? err.message : err}`,
          );
        }
      }
    }

    // Files that actually need indexing (skipped ones don't count for progress)
    const needsIndexing = ({ absPath, key }: { absPath: string; key: string }): boolean => {
      const entry = cache[key];
      const mtime = entry ? normalizeCacheEntry(entry).mtime : undefined;
      return mtime !== String(statSync(absPath).mtimeMs);
    };
    let toIndex = force || rebuiltReason !== undefined ? entries : entries.filter(needsIndexing);

    let indexed = 0;
    let skipped = 0;
    let failedFiles = 0;
    let totalChunks = 0;
    let firstEmbed = true;
    let firstError: string | undefined;
    let consecutiveFailures = 0;
    let metaWritten = false;

    // Persist whatever has been indexed so far. Called on the normal path and
    // before an abort: the successful files' vectors are already in the store,
    // so dropping their cache entries would force a pointless re-embed.
    const persistCache = (): MtimeCache => {
      const staleSet = new Set(staleKeys);
      const mergedCache: MtimeCache = {};
      for (const [k, v] of Object.entries(cache)) {
        if (!staleSet.has(k)) mergedCache[k] = v;
      }
      for (const [k, v] of Object.entries(newCache)) {
        mergedCache[k] = v;
      }
      this.saveMtimeCache(mergedCache);
      return mergedCache;
    };

    const abort = (message: string, kind: EmbedFailureKind, hint?: string): never => {
      persistCache();
      throw new EmbedderUnavailableError(message, kind, { hint, indexed });
    };

    const reportFailure = (rel: string, what: string, err: unknown): void => {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`Warning: ${what} for ${rel}: ${msg}`);
      if (firstError === undefined) firstError = msg;
      failedFiles++;
      // Report the failure so callers keep showing progress. Without this the
      // UI stays frozen on whatever phase preceded it while the run grinds on.
      onProgress?.(indexed, toIndex.length, rel, "failed");
    };

    // Preflight: a broken provider fails every file identically, so probe once
    // here rather than rediscovering it one timeout at a time across the corpus.
    //
    // Skipped for very small runs. The probe costs a round trip (and, on a paid
    // provider, a request) and its whole value is avoiding N failures on a large
    // corpus — with a handful of files the first real embed surfaces the problem
    // just as fast. This keeps save-triggered incremental reindexes cheap.
    if (
      toIndex.length >= Indexer.MIN_FILES_FOR_PREFLIGHT &&
      this.config.embedProvider.healthCheck
    ) {
      onProgress?.(0, toIndex.length, "", "loading");
      firstEmbed = false;
      const health = await this.config.embedProvider.healthCheck();
      if (!health.ok) {
        abort(
          health.detail ?? "The embedding provider is not available.",
          health.kind ?? "unknown",
          health.hint,
        );
      }
    }

    // Index-based loop so a rebuild discovered mid-run (see the dimension
    // check below) can restart from the first file.
    //
    // The loop hands the event loop back once per processed file, and once per
    // SKIP_YIELD_EVERY unchanged files, so a long run cannot hold the thread
    // for the whole scan. That matters most inside the VS Code extension host,
    // where the indexer shares a thread with every other extension (#117).
    let skippedSinceYield = 0;
    for (let i = 0; i < entries.length; i++) {
      const { absPath: filePath, key: rel } = entries[i];
      const seenMtime = String(statSync(filePath).mtimeMs);
      const existingEntry = cache[rel] ? normalizeCacheEntry(cache[rel]) : undefined;

      if (!force && rebuiltReason === undefined && existingEntry?.mtime === seenMtime) {
        skipped++;
        newCache[rel] = existingEntry;
        if (++skippedSinceYield >= Indexer.SKIP_YIELD_EVERY) {
          skippedSinceYield = 0;
          await yieldToEventLoop();
        }
        continue;
      }

      await yieldToEventLoop();

      // One read for chunks, docid and recorded mtime: a file saved while it is
      // being indexed can then never leave old chunks under the new mtime.
      const { mtime, content: fileContent } = readFileWithMtime(filePath);

      const chunks = chunkMarkdown(
        filePath,
        this.config.workspaceRoot,
        this.config.maxChunkChars,
        this.config.headingDepth,
        rel,
        fileContent,
      );

      const docid = computeDocid(fileContent);

      if (chunks.length === 0) {
        newCache[rel] = { mtime, docid };
        continue;
      }

      // Delete old chunks for this file (fixes stale chunk accumulation). A
      // failed delete means the new chunks would duplicate the old ones, so
      // the file counts as failed and keeps its old cache entry out.
      try {
        await this.store.deleteByFile(rel);
      } catch (err) {
        reportFailure(rel, "could not replace stale chunks", err);
        continue;
      }

      // Batch embed all chunks
      const texts = chunks.map((c) => c.text);
      let embeddings: number[][];
      try {
        if (firstEmbed) {
          onProgress?.(0, toIndex.length, rel, "loading");
          firstEmbed = false;
        }
        embeddings = await this.config.embedProvider.embed(texts, "search_document: ");
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        reportFailure(rel, "embedding failed", err);
        consecutiveFailures++;

        if (err instanceof EmbedError && isFatalEmbedKind(err.kind)) {
          abort(`${rel}: ${msg}`, err.kind, err.hint);
        }
        if (consecutiveFailures >= Indexer.MAX_CONSECUTIVE_EMBED_FAILURES) {
          abort(
            `Embedding failed for ${consecutiveFailures} files in a row; last error — ${rel}: ${msg}`,
            err instanceof EmbedError ? err.kind : "unknown",
            err instanceof EmbedError ? err.hint : undefined,
          );
        }
        continue;
      }
      consecutiveFailures = 0;
      const dim = embeddings[0].length;

      // A provider that only learns its dimension by embedding (Ollama) is
      // checked here, at the first embed, and the run restarts as a rebuild if
      // it differs from what the index holds. Nothing has been upserted yet.
      if (!metaWritten) {
        if (rebuiltReason === undefined && onDiskMeta && onDiskMeta.dim !== dim) {
          await beginRebuild(`vector dimension ${onDiskMeta.dim} → ${dim}`);
          toIndex = entries;
          indexed = 0;
          skipped = 0;
          failedFiles = 0;
          totalChunks = 0;
          firstError = undefined;
          i = -1;
          continue;
        }
        if (onDiskMeta === null || rebuiltReason !== undefined) {
          this.saveIndexMeta({ ...expectedMeta, dim, createdAt: new Date().toISOString() });
        }
        metaWritten = true;
      }

      // Ensure table exists with the correct vector dimension
      await this.store.ensureTable(dim);

      const records: VectorRecord[] = chunks.map((c, j) => ({
        id: c.id,
        vector: embeddings[j],
        file: c.file,
        heading: c.heading,
        lineStart: c.lineStart,
        text: c.text,
        docid,
      }));

      await this.store.upsert(records);
      newCache[rel] = { mtime, docid };
      indexed++;
      totalChunks += chunks.length;
      onProgress?.(indexed, toIndex.length, rel, "indexing");

      // Checkpoint so a killed run resumes where it stopped: the vectors
      // above are already committed, and a later run skips every file the
      // cache vouches for. Stale keys were deleted before the loop, so
      // dropping them from the cache is right at any point.
      if (indexed % Indexer.CACHE_CHECKPOINT_FILES === 0) {
        persistCache();
      }
    }

    // Merge new cache with unchanged entries from old cache, excluding pruned keys
    const finalCache = persistCache();
    this.recordRootNames(finalCache);
    // A rebuild dropped the kept roots' entries along with everything else.
    const unconfiguredRoots = rebuiltReason === undefined ? keptRoots : [];

    // Full-text index: rebuild after any run that wrote or pruned rows (stale
    // postings from the delete-before-add above would otherwise break queries;
    // see LanceVectorStore.ensureFtsIndex), and build it once on an index that
    // predates full-text search. Must precede compaction: optimize() rejects
    // unindexed rows carrying new tokens. Failure is not fatal — search falls
    // back to vector-only until the next reindex.
    try {
      await this.store.ensureFtsIndex(indexed > 0 || staleKeys.length > 0);
    } catch (err) {
      console.warn(`Full-text index: failed: ${err instanceof Error ? err.message : err}`);
    }

    // Every write above left a table version behind; reclaim them once enough
    // have piled up. Checked regardless of whether this run wrote anything so
    // a backlog from before compaction existed is cleared on the next run.
    let compacted: CompactStats | undefined;
    if (this.store.retainedVersions() >= COMPACT_VERSION_THRESHOLD) {
      try {
        compacted = (await this.store.compact()) ?? undefined;
      } catch (err) {
        console.warn(`Compact: failed: ${err instanceof Error ? err.message : err}`);
      }
    }

    return {
      indexed,
      skipped,
      failedFiles,
      totalChunks,
      durationMs: Date.now() - t0,
      pruned: staleKeys.length,
      firstError,
      compacted,
      rebuiltReason,
      ...(unconfiguredRoots.length > 0 ? { unconfiguredRoots } : {}),
      ...(droppedRoots.length > 0 ? { droppedRoots } : {}),
    };
  }

  /**
   * Check `dropRoots` before the run takes the lock: every name must be a
   * well-formed root name (a name containing `/` would match a sub-tree of
   * another root's keys), and none may be configured for this run — its
   * files would be scanned and re-indexed in the same breath.
   */
  private validateDropRoots(dropRoots: string[]): string[] {
    const configured = new Set(this.config.extraRoots.map((r) => r.name));
    for (const name of dropRoots) {
      if (!isValidRootName(name)) {
        throw new Error(`Cannot drop external root ${JSON.stringify(name)}: not a valid root name`);
      }
      if (configured.has(name)) {
        throw new Error(
          `Cannot drop external root "${name}": it is configured for this run. ` +
            `Remove it from the configuration first.`,
        );
      }
    }
    return [...new Set(dropRoots)].sort();
  }

  /**
   * Split the external roots that `keys` live under, minus the configured
   * ones, into those this run keeps and those it drops. The owner of the root
   * configuration drops all of them; any other process drops only the ones
   * named in `dropRoots`. A requested root with no entries is not reported.
   */
  private partitionUnconfiguredRoots(
    keys: string[],
    dropRoots: string[],
  ): { kept: string[]; dropped: string[] } {
    const unconfigured = this.unconfiguredRootNames(keys);
    if (this.config.ownsRootConfig) return { kept: [], dropped: unconfigured };
    const requested = new Set(dropRoots);
    return {
      kept: unconfigured.filter((n) => !requested.has(n)),
      dropped: unconfigured.filter((n) => requested.has(n)),
    };
  }

  /** Roots that `keys` live under which this process is not configured with. */
  private unconfiguredRootNames(keys: string[]): string[] {
    const configured = new Set(this.config.extraRoots.map((r) => r.name));
    return rootNamesOfKeys(keys).filter((n) => !configured.has(n));
  }

  /**
   * Record in index-meta.json the external roots the index now covers: the
   * configured ones plus any whose entries were kept. Informational (status
   * output); skipped while no metadata exists yet, which is an index that
   * holds nothing.
   */
  private recordRootNames(finalCache: MtimeCache): void {
    const meta = this.loadIndexMeta();
    if (!meta) return;
    const names = [
      ...new Set([
        ...this.config.extraRoots.map((r) => r.name),
        ...rootNamesOfKeys(Object.keys(finalCache)),
      ]),
    ].sort();
    // An absent record and "no roots" are the same thing: no write, so an
    // incremental run on a root-less index leaves index-meta.json untouched.
    if (JSON.stringify(meta.extraRoots ?? []) === JSON.stringify(names)) return;
    this.saveIndexMeta({ ...meta, extraRoots: names });
  }

  /**
   * Compute the current index health. The only thing it modifies is a stale
   * `reindex.lock`, which it removes and reports.
   */
  async getStatus(): Promise<IndexStatus> {
    const clearedLock = this.clearStaleReindexLock();
    if (clearedLock) {
      console.warn(
        `Removed stale reindex lock (pid ${clearedLock.pid}, started ${clearedLock.startedAt}, ` +
          `${clearedLock.staleReason})`,
      );
    }
    const reindexLock = this.inspectReindexLock() ?? undefined;
    const cache = this.loadMtimeCache();
    const { entries, missingRootPrefixes } = await this.scanFiles();

    const fileSet = new Set(entries.map((e) => e.key));

    let changedFiles = 0;
    let newFiles = 0;
    for (const { absPath, key } of entries) {
      if (!(key in cache)) {
        newFiles++;
      } else {
        const entry = normalizeCacheEntry(cache[key]);
        if (entry.mtime !== String(statSync(absPath).mtimeMs)) {
          changedFiles++;
        }
      }
    }

    // Entries under a root this process was not given are not stale: they
    // were indexed by a process that has the root, and a reindex here keeps
    // them. Counting them as deleted made every reader report "may be stale"
    // forever. The owner of the root configuration does count them — its
    // next reindex drops them.
    const unconfiguredRoots = this.unconfiguredRootNames(Object.keys(cache));
    const unconfiguredPrefixes = this.config.ownsRootConfig
      ? []
      : unconfiguredRoots.map(extRootPrefix);
    const deletedFiles = Object.keys(cache).filter(
      (rel) =>
        !fileSet.has(rel) &&
        !missingRootPrefixes.some((p) => rel.startsWith(p)) &&
        !unconfiguredPrefixes.some((p) => rel.startsWith(p)),
    ).length;

    const cachePath = this.mtimeCachePath();
    const lastIndexed = existsSync(cachePath) ? new Date(statSync(cachePath).mtimeMs) : null;

    const chunkCount = await this.store.count();

    return {
      totalFiles: entries.length,
      cachedFiles: Object.keys(cache).length,
      changedFiles,
      newFiles,
      deletedFiles,
      chunkCount,
      lastIndexed,
      needsReindex: changedFiles > 0 || newFiles > 0 || deletedFiles > 0,
      docGlob: this.config.docGlob,
      extraRootNames: this.config.extraRoots.map((r) => r.name),
      unconfiguredRoots,
      meta: this.loadIndexMeta() ?? undefined,
      ftsIndex: await this.store.hasFtsIndex(),
      reindexLock,
      clearedStaleLock: clearedLock ?? undefined,
    };
  }

  // ---------------------------------------------------------------------------
  // Path-context API
  // ---------------------------------------------------------------------------

  private contextPath(): string {
    return path.join(this.config.indexDir, "context.json");
  }

  /**
   * Load `context.json` as a map of sanitized entries. Accepts both the
   * legacy shape (`prefix: "text"`) and the current one
   * (`prefix: { text, updatedAt }`). Text is re-sanitized and re-capped on
   * load so an entry written by an older version, or edited by hand, is
   * bounded the same way a fresh `setContext` is.
   */
  private loadContextCache(): ContextEntries {
    if (this._contextCache !== null) {
      return this._contextCache;
    }
    const p = this.contextPath();
    let raw: unknown = {};
    if (existsSync(p)) {
      try {
        raw = JSON.parse(readFileSync(p, "utf8"));
      } catch {
        raw = {};
      }
    }
    const entries: ContextEntries = {};
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      for (const [prefix, value] of Object.entries(raw as Record<string, unknown>)) {
        const entry = normalizeContextEntry(value);
        // Legacy files may hold `doc/` and `doc` side by side; the last one wins.
        if (entry) entries[normalizeContextPrefix(prefix)] = entry;
      }
    }
    this._contextCache = entries;
    return entries;
  }

  private saveContextCache(ctx: ContextEntries): void {
    writeJsonAtomic(this.contextPath(), ctx);
    this._contextCache = ctx;
  }

  /**
   * Walk parent prefixes of relPath and return the most-specific context match.
   * Returns "" when no context entry exists for any ancestor.
   */
  getContextFor(relPath: string): string {
    const ctx = this.loadContextCache();
    // Normalize to POSIX forward slashes
    const normalized = relPath.replace(/\\/g, "/");

    // Build candidate prefixes from most-specific to least-specific
    const candidates: string[] = [];
    candidates.push(normalized); // exact file path
    let cur = normalized;
    for (;;) {
      const slash = cur.lastIndexOf("/");
      if (slash < 0) {
        // No more slashes: check the bare segment, then "" (root)
        candidates.push(cur.slice(0, slash < 0 ? cur.length : slash));
        break;
      }
      cur = cur.slice(0, slash);
      candidates.push(cur);
    }
    candidates.push(""); // root context

    for (const candidate of candidates) {
      // Keys are normalized on load, but an in-memory map handed in by a
      // caller may still spell a directory prefix with a trailing slash.
      for (const key of candidate ? [candidate, `${candidate}/`] : [candidate]) {
        if (Object.prototype.hasOwnProperty.call(ctx, key)) {
          return ctx[key].text;
        }
      }
    }
    return "";
  }

  /**
   * Set a context description for a path prefix.
   * - Normalizes prefix to POSIX slashes without a trailing slash
   *   (`doc/` and `doc` are the same key).
   * - Throws `ContextValidationError` if prefix contains ".." or is absolute.
   * - Sanitizes text: newlines/tabs become spaces, other control and format
   *   characters are stripped, `[`/`]` become `(`/`)` so the stored text can
   *   never close or forge the `[Context: ...]` marker it is rendered in.
   * - Throws `ContextValidationError` when the sanitized text exceeds
   *   `MAX_CONTEXT_TEXT_CHARS`, or when adding a new prefix would exceed
   *   `MAX_CONTEXT_ENTRIES` entries for this index.
   * - If text is empty after sanitizing, removes the entry instead.
   * Returns the stored entry (sanitized text + `updatedAt`), or null on removal.
   */
  setContext(prefix: string, text: string): ContextEntry | null {
    const normalized = normalizeContextPrefix(prefix);

    if (path.isAbsolute(normalized) || path.isAbsolute(prefix)) {
      throw new ContextValidationError(`Context prefix must not be absolute: "${prefix}"`);
    }
    if (normalized.split("/").some((seg) => seg === "..")) {
      throw new ContextValidationError(`Context prefix must not contain "..": "${prefix}"`);
    }
    if (normalized.length > MAX_CONTEXT_PREFIX_CHARS) {
      throw new ContextValidationError(
        `Context prefix exceeds ${MAX_CONTEXT_PREFIX_CHARS} characters`,
      );
    }

    const sanitized = sanitizeContextText(text);
    if (!sanitized) {
      this.removeContext(normalized);
      return null;
    }
    if (sanitized.length > MAX_CONTEXT_TEXT_CHARS) {
      throw new ContextValidationError(
        `Context text exceeds ${MAX_CONTEXT_TEXT_CHARS} characters (got ${sanitized.length})`,
      );
    }

    // Reload from disk to avoid clobbering external edits
    this._contextCache = null;
    const ctx = { ...this.loadContextCache() };
    const isNew = !Object.prototype.hasOwnProperty.call(ctx, normalized);
    if (isNew && Object.keys(ctx).length >= MAX_CONTEXT_ENTRIES) {
      throw new ContextValidationError(
        `Context entry limit reached (${MAX_CONTEXT_ENTRIES}); remove an entry first`,
      );
    }
    const entry: ContextEntry = { text: sanitized, updatedAt: new Date().toISOString() };
    ctx[normalized] = entry;
    this.saveContextCache(ctx);
    return entry;
  }

  /**
   * Remove the context entry for a prefix.
   * Returns true if the entry existed, false otherwise.
   */
  removeContext(prefix: string): boolean {
    const normalized = normalizeContextPrefix(prefix);
    // Reload from disk to pick up external edits
    this._contextCache = null;
    const ctx = { ...this.loadContextCache() };
    if (!Object.prototype.hasOwnProperty.call(ctx, normalized)) {
      return false;
    }
    delete ctx[normalized];
    this.saveContextCache(ctx);
    return true;
  }

  /**
   * Return the context map as prefix -> text (the shape consumers render).
   */
  listContexts(): PathContext {
    const out: PathContext = {};
    for (const [prefix, entry] of Object.entries(this.loadContextCache())) {
      out[prefix] = entry.text;
    }
    return out;
  }

  // ---------------------------------------------------------------------------
  // mtime-cache helpers
  // ---------------------------------------------------------------------------

  private mtimeCachePath(): string {
    return path.join(this.config.indexDir, "mtime_cache.json");
  }

  private loadMtimeCache(): MtimeCache {
    const cachePath = this.mtimeCachePath();
    if (existsSync(cachePath)) {
      try {
        return JSON.parse(readFileSync(cachePath, "utf8")) as MtimeCache;
      } catch {
        return {};
      }
    }
    return {};
  }

  private saveMtimeCache(cache: MtimeCache): void {
    writeJsonAtomic(this.mtimeCachePath(), cache);
  }

  // ---------------------------------------------------------------------------
  // Index metadata
  // ---------------------------------------------------------------------------

  private indexMetaPath(): string {
    return path.join(this.config.indexDir, "index-meta.json");
  }

  /** The on-disk metadata, or null when absent or unreadable. */
  private loadIndexMeta(): IndexMeta | null {
    const metaPath = this.indexMetaPath();
    if (!existsSync(metaPath)) return null;
    try {
      const parsed = JSON.parse(readFileSync(metaPath, "utf8")) as Partial<IndexMeta>;
      if (typeof parsed.schemaVersion !== "number") return null;
      return {
        schemaVersion: parsed.schemaVersion,
        provider: String(parsed.provider ?? "unknown"),
        model: String(parsed.model ?? "unknown"),
        dim: Number(parsed.dim ?? 0),
        maxChunkChars: Number(parsed.maxChunkChars ?? 0),
        headingDepth: Number(parsed.headingDepth ?? 0),
        createdAt: String(parsed.createdAt ?? ""),
        ...(Array.isArray(parsed.extraRoots)
          ? { extraRoots: parsed.extraRoots.filter((n): n is string => typeof n === "string") }
          : {}),
      };
    } catch {
      return null;
    }
  }

  private saveIndexMeta(meta: IndexMeta): void {
    writeJsonAtomic(this.indexMetaPath(), meta);
  }

  /** What this run would record, given the live config and provider. */
  private expectedMeta(identity: EmbedIdentity | undefined): ExpectedMeta {
    return {
      schemaVersion: INDEX_SCHEMA_VERSION,
      provider: identity?.provider ?? "unknown",
      model: identity?.model ?? "unknown",
      dim: identity?.dim,
      maxChunkChars: this.config.maxChunkChars,
      headingDepth: this.config.headingDepth,
    };
  }

  // ---------------------------------------------------------------------------
  // Reindex lock
  // ---------------------------------------------------------------------------

  private lockPath(): string {
    return path.join(this.config.indexDir, "reindex.lock");
  }

  /**
   * What `reindex.lock` currently says, or null when no lock exists. Does not
   * modify anything; see `clearStaleReindexLock` for the cleanup.
   */
  inspectReindexLock(): ReindexLockInfo | null {
    return inspectLock(this.lockPath());
  }

  /**
   * Remove `reindex.lock` if it is stale (holder dead, heartbeat expired, or
   * unreadable) and return what was removed; null when there was no lock or
   * the lock is live. A live lock is never touched.
   *
   * Called on activation and from `getStatus` so a lock left by a killed run
   * is cleaned up as soon as anything looks at the index, not only when the
   * next reindex happens to run.
   */
  clearStaleReindexLock(): ReindexLockInfo | null {
    const state = this.inspectReindexLock();
    if (!state?.stale) return null;
    try {
      unlinkSync(this.lockPath());
    } catch {
      // Already removed by another process's sweep.
    }
    return state;
  }

  /**
   * Take `<indexDir>/reindex.lock` exclusively (O_EXCL create) and return the
   * release function. While held, the lock is touched every
   * `LOCK_HEARTBEAT_MS` so other processes can tell a live run from one that
   * was killed. A stale lock — dead holder, expired heartbeat, or unreadable —
   * is replaced; a live holder throws ReindexInProgressError.
   */
  private acquireReindexLock(): () => void {
    mkdirSync(this.config.indexDir, { recursive: true });
    const lockPath = this.lockPath();
    const holder: LockHolder = { pid: process.pid, startedAt: new Date().toISOString() };

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fd = openSync(lockPath, "wx");
        try {
          writeSync(fd, JSON.stringify(holder));
        } finally {
          closeSync(fd);
        }
        const heartbeat = setInterval(() => {
          try {
            const now = new Date();
            utimesSync(lockPath, now, now);
          } catch {
            // Lock swept by another process; the run finishes regardless.
          }
        }, LOCK_HEARTBEAT_MS);
        // Never keep the process alive just to beat the heart.
        heartbeat.unref();
        return () => {
          clearInterval(heartbeat);
          try {
            unlinkSync(lockPath);
          } catch {
            // Already removed (e.g. a stale-lock sweep by another process).
          }
        };
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        const existing = inspectLock(lockPath);
        if (existing && !existing.stale) {
          throw new ReindexInProgressError(existing.pid, existing.startedAt);
        }
        // Stale or gone: remove it and try once more.
        try {
          unlinkSync(lockPath);
        } catch {
          // Someone else cleaned it up first; the retry decides.
        }
      }
    }
    throw new Error("Could not acquire the reindex lock: another process keeps recreating it");
  }

  /**
   * Build a reverse map from docid -> relPath from the mtime cache.
   * Entries with empty or missing docid are skipped.
   */
  private buildDocidMap(): Map<string, string> {
    const cache = this.loadMtimeCache();
    const map = new Map<string, string>();
    for (const [rel, entry] of Object.entries(cache)) {
      const normalized = normalizeCacheEntry(entry);
      if (normalized.docid) {
        map.set(normalized.docid, rel);
      }
    }
    return map;
  }

  /**
   * Resolve an `ext://<name>/<rel>` key to { file, docid } or { error }.
   * The relative part is re-contained against the realpath of the named
   * root — a key can never read outside the directory the root declares.
   */
  private resolveExtKey(key: string): { file: string; docid: string } | { error: string } {
    const parsed = parseExtKey(key);
    if (!parsed) {
      return { error: `Malformed external ref: ${key}` };
    }
    const root = this.config.extraRoots.find((r) => r.name === parsed.name);
    if (!root) {
      return {
        error:
          `Unknown external root: ${parsed.name}. This server was not given that root; ` +
          `to read it, ${UNCONFIGURED_ROOT_FIX}.`,
      };
    }
    // Canonicalize the root first so a symlinked root cannot redirect the
    // containment check (see resolveWithinBase docs).
    let base: string;
    try {
      base = realpathSync(root.path);
    } catch {
      return { error: `External root "${parsed.name}" is not available` };
    }
    let absPath: string;
    try {
      absPath = resolveWithinBase(base, parsed.rel);
    } catch (err) {
      if (err instanceof PathTraversalError) return { error: err.message };
      throw err;
    }
    if (!existsSync(absPath)) {
      return { error: `File not found: ${key}` };
    }
    const cache = this.loadMtimeCache();
    const entry = cache[key] ? normalizeCacheEntry(cache[key]) : undefined;
    let docid = entry?.docid ?? "";
    if (!docid) {
      try {
        docid = computeDocid(readFileSync(absPath, "utf8"));
      } catch {
        docid = "";
      }
    }
    return { file: absPath, docid };
  }

  /**
   * Resolve a ref to { file: absolutePath, docid } or { error }.
   *
   * Accepted ref forms:
   *   - "#abc123" — docid with leading hash
   *   - "abc123"  — bare 6-char hex docid (all hex chars, exactly 6)
   *   - "doc/foo.md" — relative path from workspace root
   *   - "ext://<root>/<path>" — file under a configured external root
   */
  resolveRef(ref: string): { file: string; docid: string } | { error: string } {
    const trimmed = ref.trim();

    // Determine if this looks like a docid reference
    const isHashRef = trimmed.startsWith("#");
    const bareId = isHashRef ? trimmed.slice(1) : trimmed;
    const isBareDocid = !isHashRef && /^[0-9a-f]{6}$/i.test(trimmed);

    if (isHashRef || isBareDocid) {
      const docid = bareId.toLowerCase();
      const docidMap = this.buildDocidMap();
      const rel = docidMap.get(docid);
      if (!rel) {
        return { error: `No file found for docid: ${docid}` };
      }
      if (rel.startsWith(EXT_REF_SCHEME)) {
        const resolved = this.resolveExtKey(rel);
        if ("error" in resolved) return resolved;
        return { file: resolved.file, docid };
      }
      let absPath: string;
      try {
        absPath = resolveSafePath(this.config.workspaceRoot, rel);
      } catch (err) {
        if (err instanceof PathTraversalError) return { error: err.message };
        throw err;
      }
      if (!existsSync(absPath)) {
        return { error: `File not found for docid: ${docid}` };
      }
      return { file: absPath, docid };
    }

    // External-root ref
    if (trimmed.startsWith(EXT_REF_SCHEME)) {
      return this.resolveExtKey(trimmed);
    }

    // Treat as a relative path.
    let absPath: string;
    try {
      absPath = resolveSafePath(this.config.workspaceRoot, trimmed);
    } catch (err) {
      if (err instanceof PathTraversalError) return { error: err.message };
      throw err;
    }
    const rel = path.relative(this.config.workspaceRoot, absPath).replace(/\\/g, "/");
    if (!existsSync(absPath)) {
      return { error: `File not found: ${rel}` };
    }
    // Look up docid from cache, or compute on the fly.
    const cache = this.loadMtimeCache();
    const entry = cache[rel] ? normalizeCacheEntry(cache[rel]) : undefined;
    let docid = entry?.docid ?? "";
    if (!docid) {
      try {
        const content = readFileSync(absPath, "utf8");
        docid = computeDocid(content);
      } catch {
        docid = "";
      }
    }
    return { file: absPath, docid };
  }
}
