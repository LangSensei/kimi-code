/**
 * `DaemonEventBus` (W4.4 / P0.14) — W4 stub impl of `IEventBus`.
 *
 * Forward-RPC event broker: KimiCore emits an `Event` via the bridge's
 * `BridgeClientAPI.emitEvent`, which routes to `IEventBus.publish`. In
 * Stage 1 (P0.16, W5) this will broadcast to WS subscribers; for now we
 * queue events in memory + log them, so daemon boot wires the full DI graph
 * without requiring WS plumbing.
 *
 * `_drainForTest()` is the only escape hatch — purely for assertions in
 * `services.test.ts`. Production WS code in W5 will replace this class
 * outright (NOT augment), so the test-only method's presence is acceptable
 * scaffolding.
 */

import { Disposable } from '@moonshot-ai/agent-core';
import type { Event } from '@moonshot-ai/protocol';
import { IEventBus } from '@moonshot-ai/services';

import type { ILogger } from './logger.js';

// eslint-disable-next-line @typescript-eslint/no-unused-vars
const _typeAnchor: typeof IEventBus = IEventBus; // keep the import retained for `implements`

export class DaemonEventBus extends Disposable implements IEventBus {
  private _queue: Event[] = [];

  constructor(private readonly logger: ILogger) {
    super();
  }

  publish(event: Event): void {
    if (this._isDisposed) return;
    this._queue.push(event);
    this.logger.debug(
      { eventType: (event as { type?: string }).type, queued: this._queue.length },
      'event queued (stub)',
    );
  }

  /** Test-only accessor — drains and returns the queue. */
  _drainForTest(): Event[] {
    const out = this._queue;
    this._queue = [];
    return out;
  }

  override dispose(): void {
    if (this._isDisposed) return;
    this._queue = [];
    super.dispose();
  }
}
