import {
  InstantiationService,
  ServiceCollection,
} from '@moonshot-ai/agent-core';
import {
  HarnessBridge,
  IApprovalBroker,
  IEventBus,
  IHarnessBridge,
  IQuestionBroker,
  type HarnessBridgeOptions,
} from '@moonshot-ai/services';
import Fastify from 'fastify';

import { okEnvelope } from './envelope.js';
import { installErrorHandler } from './error-handler.js';
import { acquireLock, DaemonLockedError } from './lock.js';
import { createDaemonLogger, type DaemonLogLevel, type DaemonLogger } from './logger.js';
import { resolveRequestId } from './request-id.js';
import { DaemonApprovalBroker } from './services/approval-broker.js';
import { DaemonEventBus } from './services/event-bus.js';
import { ILogger, PinoLogger } from './services/logger.js';
import { DaemonQuestionBroker } from './services/question-broker.js';
import { FastifyRestGateway, IRestGateway } from './services/rest-gateway.js';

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
  /**
   * Optional `HarnessBridgeOptions` passthrough — extends `KimiCoreOptions`
   * (homeDir, etc.). Tests use this to isolate KimiCore's `~/.kimi` lookup.
   */
  bridgeOptions?: HarnessBridgeOptions;
}

export interface RunningDaemon {
  /** Resolved listening address, useful when port=0. */
  readonly address: string;
  /** Logger shared with Fastify; use this for daemon-level events. */
  readonly logger: DaemonLogger;
  /**
   * The DI container — exposed for tests and W5+ external consumers. The
   * container holds the bridge, brokers, and gateway. `close()` disposes it.
   */
  readonly services: InstantiationService;
  /** Stop the listener, dispose the container, release the lock; idempotent. */
  close(): Promise<void>;
}

/** Re-export so CLI / tests can `catch` against the specific lock-conflict type. */
export { DaemonLockedError };

/**
 * Boot the daemon (W4.4 / P0.14): lock → Fastify → DI container → services.
 *
 * **Wiring order matters for teardown** (W3 handoff §Gotchas):
 *   construction order = [ILogger, IRestGateway, IEventBus, IApprovalBroker,
 *                          IQuestionBroker, IHarnessBridge]
 *   dispose order      = REVERSE of the above (per InstantiationService
 *                        `_constructionOrder` semantics).
 *
 * So at shutdown: HarnessBridge → brokers (Question, Approval, EventBus) →
 * RestGateway → Logger. The logger disposing last is critical — every other
 * service's `dispose()` may emit a log line, and tearing down pino first would
 * NPE those.
 *
 * **HarnessBridge construction** mirrors `packages/services/test/bridge.test.ts:236-244`:
 * we don't rely on a SyncDescriptor with static args (`defaultServicesModule()`
 * has no `staticArguments`, so direct `accessor.get(IHarnessBridge)` against it
 * would fail). Instead we `ix.createInstance(HarnessBridge, ...brokers, opts)`
 * inside an `invokeFunction`, then `services.set(IHarnessBridge, bridge)` so
 * subsequent `a.get(IHarnessBridge)` returns the same instance and the
 * container records it in its construction-order list (touch via `a.get`
 * before construction finishes).
 *
 * **Anti-corruption invariant**: daemon source has zero direct SDK
 * (`packages/node-sdk`) imports — the bridge is the only path to
 * KimiCore, and we get it via `@moonshot-ai/services` re-exports.
 */
export async function startDaemon(opts: DaemonStartOptions): Promise<RunningDaemon> {
  const pinoLogger: DaemonLogger =
    opts.logger ?? createDaemonLogger({ level: opts.logLevel ?? 'info' });

  // Lock FIRST — if another daemon is alive we fail before reserving the port.
  const lockHandle = acquireLock({ port: opts.port, lockPath: opts.lockPath });

  const app = Fastify({
    loggerInstance: pinoLogger,
    disableRequestLogging: false,
    genReqId: (req) => resolveRequestId(req.headers),
  });
  installErrorHandler(app);

  app.get('/v1/healthz', async (req, reply) => {
    return reply.send(okEnvelope({ ok: true }, req.id));
  });

  // Seed the container with the two pre-built instances. They become "live"
  // (= recorded in _constructionOrder) only when first accessed via the
  // accessor below — so the order in the next `invokeFunction` block is what
  // actually determines disposal order.
  const services = new ServiceCollection(
    [ILogger, new PinoLogger(pinoLogger)],
    [IRestGateway, new FastifyRestGateway(app)],
  );
  const ix = new InstantiationService(services);

  // Phase 1: touch logger + gateway in the intended construction order so
  // they're recorded for reverse-teardown. Then build the broker stubs
  // (each takes ILogger via ctor positional arg — W2 has no ctor-arg DI yet,
  // see W3 handoff §critical constraints).
  let bridge: HarnessBridge;
  try {
    bridge = ix.invokeFunction((a) => {
      // Force construction-order recording for the two seeded instances —
      // ILogger first so it disposes LAST.
      a.get(ILogger);
      a.get(IRestGateway);

      // Build broker stubs against the resolved ILogger and register them.
      const log = a.get(ILogger);
      services.set(IEventBus, new DaemonEventBus(log));
      services.set(IApprovalBroker, new DaemonApprovalBroker(log));
      services.set(IQuestionBroker, new DaemonQuestionBroker(log));

      // Touch brokers in order so they're recorded too (so disposal walks
      // them in reverse: Question → Approval → EventBus).
      a.get(IEventBus);
      a.get(IApprovalBroker);
      a.get(IQuestionBroker);

      // Now construct HarnessBridge via createInstance with explicit ctor-arg
      // passthrough (W3 pattern at bridge.test.ts:236-244 — the descriptor in
      // defaultServicesModule has no staticArguments). Place the constructed
      // instance into the collection so a.get(IHarnessBridge) returns it
      // (and records it as the last-constructed service).
      const built = ix.createInstance(
        HarnessBridge,
        a.get(IEventBus),
        a.get(IApprovalBroker),
        a.get(IQuestionBroker),
        opts.bridgeOptions ?? {},
      );
      services.set(IHarnessBridge, built);
      // Touch IHarnessBridge so it's recorded for reverse-teardown.
      a.get(IHarnessBridge);
      return built;
    });
  } catch (err) {
    // Container half-built — dispose what we have, drop the lock, rethrow.
    try {
      ix.dispose();
    } catch {
      /* ignore */
    }
    lockHandle.release();
    throw err;
  }

  // Bridge readiness gate — KimiCore plugin init + RPC binding completion.
  // Awaiting before listen() means /v1/healthz only goes live once the
  // services graph is fully usable.
  try {
    await bridge.ready();
  } catch (err) {
    try {
      ix.dispose();
    } catch {
      /* ignore */
    }
    lockHandle.release();
    throw err;
  }
  pinoLogger.info('services bridge ready');

  let address: string;
  try {
    address = await ix.invokeFunction((a) => a.get(IRestGateway).listen(opts.host, opts.port));
  } catch (err) {
    try {
      ix.dispose();
    } catch {
      /* ignore */
    }
    lockHandle.release();
    throw err;
  }
  pinoLogger.info({ address, lockPath: lockHandle.lockPath }, 'daemon listening');

  let closed = false;
  return {
    address,
    logger: pinoLogger,
    services: ix,
    close: async () => {
      if (closed) return;
      closed = true;
      // 1. Stop accepting new requests + drain in-flight ones. Done
      //    explicitly here (instead of relying on FastifyRestGateway.dispose's
      //    fire-and-forget) so callers see a real `await` boundary.
      try {
        await app.close();
      } catch {
        // continue teardown even if drain throws
      }
      // 2. Dispose container: HarnessBridge → brokers → gateway → logger
      //    (reverse construction order). gateway.dispose() is now a no-op
      //    because we already closed Fastify above; harmless.
      try {
        ix.dispose();
      } catch {
        // continue
      }
      // 3. Release the lock LAST so other tooling can rely on lock-absence ==
      //    daemon-fully-shut-down.
      lockHandle.release();
    },
  };
}
