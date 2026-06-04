/**
 * `/v1/sessions/{sid}/fs:*` REST routes (W10 / Chains 9 + 10).
 *
 * Endpoints landed in W10.1 (Chain 9):
 *
 *   POST /v1/sessions/{sid}/fs:list       → FsListResponse
 *   POST /v1/sessions/{sid}/fs:read       → FsReadResponse
 *
 * W10.2 (Chain 10) extends this module with `:list_many`, `:stat`, and
 * `:stat_many` — same dispatch shape, different per-action handlers.
 *
 * **URL convention**: Fastify can't disambiguate `:resource_id` from a
 * `:action` suffix at the same path prefix. find-my-way's `::` colon
 * escape (see `find-my-way/index.js:184`) collapses both colons into a
 * STATIC literal `:`, so `fs::tail` becomes the static literal `fs:tail`
 * NOT the parametric tail we want. We therefore capture the full final
 * segment as `:tail` and split locally on the literal `fs:` prefix.
 *
 * The parametric `:tail` route is registered AFTER all sibling static
 * routes (`messages`, `prompts`, `tasks`, ...) so find-my-way's
 * static-beats-parametric tiebreak picks the correct handler. POSTs that
 * don't start with `fs:` reach this handler and bounce as 40001 — they
 * would have 404'd otherwise (which is fine; either path tells the client
 * the route is wrong).
 *
 * **Error mapping** (see also `services/fs-service.ts`):
 *
 *   FsPathEscapesError      → 41304 fs.path_escapes_session
 *   FsPathNotFoundError     → 40409 fs.path_not_found
 *   FsIsDirectoryError      → 40906 fs.is_directory
 *   FsIsBinaryError         → 40907 fs.is_binary
 *   FsTooLargeError         → 41302 fs.too_large
 *   FsTooManyResultsError   → 41303 fs.too_many_results
 *   SessionNotFoundError    → 40401 session.not_found
 *
 * **Anti-corruption**: route resolves `IFsService` via the DI accessor;
 * zero SDK imports.
 */

import {
  ErrorCode,
  fsGitStatusRequestSchema,
  fsGrepRequestSchema,
  fsListManyRequestSchema,
  fsListRequestSchema,
  fsReadRequestSchema,
  fsSearchRequestSchema,
  fsStatManyRequestSchema,
  fsStatRequestSchema,
  type FsGitStatusRequest,
  type FsGrepRequest,
  type FsListManyRequest,
  type FsListRequest,
  type FsReadRequest,
  type FsSearchRequest,
  type FsStatManyRequest,
  type FsStatRequest,
} from '@moonshot-ai/protocol';
import { SessionNotFoundError } from '@moonshot-ai/services';
import { z } from 'zod';

import type { IInstantiationService } from '@moonshot-ai/agent-core';

import { errEnvelope, okEnvelope } from '../envelope.js';
import { validateParams } from '../middleware/validate.js';
import {
  FsIsBinaryError,
  FsIsDirectoryError,
  FsPathNotFoundError,
  FsTooLargeError,
  FsTooManyResultsError,
  IFsService,
} from '../services/fs-service.js';
import {
  FsGrepTimeoutError,
  IFsSearchService,
} from '../services/fs-search.js';
import {
  FsGitUnavailableError,
  IFsGitService,
} from '../services/fs-git.js';
import { FsPathEscapesError } from '../services/fs-path-safety.js';

interface FsRouteHost {
  post(
    path: string,
    options: { preHandler: unknown[] },
    handler: (
      req: { id: string; body: unknown; params: unknown },
      reply: { send(payload: unknown): unknown },
    ) => Promise<void> | void,
  ): unknown;
}

const sessionIdAndTailParamSchema = z.object({
  session_id: z.string().min(1),
  // `tail` captures the whole `fs:<action>` segment. We split locally on
  // the literal `fs:` prefix.
  tail: z.string().min(1),
});

const FS_ACTIONS = [
  'list',
  'read',
  'list_many',
  'stat',
  'stat_many',
  'search',
  'grep',
  'git_status',
] as const;
type FsAction = (typeof FS_ACTIONS)[number];
const FS_TAIL_PREFIX = 'fs:';

export function registerFsRoutes(
  app: FsRouteHost,
  ix: IInstantiationService,
): void {
  // POST /v1/sessions/{sid}/fs:<action>
  //
  // Fastify path: `/v1/sessions/:session_id/:tail`. We capture the FULL
  // final segment (`fs:list`, `fs:read`, ...) and split locally — Fastify's
  // `::` colon-escape collapses both colons into a literal `:` STATIC
  // path, NOT a literal `:` followed by a param, so we can't isolate the
  // action with the route syntax (see W10 STATUS).
  //
  // The tail's `fs:` prefix is enforced here; non-`fs:` tails 404 from
  // this route — sibling routes (`messages`, `prompts`, `tasks`, etc.)
  // claim the bare-segment paths.
  app.post(
    '/v1/sessions/:session_id/:tail',
    { preHandler: [validateParams(sessionIdAndTailParamSchema)] },
    async (req, reply) => {
      const { session_id, tail } = req.params as {
        session_id: string;
        tail: string;
      };

      // Sibling routes use the same prefix; this handler is only valid for
      // `fs:<action>` tails. Forward all others by failing as 40001 — the
      // catch-all 404 would have been more semantic but Fastify can't
      // dispatch BETWEEN handlers on the same path; we own the segment.
      if (!tail.startsWith(FS_TAIL_PREFIX)) {
        // Defer to Fastify's 404 by sending the standard `Route not found`
        // shape — but we're already in the handler, so we synthesize the
        // equivalent envelope. In practice no other route registers the
        // same `:tail` slot so this branch is only hit by a typo.
        reply.send(
          errEnvelope(
            ErrorCode.VALIDATION_FAILED,
            `unsupported action: ${tail}`,
            req.id,
          ),
        );
        return;
      }

      const action = tail.slice(FS_TAIL_PREFIX.length);
      if (!(FS_ACTIONS as readonly string[]).includes(action)) {
        reply.send(
          errEnvelope(
            ErrorCode.VALIDATION_FAILED,
            `unsupported action: ${tail}`,
            req.id,
          ),
        );
        return;
      }
      const fsAction = action as FsAction;

      try {
        switch (fsAction) {
          case 'list':
            await handleList(ix, session_id, req, reply);
            return;
          case 'read':
            await handleRead(ix, session_id, req, reply);
            return;
          case 'list_many':
            await handleListMany(ix, session_id, req, reply);
            return;
          case 'stat':
            await handleStat(ix, session_id, req, reply);
            return;
          case 'stat_many':
            await handleStatMany(ix, session_id, req, reply);
            return;
          case 'search':
            await handleSearch(ix, session_id, req, reply);
            return;
          case 'grep':
            await handleGrep(ix, session_id, req, reply);
            return;
          case 'git_status':
            await handleGitStatus(ix, session_id, req, reply);
            return;
        }
      } catch (err) {
        sendMappedError(reply, req.id, err);
      }
    },
  );
}

// ---------------------------------------------------------------------------
// Per-action handlers — each validates its body shape, dispatches against
// IFsService, and re-throws errors for the central mapper.
// ---------------------------------------------------------------------------

async function handleList(
  ix: IInstantiationService,
  sessionId: string,
  req: { id: string; body: unknown },
  reply: { send(payload: unknown): unknown },
): Promise<void> {
  const parsed = fsListRequestSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    reply.send(buildValidationEnvelope(parsed.error.issues, req.id));
    return;
  }
  const body: FsListRequest = parsed.data;
  const data = await ix.invokeFunction((a) => a.get(IFsService).list(sessionId, body));
  reply.send(okEnvelope(data, req.id));
}

async function handleRead(
  ix: IInstantiationService,
  sessionId: string,
  req: { id: string; body: unknown },
  reply: { send(payload: unknown): unknown },
): Promise<void> {
  const parsed = fsReadRequestSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    reply.send(buildValidationEnvelope(parsed.error.issues, req.id));
    return;
  }
  const body: FsReadRequest = parsed.data;
  const data = await ix.invokeFunction((a) => a.get(IFsService).read(sessionId, body));
  reply.send(okEnvelope(data, req.id));
}

async function handleListMany(
  ix: IInstantiationService,
  sessionId: string,
  req: { id: string; body: unknown },
  reply: { send(payload: unknown): unknown },
): Promise<void> {
  const parsed = fsListManyRequestSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    reply.send(buildValidationEnvelope(parsed.error.issues, req.id));
    return;
  }
  const body: FsListManyRequest = parsed.data;
  const data = await ix.invokeFunction((a) =>
    a.get(IFsService).listMany(sessionId, body),
  );
  reply.send(okEnvelope(data, req.id));
}

async function handleStat(
  ix: IInstantiationService,
  sessionId: string,
  req: { id: string; body: unknown },
  reply: { send(payload: unknown): unknown },
): Promise<void> {
  const parsed = fsStatRequestSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    reply.send(buildValidationEnvelope(parsed.error.issues, req.id));
    return;
  }
  const body: FsStatRequest = parsed.data;
  const data = await ix.invokeFunction((a) => a.get(IFsService).stat(sessionId, body));
  reply.send(okEnvelope(data, req.id));
}

async function handleStatMany(
  ix: IInstantiationService,
  sessionId: string,
  req: { id: string; body: unknown },
  reply: { send(payload: unknown): unknown },
): Promise<void> {
  const parsed = fsStatManyRequestSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    reply.send(buildValidationEnvelope(parsed.error.issues, req.id));
    return;
  }
  const body: FsStatManyRequest = parsed.data;
  const data = await ix.invokeFunction((a) =>
    a.get(IFsService).statMany(sessionId, body),
  );
  reply.send(okEnvelope(data, req.id));
}

async function handleSearch(
  ix: IInstantiationService,
  sessionId: string,
  req: { id: string; body: unknown },
  reply: { send(payload: unknown): unknown },
): Promise<void> {
  const parsed = fsSearchRequestSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    reply.send(buildValidationEnvelope(parsed.error.issues, req.id));
    return;
  }
  const body: FsSearchRequest = parsed.data;
  const data = await ix.invokeFunction((a) =>
    a.get(IFsSearchService).search(sessionId, body),
  );
  reply.send(okEnvelope(data, req.id));
}

async function handleGrep(
  ix: IInstantiationService,
  sessionId: string,
  req: { id: string; body: unknown },
  reply: { send(payload: unknown): unknown },
): Promise<void> {
  const parsed = fsGrepRequestSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    reply.send(buildValidationEnvelope(parsed.error.issues, req.id));
    return;
  }
  const body: FsGrepRequest = parsed.data;
  const data = await ix.invokeFunction((a) =>
    a.get(IFsSearchService).grep(sessionId, body),
  );
  reply.send(okEnvelope(data, req.id));
}

async function handleGitStatus(
  ix: IInstantiationService,
  sessionId: string,
  req: { id: string; body: unknown },
  reply: { send(payload: unknown): unknown },
): Promise<void> {
  const parsed = fsGitStatusRequestSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    reply.send(buildValidationEnvelope(parsed.error.issues, req.id));
    return;
  }
  const body: FsGitStatusRequest = parsed.data;
  const data = await ix.invokeFunction((a) =>
    a.get(IFsGitService).status(sessionId, body),
  );
  reply.send(okEnvelope(data, req.id));
}

// ---------------------------------------------------------------------------
// Error mapping
// ---------------------------------------------------------------------------

function sendMappedError(
  reply: { send(payload: unknown): unknown },
  requestId: string,
  err: unknown,
): void {
  if (err instanceof FsPathEscapesError) {
    reply.send(errEnvelope(ErrorCode.FS_PATH_ESCAPES_SESSION, err.message, requestId));
    return;
  }
  if (err instanceof FsPathNotFoundError) {
    reply.send(errEnvelope(ErrorCode.FS_PATH_NOT_FOUND, err.message, requestId));
    return;
  }
  if (err instanceof FsIsDirectoryError) {
    reply.send(errEnvelope(ErrorCode.FS_IS_DIRECTORY, err.message, requestId));
    return;
  }
  if (err instanceof FsIsBinaryError) {
    reply.send(errEnvelope(ErrorCode.FS_IS_BINARY, err.message, requestId));
    return;
  }
  if (err instanceof FsTooLargeError) {
    reply.send(errEnvelope(ErrorCode.FS_TOO_LARGE, err.message, requestId));
    return;
  }
  if (err instanceof FsTooManyResultsError) {
    reply.send(errEnvelope(ErrorCode.FS_TOO_MANY_RESULTS, err.message, requestId));
    return;
  }
  if (err instanceof FsGrepTimeoutError) {
    reply.send(errEnvelope(ErrorCode.FS_GREP_TIMEOUT, err.message, requestId));
    return;
  }
  if (err instanceof FsGitUnavailableError) {
    reply.send(errEnvelope(ErrorCode.FS_GIT_UNAVAILABLE, err.message, requestId));
    return;
  }
  if (err instanceof SessionNotFoundError) {
    reply.send(errEnvelope(ErrorCode.SESSION_NOT_FOUND, err.message, requestId));
    return;
  }
  throw err;
}

// ---------------------------------------------------------------------------
// Validation envelope helper (mirrors middleware/validate.ts shape but
// runs inline so each handler can pick its own schema based on the action
// the route dispatched to).
// ---------------------------------------------------------------------------

function buildValidationEnvelope(
  issues: readonly { path: readonly PropertyKey[]; message: string }[],
  requestId: string,
): {
  code: number;
  msg: string;
  data: null;
  request_id: string;
  details: { path: string; message: string }[];
} {
  const details = issues.map((i) => ({
    path: i.path.map((p) => String(p)).join('.'),
    message: i.message,
  }));
  const first = details[0];
  const msg = first === undefined
    ? 'validation failed'
    : first.path === ''
      ? first.message
      : `${first.path}: ${first.message}`;
  return {
    code: ErrorCode.VALIDATION_FAILED,
    msg,
    data: null,
    request_id: requestId,
    details,
  };
}
