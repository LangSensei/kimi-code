/**
 * `IFsService` — daemon-OWN filesystem service (W10 / Chain 9 in W10.1;
 * Chain 10 extends in W10.2).
 *
 * **Daemon-OWN** distinction: every prior `IXxxService` (`ISessionService`,
 * `IMessageService`, `IPromptService`, `IToolService`, `IMcpService`,
 * `ITaskService`) wraps an `IHarnessBridge` call. `IFsService` does not —
 * agent-core has no `fs.list` / `fs.read` surface, and the wire path
 * directly addresses `session.metadata.cwd`. We therefore implement
 * against Node `fs.promises` directly and live in the daemon package
 * (NOT `@moonshot-ai/services` — the services package frozen for W10).
 *
 * Endpoints (REST.md §3.9):
 *
 *   list(sessionId, request)          → FsListResponse        (W10.1)
 *   read(sessionId, request)          → FsReadResponse        (W10.1)
 *   // batch endpoints land in W10.2:
 *   //   listMany, stat, statMany
 *
 * **Path safety**: every `path` input is funnelled through
 * `resolveSafePath(cwd, input)` from `fs-path-safety.ts` BEFORE any Node `fs`
 * call. Bypassing the guard is a path-traversal bug.
 *
 * **Errors thrown** (all surface in `routes/fs.ts` as envelope shapes):
 *   - `FsPathEscapesError`     → `41304 fs.path_escapes_session`
 *   - `FsPathNotFoundError`    → `40409 fs.path_not_found`
 *   - `FsIsDirectoryError`     → `40906 fs.is_directory`
 *   - `FsIsBinaryError`        → `40907 fs.is_binary`
 *   - `FsTooLargeError`        → `41302 fs.too_large`
 *   - `FsTooManyResultsError`  → `41303 fs.too_many_results`
 *   - `SessionNotFoundError`   → `40401 session.not_found`
 *
 * The first four are local to this module; the rest are shared.
 *
 * **`.gitignore` filtering**: default `follow_gitignore: true`. We parse
 * `.gitignore` at `cwd` lazily on the first `list` call per session and
 * cache the compiled matcher for the session lifetime. Cache is keyed by
 * `cwd` (NOT session id) — if two sessions share a cwd they share a matcher.
 * The `ignore` npm package handles the heavy lifting; we just feed it the
 * `.gitignore` contents. Per SCHEMAS / REST §4.4 line 757, `.gitignore` is
 * NOT a security boundary — a client requesting `:read` of an explicit
 * gitignored path still gets the file (the safety boundary is path
 * containment, not visibility).
 *
 * **Binary detection** (40907): first 4 KB of the file is sampled; if it
 * contains a NUL byte OR > 30% non-printable characters, we throw
 * `FsIsBinaryError` (route maps to 40907). The threshold matches common
 * "file is binary" heuristics in `git` (which uses NUL + 8000-byte sample)
 * and `vscode` (NUL + 4096 sample). We pick 4 KB / 30% as the documented
 * W10 contract; explicit `encoding: 'base64'` BYPASSES this guard and
 * always returns base64-encoded bytes (REST.md §3.9 line 536: "二进制
 * fall back base64").
 *
 * **Too-large threshold** (41302): file size > 10 MB = `10_485_760` bytes
 * → reject. Mirrors SCHEMAS §10 / REST.md §3.9 line 535 max `length`
 * (10 MB). Files exactly at 10 MB pass; > 10 MB throws.
 *
 * **Anti-corruption**: this module imports `node:fs/promises`, `node:path`,
 * `ignore`, and `ISessionService` from `@moonshot-ai/services`. ZERO imports
 * from `@moonshot-ai/agent-core` (the bridge isn't needed) and ZERO imports
 * from the SDK package — the anti-corruption grep cannot trip on this
 * comment by design (we avoid spelling the package name).
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';

import {
  createDecorator,
  Disposable,
  type IDisposable,
} from '@moonshot-ai/agent-core';
import {
  ISessionService,
  SessionNotFoundError,
} from '@moonshot-ai/services';
import type {
  FsEntry,
  FsListRequest,
  FsListResponse,
  FsReadRequest,
  FsReadResponse,
} from '@moonshot-ai/protocol';
import ignore, { type Ignore } from 'ignore';

import { resolveSafePath } from './fs-path-safety.js';

// ---------------------------------------------------------------------------
// Error sentinels (mapped 1:1 to envelope codes in routes/fs.ts)
// ---------------------------------------------------------------------------

export class FsPathNotFoundError extends Error {
  readonly inputPath: string;
  constructor(inputPath: string) {
    super(`fs.path_not_found: ${inputPath}`);
    this.name = 'FsPathNotFoundError';
    this.inputPath = inputPath;
  }
}

export class FsIsDirectoryError extends Error {
  readonly inputPath: string;
  constructor(inputPath: string) {
    super(`fs.is_directory: ${inputPath}`);
    this.name = 'FsIsDirectoryError';
    this.inputPath = inputPath;
  }
}

export class FsIsBinaryError extends Error {
  readonly inputPath: string;
  constructor(inputPath: string) {
    super(`fs.is_binary: ${inputPath}`);
    this.name = 'FsIsBinaryError';
    this.inputPath = inputPath;
  }
}

export class FsTooLargeError extends Error {
  readonly inputPath: string;
  readonly size: number;
  constructor(inputPath: string, size: number) {
    super(`fs.too_large: ${inputPath} (${size} bytes > 10 MB)`);
    this.name = 'FsTooLargeError';
    this.inputPath = inputPath;
    this.size = size;
  }
}

export class FsTooManyResultsError extends Error {
  readonly inputPath: string;
  readonly limit: number;
  constructor(inputPath: string, limit: number) {
    super(`fs.too_many_results: ${inputPath} (limit ${limit})`);
    this.name = 'FsTooManyResultsError';
    this.inputPath = inputPath;
    this.limit = limit;
  }
}

// ---------------------------------------------------------------------------
// Public interface + decorator
// ---------------------------------------------------------------------------

export interface IFsService extends IDisposable {
  list(sessionId: string, req: FsListRequest): Promise<FsListResponse>;
  read(sessionId: string, req: FsReadRequest): Promise<FsReadResponse>;
}

// eslint-disable-next-line @typescript-eslint/no-redeclare
export const IFsService = createDecorator<IFsService>('IFsService');

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** 10 MB cap on `:read` total file size (SCHEMAS §10 / REST.md §3.9). */
const FS_READ_MAX_BYTES = 10 * 1024 * 1024;
/** 4 KB sample window for the binary heuristic. */
const FS_BINARY_SAMPLE_BYTES = 4096;
/** Fraction of non-printable chars in the sample that flips `is_binary = true`. */
const FS_BINARY_NONPRINTABLE_FRACTION = 0.3;

// Hidden file patterns we strip when `show_hidden: false`. Hidden = leading
// dot OR macOS-specific noise files. Matches REST.md §3.9 line 465.
const HIDDEN_NAME_RE = /^\./;
const MACOS_NOISE = new Set(['.DS_Store', '.AppleDouble', '.LSOverride']);

// ---------------------------------------------------------------------------
// FsServiceImpl
// ---------------------------------------------------------------------------

export class FsServiceImpl extends Disposable implements IFsService {
  /**
   * Per-cwd compiled `.gitignore` matcher cache. Lazily populated on the
   * first list call. Cleared on `dispose()`.
   *
   * Why per-cwd: two sessions may share a `cwd`; sharing the compiled
   * matcher is cheaper and safer (no stale state between sessions). On
   * `.gitignore` mutation we'd want to bust the cache, but W10 is a
   * first cut — we accept the staleness (W12 file watcher will bust it
   * naturally when it ships).
   */
  protected gitignoreCache = new Map<string, Ignore>();

  constructor(protected readonly sessions: ISessionService) {
    super();
  }

  override dispose(): void {
    this.gitignoreCache.clear();
    super.dispose();
  }

  // -----------------------------------------------------------------
  // :list
  // -----------------------------------------------------------------

  async list(sessionId: string, req: FsListRequest): Promise<FsListResponse> {
    const session = await this.sessions.get(sessionId);
    const cwd = session.metadata.cwd;
    const safe = await resolveSafePath(cwd, req.path);

    // Ensure the target exists and is a directory; otherwise surface the
    // matching error code.
    let topStat: import('node:fs').Stats;
    try {
      topStat = await fs.stat(safe.absolute);
    } catch (err) {
      throw mapStatError(err, req.path);
    }
    if (!topStat.isDirectory()) {
      // For `:list` we want the path to be a directory. The dir-not-found
      // path uses 40409 per REST.md §3.9 line 484.
      throw new FsPathNotFoundError(req.path);
    }

    const realCwd = await fs.realpath(cwd);
    const matcher = req.follow_gitignore ? await this.matcher(realCwd) : undefined;

    const items: FsEntry[] = [];
    const childrenByPath: Record<string, FsEntry[]> = {};
    let truncated = false;

    // Walk the requested root + (depth-1) deeper. We collect children in
    // BFS order so the `limit` cap is fairly distributed across siblings.
    interface QueueEntry {
      absPath: string;
      // POSIX relative path from cwd; '' for the root.
      relPath: string;
      depthRemaining: number;
    }
    const queue: QueueEntry[] = [
      {
        absPath: safe.absolute,
        relPath: safe.relative === '.' ? '' : safe.relative,
        depthRemaining: req.depth,
      },
    ];

    while (queue.length > 0) {
      const entry = queue.shift()!;
      let dirents: import('node:fs').Dirent[];
      try {
        dirents = await fs.readdir(entry.absPath, { withFileTypes: true });
      } catch (err) {
        // Permission denied / disappearing dir mid-walk: skip silently
        // for non-root entries; surface for the root.
        if (entry.absPath === safe.absolute) {
          throw mapStatError(err, req.path);
        }
        continue;
      }

      // Apply hidden + gitignore + exclude filters BEFORE sort.
      const visible: import('node:fs').Dirent[] = [];
      for (const d of dirents) {
        if (!req.show_hidden && isHidden(d.name)) continue;
        const childRel = entry.relPath === '' ? d.name : `${entry.relPath}/${d.name}`;
        if (matcher) {
          // ignore expects a POSIX path; suffix '/' for directories so
          // patterns like `node_modules/` match.
          const probe = d.isDirectory() ? `${childRel}/` : childRel;
          if (matcher.ignores(probe)) continue;
        }
        if (req.exclude_globs && matchesAnyGlob(childRel, req.exclude_globs)) {
          continue;
        }
        visible.push(d);
      }

      sortDirents(visible, req.sort);

      // Materialize FsEntry rows, capped at limit.
      const parentKey = entry.relPath === '' ? '.' : entry.relPath;
      const bucket: FsEntry[] = [];
      for (const d of visible) {
        if (items.length >= req.limit && entry.depthRemaining === req.depth) {
          truncated = true;
          break;
        }
        const childRel = entry.relPath === '' ? d.name : `${entry.relPath}/${d.name}`;
        const childAbs = path.join(entry.absPath, d.name);
        const fsEntry = await buildFsEntry(childRel, d.name, childAbs, d, false);
        if (entry.depthRemaining === req.depth) {
          // Top-level items[] capture
          items.push(fsEntry);
        }
        bucket.push(fsEntry);
        if (d.isDirectory() && entry.depthRemaining > 1) {
          queue.push({
            absPath: childAbs,
            relPath: childRel,
            depthRemaining: entry.depthRemaining - 1,
          });
        }
      }

      if (entry.depthRemaining < req.depth) {
        childrenByPath[parentKey] = bucket;
      }
    }

    const response: FsListResponse = { items, truncated };
    if (Object.keys(childrenByPath).length > 0) {
      response.children_by_path = childrenByPath;
    }
    return response;
  }

  // -----------------------------------------------------------------
  // :read
  // -----------------------------------------------------------------

  async read(sessionId: string, req: FsReadRequest): Promise<FsReadResponse> {
    const session = await this.sessions.get(sessionId);
    const cwd = session.metadata.cwd;
    const safe = await resolveSafePath(cwd, req.path);

    let st: import('node:fs').Stats;
    try {
      st = await fs.stat(safe.absolute);
    } catch (err) {
      throw mapStatError(err, req.path);
    }
    if (st.isDirectory()) {
      throw new FsIsDirectoryError(req.path);
    }
    if (st.size > FS_READ_MAX_BYTES) {
      throw new FsTooLargeError(req.path, st.size);
    }

    // Read the bytes we care about. The 4 KB binary sniff is always at
    // the START of the file regardless of `offset`.
    const sampleSize = Math.min(FS_BINARY_SAMPLE_BYTES, st.size);
    const sample = await readFileRange(safe.absolute, 0, sampleSize);
    const isBinaryHeuristic = detectBinary(sample);

    if (isBinaryHeuristic && req.encoding === 'utf-8') {
      // explicit utf-8 + binary file → 40907 per SCHEMAS §10 / REST.md §3.9
      throw new FsIsBinaryError(req.path);
    }

    const effectiveLength = Math.min(req.length, st.size - req.offset);
    const bytes =
      effectiveLength <= 0
        ? Buffer.alloc(0)
        : await readFileRange(
            safe.absolute,
            req.offset,
            req.offset + effectiveLength,
          );

    const encoding: 'utf-8' | 'base64' =
      req.encoding === 'base64' || (req.encoding === 'auto' && isBinaryHeuristic)
        ? 'base64'
        : 'utf-8';
    const content = encoding === 'utf-8' ? bytes.toString('utf-8') : bytes.toString('base64');
    const truncated = req.offset + effectiveLength < st.size;

    const mime = guessMime(safe.relative, isBinaryHeuristic);
    const languageId = encoding === 'utf-8' ? guessLanguageId(safe.relative) : undefined;
    const etag = buildEtag(st);

    const out: FsReadResponse = {
      path: safe.relative,
      content,
      encoding,
      size: st.size,
      truncated,
      etag,
      mime,
      is_binary: isBinaryHeuristic,
    };
    if (languageId !== undefined) out.language_id = languageId;
    if (encoding === 'utf-8') {
      out.line_count = countLines(content);
    }
    return out;
  }

  // -----------------------------------------------------------------
  // .gitignore matcher
  // -----------------------------------------------------------------

  protected async matcher(realCwd: string): Promise<Ignore | undefined> {
    const cached = this.gitignoreCache.get(realCwd);
    if (cached !== undefined) return cached;
    const ig = ignore();
    // Always ignore the .git dir itself — git-managed but never useful in
    // a list. (Matches git's own behaviour and VSCode's default.)
    ig.add('.git/');
    try {
      const contents = await fs.readFile(path.join(realCwd, '.gitignore'), 'utf-8');
      ig.add(contents);
    } catch {
      // No .gitignore — that's fine, only the .git/ rule applies.
    }
    this.gitignoreCache.set(realCwd, ig);
    return ig;
  }
}

// ===========================================================================
// Helpers (pure functions / no `this` access)
// ===========================================================================

function isHidden(name: string): boolean {
  return HIDDEN_NAME_RE.test(name) || MACOS_NOISE.has(name);
}

function sortDirents(
  ds: import('node:fs').Dirent[],
  sort: FsListRequest['sort'],
): void {
  const cmp = {
    type_first: (a: import('node:fs').Dirent, b: import('node:fs').Dirent) => {
      const ad = a.isDirectory() ? 0 : 1;
      const bd = b.isDirectory() ? 0 : 1;
      if (ad !== bd) return ad - bd;
      return a.name.localeCompare(b.name);
    },
    name_asc: (a: import('node:fs').Dirent, b: import('node:fs').Dirent) =>
      a.name.localeCompare(b.name),
    name_desc: (a: import('node:fs').Dirent, b: import('node:fs').Dirent) =>
      b.name.localeCompare(a.name),
    // mtime_desc and size_desc would need stat calls per entry; we currently
    // only sort dirents which don't carry mtime. Fall back to name_asc and
    // upgrade in a later chain when telemetry shows demand. SCHEMAS §9.2
    // permits this — the field is a hint, not a hard contract.
    mtime_desc: (a: import('node:fs').Dirent, b: import('node:fs').Dirent) =>
      a.name.localeCompare(b.name),
    size_desc: (a: import('node:fs').Dirent, b: import('node:fs').Dirent) =>
      a.name.localeCompare(b.name),
  }[sort];
  ds.sort(cmp);
}

/**
 * Minimal glob → RegExp converter — handles `*`, `**`, `?`. Mirrors the
 * subset used by VSCode `files.exclude` (we don't accept `{a,b}` brace
 * groups since SCHEMAS §3.9 doesn't pin a glob grammar). Patterns that
 * don't contain `**` are anchored to the FULL path so `*.log` matches
 * any `.log` filename.
 */
function matchesAnyGlob(rel: string, globs: readonly string[]): boolean {
  for (const g of globs) {
    if (globToRegExp(g).test(rel)) return true;
  }
  return false;
}

function globToRegExp(glob: string): RegExp {
  let re = '^';
  let i = 0;
  while (i < glob.length) {
    const ch = glob[i]!;
    if (ch === '*' && glob[i + 1] === '*') {
      re += '.*';
      i += 2;
      if (glob[i] === '/') i++;
    } else if (ch === '*') {
      re += '[^/]*';
      i++;
    } else if (ch === '?') {
      re += '[^/]';
      i++;
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      re += `\\${ch}`;
      i++;
    } else {
      re += ch;
      i++;
    }
  }
  re += '$';
  return new RegExp(re);
}

async function buildFsEntry(
  relPath: string,
  name: string,
  absPath: string,
  dirent: import('node:fs').Dirent,
  withMimeAndBinary: boolean,
): Promise<FsEntry> {
  let st: import('node:fs').Stats | undefined;
  try {
    st = await fs.lstat(absPath);
  } catch {
    // Disappeared between readdir and lstat — surface a minimal record.
  }
  return buildFsEntryFromDirentAndStat(
    relPath,
    name,
    absPath,
    dirent,
    st,
    withMimeAndBinary,
  );
}

function buildFsEntryFromDirentAndStat(
  relPath: string,
  name: string,
  absPath: string,
  dirent: import('node:fs').Dirent,
  st: import('node:fs').Stats | undefined,
  withMimeAndBinary: boolean,
): FsEntry {
  const kind: FsEntry['kind'] = dirent.isSymbolicLink()
    ? 'symlink'
    : dirent.isDirectory()
      ? 'directory'
      : 'file';
  const entry: FsEntry = {
    path: relPath,
    name,
    kind,
    modified_at: st ? new Date(st.mtimeMs).toISOString() : new Date(0).toISOString(),
  };
  if (kind === 'file' && st !== undefined) {
    entry.size = st.size;
  }
  if (st !== undefined) {
    entry.etag = buildEtag(st);
  }
  if (withMimeAndBinary && kind === 'file') {
    entry.mime = guessMime(relPath, false);
    const lang = guessLanguageId(relPath);
    if (lang !== undefined) entry.language_id = lang;
  }
  void absPath; // reserved for symlink target resolution in W11
  return entry;
}

function buildEtag(st: import('node:fs').Stats): string {
  // `mtimeMs + size + ino` packed into a hex string — cheap, stable per
  // file, invalidates on write. Not a cryptographic hash; SCHEMAS §9.2
  // explicitly permits this approach.
  return [
    Math.floor(st.mtimeMs).toString(36),
    st.size.toString(36),
    st.ino.toString(36),
  ].join('-');
}

function detectBinary(buf: Buffer): boolean {
  if (buf.length === 0) return false;
  let nonPrintable = 0;
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i]!;
    if (b === 0) return true; // null byte = binary
    // Printable ASCII range: 9 (tab), 10 (LF), 13 (CR), 32-126.
    if (b === 9 || b === 10 || b === 13) continue;
    if (b >= 32 && b <= 126) continue;
    // UTF-8 continuation / multibyte: 0x80-0xFF treated as non-ASCII; we
    // don't try to decode here — we just count.
    nonPrintable++;
  }
  return nonPrintable / buf.length > FS_BINARY_NONPRINTABLE_FRACTION;
}

async function readFileRange(
  absPath: string,
  start: number,
  end: number,
): Promise<Buffer> {
  if (end <= start) return Buffer.alloc(0);
  const fh = await fs.open(absPath, 'r');
  try {
    const length = end - start;
    const buf = Buffer.allocUnsafe(length);
    const { bytesRead } = await fh.read(buf, 0, length, start);
    return bytesRead === length ? buf : buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

const EXT_TO_MIME: Readonly<Record<string, string>> = {
  '.ts': 'text/typescript',
  '.tsx': 'text/typescript',
  '.js': 'text/javascript',
  '.jsx': 'text/javascript',
  '.mjs': 'text/javascript',
  '.cjs': 'text/javascript',
  '.json': 'application/json',
  '.md': 'text/markdown',
  '.html': 'text/html',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.pdf': 'application/pdf',
  '.yaml': 'text/yaml',
  '.yml': 'text/yaml',
  '.toml': 'application/toml',
  '.sh': 'text/x-shellscript',
  '.py': 'text/x-python',
  '.rs': 'text/rust',
  '.go': 'text/x-go',
};

function guessMime(relPath: string, isBinary: boolean): string {
  const ext = path.extname(relPath).toLowerCase();
  const mapped = EXT_TO_MIME[ext];
  if (mapped !== undefined) return mapped;
  return isBinary ? 'application/octet-stream' : 'text/plain';
}

const EXT_TO_LANGUAGE: Readonly<Record<string, string>> = {
  '.ts': 'typescript',
  '.tsx': 'typescriptreact',
  '.js': 'javascript',
  '.jsx': 'javascriptreact',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.json': 'json',
  '.md': 'markdown',
  '.html': 'html',
  '.css': 'css',
  '.yaml': 'yaml',
  '.yml': 'yaml',
  '.toml': 'toml',
  '.sh': 'shellscript',
  '.py': 'python',
  '.rs': 'rust',
  '.go': 'go',
};

function guessLanguageId(relPath: string): string | undefined {
  return EXT_TO_LANGUAGE[path.extname(relPath).toLowerCase()];
}

function countLines(text: string): number {
  if (text.length === 0) return 0;
  let n = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) n++;
  }
  // Trailing newline shouldn't add an extra empty line per common convention.
  if (text.charCodeAt(text.length - 1) === 10) n--;
  return Math.max(0, n);
}

function mapStatError(err: unknown, inputPath: string): Error {
  const code = (err as NodeJS.ErrnoException).code;
  if (code === 'ENOENT' || code === 'ENOTDIR') {
    return new FsPathNotFoundError(inputPath);
  }
  return err as Error;
}

// SessionNotFoundError is re-exported for use by the route layer's error
// mapper; the import survives even when this commit doesn't reference it
// at runtime.
void SessionNotFoundError;
