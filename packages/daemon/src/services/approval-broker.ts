/**
 * `DaemonApprovalBroker` (W4.4 / P0.14) — W4 stub impl of `IApprovalBroker`.
 *
 * Reverse-RPC broker. The bridge calls `request(req)` when KimiCore asks for
 * approval; we hold the Promise + a 60s timer and wait for `resolve(id, …)`
 * (which W8 / Chain 5 will wire to the REST `/v1/approvals` route). On
 * timeout, we reject with a clear timeout error so the bridge surfaces it.
 *
 * Stage 1 placeholder behavior:
 *   - No WS broadcast on incoming request (P1.5 ships that).
 *   - `id` is derived from `req.toolCallId` per `IApprovalBroker.resolve(...)`
 *     contract (PLAN D4: toolCallId is the stable correlation key). If
 *     toolCallId is somehow missing we fall back to a random-ulid id so the
 *     Promise still settles.
 *   - `dispose()` rejects all pending Promises with "daemon shutting down"
 *     so the bridge's awaits don't hang on shutdown.
 */

import { ulid } from 'ulid';

import { Disposable } from '@moonshot-ai/agent-core';
import { IApprovalBroker, type ApprovalRequest, type ApprovalResponse } from '@moonshot-ai/services';

import type { ILogger } from './logger.js';

// eslint-disable-next-line @typescript-eslint/no-unused-vars
const _typeAnchor: typeof IApprovalBroker = IApprovalBroker;

interface PendingApproval {
  resolve: (r: ApprovalResponse) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

/** Default 60s timeout matches PLAN's UX expectation. Overridable for tests. */
export const APPROVAL_DEFAULT_TIMEOUT_MS = 60_000;

export interface DaemonApprovalBrokerOptions {
  /** Test override — defaults to 60s. */
  timeoutMs?: number;
}

export class DaemonApprovalBroker extends Disposable implements IApprovalBroker {
  private readonly _pending = new Map<string, PendingApproval>();
  private readonly _timeoutMs: number;

  constructor(
    private readonly logger: ILogger,
    options: DaemonApprovalBrokerOptions = {},
  ) {
    super();
    this._timeoutMs = options.timeoutMs ?? APPROVAL_DEFAULT_TIMEOUT_MS;
  }

  async request(
    req: ApprovalRequest & { sessionId: string; agentId: string },
  ): Promise<ApprovalResponse> {
    if (this._isDisposed) {
      throw new Error('approval broker disposed');
    }
    // PLAN D4: `toolCallId` is the stable correlation key. If absent we mint a
    // ULID so Stage 1 unit tests can still settle the Promise.
    const id = (req as { toolCallId?: string }).toolCallId ?? ulid();
    this.logger.info(
      { approvalId: id, sessionId: req.sessionId, agentId: req.agentId },
      'approval pending (stub)',
    );

    return await new Promise<ApprovalResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(id);
        reject(new Error(`approval ${id} timed out after ${this._timeoutMs}ms`));
      }, this._timeoutMs);
      // `.unref()` keeps the timer from holding the event loop open during
      // tests / short-lived daemon runs. Cleared explicitly on resolve/dispose.
      timer.unref?.();
      this._pending.set(id, { resolve, reject, timer });
    });
  }

  resolve(id: string, response: ApprovalResponse): void {
    const p = this._pending.get(id);
    if (!p) return;
    clearTimeout(p.timer);
    this._pending.delete(id);
    p.resolve(response);
  }

  override dispose(): void {
    if (this._isDisposed) return;
    for (const [, p] of this._pending) {
      clearTimeout(p.timer);
      try {
        p.reject(new Error('daemon shutting down'));
      } catch {
        // ignore — the awaiter may not have a catch handler attached yet.
      }
    }
    this._pending.clear();
    super.dispose();
  }
}
