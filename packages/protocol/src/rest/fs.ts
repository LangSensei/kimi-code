/**
 * Filesystem REST endpoint schemas (REST.md §3.9, Chains 9 + 10 / P1.9 + P1.10,
 * W10).
 *
 * Endpoints landed in W10.1 (Chain 9):
 *
 *   POST /v1/sessions/{sid}/fs:list
 *     Body: FsListRequest
 *     Response data: FsListResponse  { items, children_by_path?, truncated }
 *     Errors: 40401, 40409, 41304, 41303
 *
 *   POST /v1/sessions/{sid}/fs:read
 *     Body: FsReadRequest
 *     Response data: FsReadResponse
 *     Errors: 40401, 40409, 40906, 40907, 41302, 41304
 *
 * W10.2 (Chain 10) extends this module with `:list_many`, `:stat`, and
 * `:stat_many` request/response schemas — same patterns, different
 * pluralization. See `fs-service.ts` for the per-endpoint batch failure
 * semantics (per-path vs whole-response).
 *
 * **Path safety**: every `path` / `paths[*]` field is validated in the daemon
 * route layer via `resolveSafePath(cwd, input)` — see
 * `packages/daemon/src/services/fs-path-safety.ts` and REST.md §4.4. The
 * schemas themselves do NOT enforce path safety (Zod doesn't know `cwd`);
 * they only enforce non-empty + reasonable batch sizes.
 *
 * Default thresholds (mirror REST.md §3.9 line 462-468):
 *   - `:list.depth`            default 1, max 10 (sane recursion bound)
 *   - `:list.limit`            default 200, max 1000
 *   - `:read.length`           default 1048576 (1 MB), max 10485760 (10 MB)
 */

import { z } from 'zod';

import { fsEntrySchema } from '../fs';

// --- Shared sort enum (REST.md §3.9 line 468) ------------------------------

export const fsListSortSchema = z.enum([
  'type_first',
  'name_asc',
  'name_desc',
  'mtime_desc',
  'size_desc',
]);
export type FsListSort = z.infer<typeof fsListSortSchema>;

// --- POST /v1/sessions/{sid}/fs:list  (W10.1 / Chain 9) --------------------

export const fsListRequestSchema = z.object({
  /** Default '.' = session.cwd root. */
  path: z.string().default('.'),
  depth: z.number().int().min(1).max(10).default(1),
  limit: z.number().int().min(1).max(1000).default(200),
  show_hidden: z.boolean().default(false),
  follow_gitignore: z.boolean().default(true),
  exclude_globs: z.array(z.string()).optional(),
  sort: fsListSortSchema.default('type_first'),
  include_git_status: z.boolean().default(false),
});
export type FsListRequest = z.infer<typeof fsListRequestSchema>;

export const fsListResponseSchema = z.object({
  /** Direct children of `path`. */
  items: z.array(fsEntrySchema),
  /** Pre-expanded subtree per parent path; only present when `depth > 1`. */
  children_by_path: z.record(z.string(), z.array(fsEntrySchema)).optional(),
  /** True when `items` was capped at `limit`. */
  truncated: z.boolean(),
});
export type FsListResponse = z.infer<typeof fsListResponseSchema>;

// --- POST /v1/sessions/{sid}/fs:read  (W10.1 / Chain 9) --------------------

export const fsReadEncodingRequestSchema = z.enum(['auto', 'utf-8', 'base64']);
export const fsReadEncodingResponseSchema = z.enum(['utf-8', 'base64']);
export type FsReadEncoding = z.infer<typeof fsReadEncodingResponseSchema>;

/**
 * Length cap is the spec's 10 MB (REST.md §3.9 line 535). Reads above 10 MB
 * total file size are rejected with `41302 fs.too_large` — NOT silently
 * truncated. The `length` param only bounds the bytes RETURNED, not the
 * fail-fast `41302` decision (which is based on full file size).
 */
export const fsReadRequestSchema = z.object({
  path: z.string().min(1),
  offset: z.number().int().nonnegative().default(0),
  length: z.number().int().min(1).max(10_485_760).default(1_048_576),
  encoding: fsReadEncodingRequestSchema.default('auto'),
});
export type FsReadRequest = z.infer<typeof fsReadRequestSchema>;

export const fsReadResponseSchema = z.object({
  path: z.string(),
  content: z.string(),
  encoding: fsReadEncodingResponseSchema,
  /** FULL file byte size (not just `content.length`). */
  size: z.number().int().nonnegative(),
  /** True if the returned `content` is a prefix of the file. */
  truncated: z.boolean(),
  etag: z.string(),
  mime: z.string(),
  language_id: z.string().optional(),
  /** Only set when `is_binary === false`. */
  line_count: z.number().int().nonnegative().optional(),
  is_binary: z.boolean(),
});
export type FsReadResponse = z.infer<typeof fsReadResponseSchema>;
