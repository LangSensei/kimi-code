/**
 * `WsConnection` (W5.1 / P0.15, extended W7.3 / P1.4b for `abort` handling) —
 * per-socket WS state holder.
 *
 * One instance per upgraded HTTP request. Owns:
 *   - The raw `ws.WebSocket`.
 *   - Subscription set (populated in W5.2 via `subscribe` control).
 *   - Per-session `lastSeqBySession` (populated in W5.3 from `client_hello`).
 *   - Ping/pong heartbeat timers (WS.md §1.3, §3.5).
 *
 * Lifecycle (WS.md §1):
 *   1. Constructor sends `server_hello`.
 *   2. Client should respond with `client_hello` (W5.3 will react with
 *      replay-or-resync logic; W5.1 only logs the hello + acks).
 *   3. Server pings every `pingIntervalMs` (30s prod, overridable for tests).
 *      Client must `pong` within `pongTimeoutMs` (10s prod per WS.md §1.3)
 *      else server terminates the socket.
 *
 * **W5.2** extends the message switch with `subscribe` / `unsubscribe` handlers
 * (wiring `ISessionClientsService` registration).
 * **W5.3** extends `client_hello` to parse `last_seq_by_session` and replay
 * buffered events or send `resync_required`.
 * **W7.3** extends `abort` to dispatch through the same handler the REST
 * fallback route uses (`IPromptService.abort`). See WS.md §3.4 for the ack
 * shape — idempotent calls return `code: 0, payload.aborted: false`.
 *
 * Anti-corruption: WS schemas come from `@moonshot-ai/protocol` (Zod-validated
 * on the inbound path per PLAN D3). The daemon never imports directly from
 * the SDK package.
 */

import type { RawData, WebSocket } from 'ws';
import { ulid } from 'ulid';

import {
  ErrorCode,
  clientControlMessageSchema,
  type AbortMessage,
  type ClientHelloMessage,
  type SubscribeMessage,
  type UnsubscribeMessage,
} from '@moonshot-ai/protocol';

import type { ILogger } from '../services/logger.js';
import type { ISessionClientsService } from '../services/session-clients.js';

import {
  buildAck,
  buildPing,
  buildResyncRequired,
  buildServerHello,
  type EventEnvelope,
} from './protocol.js';

/**
 * Subset of `DaemonEventBus` consumed by `WsConnection` for the W5.3 replay
 * path. Keeping it as a structural interface lets tests pass a stub without
 * a full event bus, and prevents `WsConnection` from circular-importing
 * `DaemonEventBus` (which itself imports types from this file via
 * `protocol.ts`).
 *
 * `events`: list of buffered envelopes with `seq > lastSeq`, in order.
 * `resyncRequired`: true iff the buffer evicted past the client's gap.
 * `currentSeq`: highest dispatched seq for the session (0 if never published).
 */
export interface BufferReplaySource {
  getBufferedSince(
    sessionId: string,
    lastSeq: number,
  ): {
    events: Array<{ seq: number; envelope: EventEnvelope }>;
    resyncRequired: boolean;
    currentSeq: number;
  };
}

/**
 * Abort handler — implemented in production by `IPromptService.abort` (via
 * the route layer's accessor pattern). The structural interface lets the
 * WS connection share the exact REST handler without importing the daemon's
 * full DI graph from this file (which is wired below `services/`).
 *
 * The handler returns the same shape the REST endpoint emits on success
 * (`{aborted: true, at_seq?}`). On idempotent / already-completed calls it
 * throws `PromptAlreadyCompletedError`; the WS adapter translates that to
 * `{aborted: false}` per WS.md §3.4 (NOT the REST 40903 — different
 * convention: WS uses `code: 0, payload.aborted: false` for idempotent).
 */
export interface AbortHandler {
  abort(
    sessionId: string,
    promptId: string,
  ): Promise<{ aborted: boolean; at_seq?: number }>;
  /**
   * Per-session current seq, used to populate `at_seq` in the WS abort ack
   * when the underlying abort is idempotent (no abort RPC actually fires).
   */
  currentSeq(sessionId: string): number;
}

export interface WsConnectionOptions {
  socket: WebSocket;
  logger: ILogger;
  /** Per-session subscriber index — populated by `subscribe` / `unsubscribe` (W5.2). */
  sessionClients: ISessionClientsService;
  /** Ring-buffer replay source — `DaemonEventBus` in prod, stub in tests (W5.3). */
  eventBus: BufferReplaySource;
  /** Abort handler — `IPromptService.abort` in prod, stub in tests (W7.3). */
  abortHandler?: AbortHandler;
  /** Server ID echoed in `server_hello.payload.server_id` (defaults to a fresh ULID). */
  serverId?: string;
  /** ms between server pings. Default 30_000 (WS.md §1.3). */
  pingIntervalMs?: number;
  /**
   * Terminate connection if client doesn't pong within this many ms after a
   * ping. Default 10_000 (WS.md §1.3 — client must respond within 10s).
   */
  pongTimeoutMs?: number;
  /** Max events kept per-session in ring buffer (echoed in server_hello). Default 1000. */
  maxEventBufferSize?: number;
}

/** WS.md §3.1 default heartbeat. */
const DEFAULT_PING_INTERVAL_MS = 30_000;
/** WS.md §1.3 client pong deadline (10s after ping). */
const DEFAULT_PONG_TIMEOUT_MS = 10_000;
/** WS.md §3.1 default ring-buffer cap. */
const DEFAULT_MAX_EVENT_BUFFER = 1000;

export class WsConnection {
  public readonly id: string;
  /** session_ids this connection is subscribed to (populated in W5.2). */
  public readonly subscriptions = new Set<string>();
  /** Per-session client-reported last seq (populated in W5.3 from client_hello). */
  public readonly lastSeqBySession = new Map<string, number>();

  private readonly socket: WebSocket;
  private readonly logger: ILogger;
  private readonly sessionClients: ISessionClientsService;
  private readonly eventBus: BufferReplaySource;
  private readonly abortHandler: AbortHandler | undefined;
  private readonly pingIntervalMs: number;
  private readonly pongTimeoutMs: number;
  private readonly maxEventBufferSize: number;

  private pingTimer?: NodeJS.Timeout;
  private pongTimer?: NodeJS.Timeout;
  private closed = false;
  private gotClientHello = false;

  constructor(opts: WsConnectionOptions) {
    this.id = `conn_${ulid()}`;
    this.socket = opts.socket;
    this.logger = opts.logger.child({ connId: this.id });
    this.sessionClients = opts.sessionClients;
    this.eventBus = opts.eventBus;
    this.abortHandler = opts.abortHandler;
    this.pingIntervalMs = opts.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS;
    this.pongTimeoutMs = opts.pongTimeoutMs ?? DEFAULT_PONG_TIMEOUT_MS;
    this.maxEventBufferSize = opts.maxEventBufferSize ?? DEFAULT_MAX_EVENT_BUFFER;

    // First frame after the WS upgrade is `server_hello` (WS.md §1 step 2).
    this.send(
      buildServerHello({
        server_id: opts.serverId ?? ulid(),
        heartbeat_ms: this.pingIntervalMs,
        max_event_buffer_size: this.maxEventBufferSize,
        capabilities: { event_batching: false, compression: false },
      }),
    );

    this.socket.on('message', (data) => this.onMessage(data));
    this.socket.on('close', (code, reason) => this.onClose(code, String(reason)));
    this.socket.on('error', (err) => this.logger.warn({ err: String(err) }, 'ws socket error'));

    this.startPingTimer();
  }

  private onMessage(data: RawData): void {
    if (this.closed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(String(data));
    } catch {
      this.logger.warn('non-json ws frame; ignoring');
      return;
    }
    const result = clientControlMessageSchema.safeParse(parsed);
    if (!result.success) {
      this.logger.warn({ issues: result.error.issues.length }, 'invalid control message');
      return;
    }
    const msg = result.data;
    switch (msg.type) {
      case 'client_hello':
        this.onClientHello(msg);
        break;
      case 'pong':
        this.onPong();
        break;
      case 'subscribe':
        this.onSubscribe(msg);
        break;
      case 'unsubscribe':
        this.onUnsubscribe(msg);
        break;
      case 'abort':
        this.onAbort(msg);
        break;
      case 'watch_fs_add':
      case 'watch_fs_remove':
        // Later phases (W12 watch_fs).
        this.logger.debug({ type: msg.type }, 'control type accepted but not yet handled');
        break;
      default: {
        const exhaustive: never = msg;
        void exhaustive;
        this.logger.warn('unhandled control message type');
      }
    }
  }

  private onClientHello(msg: ClientHelloMessage): void {
    this.gotClientHello = true;
    const { subscriptions, last_seq_by_session } = msg.payload;
    const accepted: string[] = [];
    const resyncRequired: string[] = [];

    // 1) Subscribe to every session in `subscriptions` FIRST so any concurrent
    //    publish lands on us before we start the replay loop (which can take
    //    multiple ms for a 1000-event session).
    for (const sid of subscriptions) {
      this.subscribe(sid);
      accepted.push(sid);
    }

    // 2) Replay missed events. WS.md §3.2: for each (sid, lastSeq) entry,
    //    ask EventBus for events > lastSeq. If the buffer evicted past that
    //    point → send a `resync_required` frame and mark the sid in the ack.
    //    Otherwise send each missed event in order on this single connection.
    if (last_seq_by_session) {
      for (const [sid, lastSeq] of Object.entries(last_seq_by_session)) {
        this.lastSeqBySession.set(sid, lastSeq);
        // Ensure subscribed even if not in `subscriptions` array — WS.md §3.2
        // says `last_seq_by_session[sid]` implies interest in `sid`.
        if (!this.subscriptions.has(sid)) {
          this.subscribe(sid);
          accepted.push(sid);
        }
        const result = this.eventBus.getBufferedSince(sid, lastSeq);
        if (result.resyncRequired) {
          this.send(buildResyncRequired(sid, 'buffer_overflow', result.currentSeq));
          resyncRequired.push(sid);
        } else {
          for (const entry of result.events) {
            this.send(entry.envelope);
          }
        }
      }
    }

    this.logger.info(
      {
        acceptedCount: accepted.length,
        resyncRequiredCount: resyncRequired.length,
      },
      'client hello',
    );
    this.send(
      buildAck(msg.id, 0, 'success', {
        accepted_subscriptions: accepted,
        resync_required: resyncRequired,
      }),
    );
  }

  private onSubscribe(msg: SubscribeMessage): void {
    const { session_ids, last_seq_by_session } = msg.payload;
    const accepted: string[] = [];
    const resyncRequired: string[] = [];

    for (const sid of session_ids) {
      this.subscribe(sid);
      accepted.push(sid);
    }

    // `subscribe` also supports per-session `last_seq` for mid-session
    // resync (e.g. client reconnects and adds a session via subscribe rather
    // than via client_hello). Same replay-or-resync logic.
    if (last_seq_by_session) {
      for (const [sid, lastSeq] of Object.entries(last_seq_by_session)) {
        this.lastSeqBySession.set(sid, lastSeq);
        const result = this.eventBus.getBufferedSince(sid, lastSeq);
        if (result.resyncRequired) {
          this.send(buildResyncRequired(sid, 'buffer_overflow', result.currentSeq));
          resyncRequired.push(sid);
        } else {
          for (const entry of result.events) {
            this.send(entry.envelope);
          }
        }
      }
    }

    this.send(
      buildAck(msg.id, 0, 'success', {
        accepted,
        not_found: [],
        resync_required: resyncRequired,
      }),
    );
  }

  private onUnsubscribe(msg: UnsubscribeMessage): void {
    const { session_ids } = msg.payload;
    for (const sid of session_ids) {
      this.unsubscribe(sid);
    }
    this.send(
      buildAck(msg.id, 0, 'success', {
        accepted: session_ids,
        not_found: [],
        resync_required: [],
      }),
    );
  }

  /**
   * W7.3: dispatch a WS `abort` control message through the same handler the
   * REST `POST /v1/sessions/{sid}/prompts/{pid}:abort` route uses
   * (`IPromptService.abort` via the daemon's accessor). Idempotent calls
   * (already-completed prompt) return `code: 0, payload.aborted: false`
   * per WS.md §3.4 — NOT the REST 40903; different convention to avoid the
   * UI churn of treating idempotent success as an error.
   *
   * Errors map:
   *   - PromptAlreadyCompletedError  → `code: 0, aborted: false, at_seq` (idempotent)
   *   - PromptNotFoundError          → `code: 40402 prompt.not_found`
   *   - SessionNotFoundError         → `code: 40401 session.not_found`
   *   - other                        → `code: 50001 internal`
   *
   * If no abort handler is wired (test stub without one), reply with a
   * 50001 ack so the protocol contract stays observable.
   */
  private onAbort(msg: AbortMessage): void {
    const { session_id, prompt_id } = msg.payload;
    if (this.abortHandler === undefined) {
      this.send(
        buildAck(msg.id, ErrorCode.INTERNAL_ERROR, 'abort handler not wired', {}),
      );
      return;
    }
    void this.abortHandler
      .abort(session_id, prompt_id)
      .then((result) => {
        this.send(
          buildAck(msg.id, 0, 'success', {
            aborted: result.aborted,
            ...(result.at_seq !== undefined ? { at_seq: result.at_seq } : {}),
          }),
        );
      })
      .catch((err: unknown) => {
        if (
          typeof err === 'object' &&
          err !== null &&
          'name' in err &&
          (err as { name: string }).name === 'PromptAlreadyCompletedError'
        ) {
          const at_seq = this.abortHandler!.currentSeq(session_id);
          this.send(
            buildAck(msg.id, 0, 'success', { aborted: false, at_seq }),
          );
          return;
        }
        if (
          typeof err === 'object' &&
          err !== null &&
          'name' in err &&
          (err as { name: string }).name === 'PromptNotFoundError'
        ) {
          this.send(
            buildAck(msg.id, ErrorCode.PROMPT_NOT_FOUND, 'prompt not found', {}),
          );
          return;
        }
        if (
          typeof err === 'object' &&
          err !== null &&
          'name' in err &&
          (err as { name: string }).name === 'SessionNotFoundError'
        ) {
          this.send(
            buildAck(msg.id, ErrorCode.SESSION_NOT_FOUND, 'session not found', {}),
          );
          return;
        }
        this.logger.warn({ err: String(err) }, 'ws abort handler error');
        this.send(
          buildAck(msg.id, ErrorCode.INTERNAL_ERROR, 'abort failed', {}),
        );
      });
  }

  /** Idempotent subscribe — registers both locally and in `ISessionClientsService`. */
  private subscribe(sid: string): void {
    if (this.subscriptions.has(sid)) return;
    this.subscriptions.add(sid);
    this.sessionClients.subscribe(this, sid);
  }

  /** Idempotent unsubscribe. */
  private unsubscribe(sid: string): void {
    if (!this.subscriptions.has(sid)) return;
    this.subscriptions.delete(sid);
    this.sessionClients.unsubscribe(this, sid);
  }

  private startPingTimer(): void {
    this.pingTimer = setInterval(() => {
      if (this.closed) return;
      this.send(buildPing());
      // Schedule a single pong deadline. The pong handler clears it; if the
      // deadline fires we terminate the socket.
      if (this.pongTimer) clearTimeout(this.pongTimer);
      this.pongTimer = setTimeout(() => {
        if (this.closed) return;
        this.logger.warn('pong timeout — terminating socket');
        try {
          this.socket.terminate();
        } catch {
          // ignore
        }
      }, this.pongTimeoutMs);
      this.pongTimer.unref?.();
    }, this.pingIntervalMs);
    this.pingTimer.unref?.();
  }

  private onPong(): void {
    if (this.pongTimer) {
      clearTimeout(this.pongTimer);
      this.pongTimer = undefined;
    }
  }

  private onClose(code: number, reason: string): void {
    if (this.closed) return;
    this.closed = true;
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.pongTimer) clearTimeout(this.pongTimer);
    // Drop all subscriptions in one shot so EventBus.publish() doesn't try to
    // send into a closed socket on the next event.
    this.sessionClients.forgetConnection(this);
    this.subscriptions.clear();
    this.logger.info({ code, reason, gotClientHello: this.gotClientHello }, 'connection closed');
  }

  /**
   * Outbound send. Used both for system frames (W5.1) and for per-session
   * event envelopes pushed by `DaemonEventBus` (W5.2). Drops silently if the
   * socket is closed or not yet OPEN.
   */
  public send(message: unknown): void {
    if (this.closed) return;
    if (this.socket.readyState !== this.socket.OPEN) return;
    try {
      this.socket.send(JSON.stringify(message), (err) => {
        if (err) this.logger.warn({ err: String(err) }, 'ws send failed');
      });
    } catch (err) {
      this.logger.warn({ err: String(err) }, 'ws send threw');
    }
  }

  /** Initiate graceful close (default WS code 1000). */
  public close(code = 1000, reason?: string): void {
    if (this.closed) return;
    try {
      this.socket.close(code, reason);
    } catch {
      // ignore — socket may already be closing
    }
    // The `'close'` listener will flip `closed` and clean timers.
  }

  /** Test helper: whether the server has received a `client_hello`. */
  public get hasClientHello(): boolean {
    return this.gotClientHello;
  }
}
