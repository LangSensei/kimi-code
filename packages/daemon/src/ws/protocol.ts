/**
 * WS envelope helpers (W5.1 / P0.15) — thin builders around the
 * `@moonshot-ai/protocol` schemas so `WsConnection` and `DaemonEventBus`
 * don't both re-implement the wire shape (WS.md §2).
 *
 * **W5.1**: `server_hello`, `ping`, `ack`.
 * **W5.2** extends with `event` envelope helper + per-session seq counter.
 * **W5.3** extends with `resync_required` helper + ring-buffer state.
 *
 * Per WS.md §3.5: `ping` is server-pushed, carries `timestamp` + `payload.nonce`.
 * Per WS.md §3.1: `server_hello` carries `timestamp` + canonical capability set.
 * Per WS.md §2:    `ack` carries `id` (echoes Control.id), `code` (REST error
 *                  namespace, 0=success), `msg`, and `payload`.
 *
 * Outbound payloads go straight to `JSON.stringify` — no Zod re-validation on
 * the outbound path (PLAN D3: high-frequency events are unchecked).
 */

import { ulid } from 'ulid';

/** WS.md §3.1: `server_hello.payload`. */
export interface ServerHelloPayload {
  server_id: string;
  heartbeat_ms: number;
  max_event_buffer_size: number;
  capabilities: {
    event_batching: boolean;
    compression: boolean;
  };
}

/** WS.md §3.1: `server_hello` frame. */
export interface ServerHelloFrame {
  type: 'server_hello';
  timestamp: string;
  payload: ServerHelloPayload;
}

export function buildServerHello(payload: ServerHelloPayload): ServerHelloFrame {
  return { type: 'server_hello', timestamp: new Date().toISOString(), payload };
}

/** WS.md §3.5: `ping` frame (S→C). `nonce` is server-minted ULID. */
export interface PingFrame {
  type: 'ping';
  timestamp: string;
  payload: { nonce: string };
}

export function buildPing(): PingFrame {
  return {
    type: 'ping',
    timestamp: new Date().toISOString(),
    payload: { nonce: ulid() },
  };
}

/**
 * WS.md §2: `ack` frame (S→C). `code` follows REST error namespace
 * (0 = success). `msg` matches `code`. Echoes `id` back from the inbound
 * control message — callers pass `''` when the inbound had no `id`.
 */
export interface AckFrame<P = unknown> {
  type: 'ack';
  id: string;
  code: number;
  msg: string;
  payload: P;
}

export function buildAck<P>(id: string, code: number, msg: string, payload: P): AckFrame<P> {
  return { type: 'ack', id, code, msg, payload };
}
