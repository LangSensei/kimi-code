import Fastify from 'fastify';

import { okEnvelope } from './envelope.js';
import { createDaemonLogger, type DaemonLogLevel, type DaemonLogger } from './logger.js';
import { resolveRequestId } from './request-id.js';

export interface DaemonStartOptions {
  host: string;
  port: number;
  logLevel?: DaemonLogLevel;
  /** Provide an external logger instead of constructing one. */
  logger?: DaemonLogger;
}

export interface RunningDaemon {
  /** Resolved listening address, useful when port=0. */
  readonly address: string;
  /** Logger shared with Fastify; use this for daemon-level events. */
  readonly logger: DaemonLogger;
  /** Stop the listener; safe to call multiple times. */
  close(): Promise<void>;
}

/**
 * Boot the daemon HTTP listener.
 *
 * Walking-skeleton scope: a single `GET /v1/healthz` endpoint wrapped in the
 * Feishu-style envelope. No SDK, no WebSocket, no DI yet.
 */
export async function startDaemon(opts: DaemonStartOptions): Promise<RunningDaemon> {
  const logger: DaemonLogger =
    opts.logger ?? createDaemonLogger({ level: opts.logLevel ?? 'info' });

  const app = Fastify({
    loggerInstance: logger,
    disableRequestLogging: false,
    genReqId: (req) => resolveRequestId(req.headers),
  });

  app.get('/v1/healthz', async (req, reply) => {
    return reply.send(okEnvelope({ ok: true }, req.id));
  });

  const address = await app.listen({ host: opts.host, port: opts.port });
  logger.info({ address }, 'daemon listening');

  return {
    address,
    logger,
    close: async () => {
      await app.close();
    },
  };
}
