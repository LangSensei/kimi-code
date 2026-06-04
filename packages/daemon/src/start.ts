import Fastify from 'fastify';

import { okEnvelope } from './envelope.js';
import { installErrorHandler } from './error-handler.js';
import { acquireLock, DaemonLockedError } from './lock.js';
import { createDaemonLogger, type DaemonLogLevel, type DaemonLogger } from './logger.js';
import { resolveRequestId } from './request-id.js';

export interface DaemonStartOptions {
  host: string;
  port: number;
  logLevel?: DaemonLogLevel;
  /** Provide an external logger instead of constructing one. */
  logger?: DaemonLogger;
  /**
   * Override the default lock file path (`~/.kimi/daemon/lock`). Tests use
   * this to point at a tmpdir; production callers leave it undefined.
   */
  lockPath?: string;
}

export interface RunningDaemon {
  /** Resolved listening address, useful when port=0. */
  readonly address: string;
  /** Logger shared with Fastify; use this for daemon-level events. */
  readonly logger: DaemonLogger;
  /** Stop the listener and release the lock; safe to call multiple times. */
  close(): Promise<void>;
}

/** Re-export so CLI / tests can `catch` against the specific lock-conflict type. */
export { DaemonLockedError };

/**
 * Boot the daemon HTTP listener.
 *
 * Walking-skeleton scope: a single `GET /v1/healthz` endpoint wrapped in the
 * Feishu-style envelope. The lock file is acquired BEFORE Fastify spins up so
 * a conflicting instance fails fast without burning the port.
 *
 * On lock conflict, `acquireLock` throws `DaemonLockedError`. The CLI handler
 * is expected to catch + format to stderr + exit 2. We propagate (rather than
 * exit-in-place) so library consumers can retry, log differently, etc.
 */
export async function startDaemon(opts: DaemonStartOptions): Promise<RunningDaemon> {
  const logger: DaemonLogger =
    opts.logger ?? createDaemonLogger({ level: opts.logLevel ?? 'info' });

  // Lock FIRST — if another daemon is alive we fail before reserving the port.
  const lockHandle = acquireLock({ port: opts.port, lockPath: opts.lockPath });

  const app = Fastify({
    loggerInstance: logger,
    disableRequestLogging: false,
    genReqId: (req) => resolveRequestId(req.headers),
  });
  installErrorHandler(app);

  app.get('/v1/healthz', async (req, reply) => {
    return reply.send(okEnvelope({ ok: true }, req.id));
  });

  let address: string;
  try {
    address = await app.listen({ host: opts.host, port: opts.port });
  } catch (err) {
    // Listen failed (port in use, permission, etc.) — release the lock so we
    // don't poison the next start with our own stale entry.
    lockHandle.release();
    throw err;
  }
  logger.info({ address, lockPath: lockHandle.lockPath }, 'daemon listening');

  let closed = false;
  return {
    address,
    logger,
    close: async () => {
      if (closed) return;
      closed = true;
      try {
        await app.close();
      } finally {
        lockHandle.release();
      }
    },
  };
}
