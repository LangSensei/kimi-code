/**
 * `DaemonQuestionBroker` (W4.4 / P0.14) — W4 stub impl of `IQuestionBroker`.
 *
 * Mirrors `DaemonApprovalBroker` with one addition: `dismiss(id)` settles the
 * pending Promise with `null` per SCHEMAS.md §6.3 (Question has tri-state
 * outcome; Approval is binary, hence approval has no dismiss).
 *
 * Correlation id: SCHEMAS.md §6.2 says `QuestionRequest` uses
 * `turnId+toolCallId` today, evolving to a dedicated `question_id` in Chain 6
 * (W8). For Stage 1 stub we use `toolCallId` if present, else a fresh ULID.
 */

import { ulid } from 'ulid';

import { Disposable } from '@moonshot-ai/agent-core';
import { IQuestionBroker, IEventBus, type QuestionRequest, type QuestionResult } from '@moonshot-ai/services';

import type { ILogger } from './logger.js';

// eslint-disable-next-line @typescript-eslint/no-unused-vars
const _typeAnchor: typeof IQuestionBroker = IQuestionBroker;

interface PendingQuestion {
  resolve: (r: QuestionResult) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

export const QUESTION_DEFAULT_TIMEOUT_MS = 60_000;

export interface DaemonQuestionBrokerOptions {
  timeoutMs?: number;
}

export class DaemonQuestionBroker extends Disposable implements IQuestionBroker {
  private readonly _pending = new Map<string, PendingQuestion>();
  private readonly _timeoutMs: number;

  constructor(
    private readonly logger: ILogger,
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- W8.2 will use this
    private readonly _eventBus: IEventBus,
    options: DaemonQuestionBrokerOptions = {},
  ) {
    super();
    this._timeoutMs = options.timeoutMs ?? QUESTION_DEFAULT_TIMEOUT_MS;
  }

  async request(
    req: QuestionRequest & { sessionId: string; agentId: string },
  ): Promise<QuestionResult> {
    if (this._isDisposed) {
      throw new Error('question broker disposed');
    }
    const id = (req as { toolCallId?: string }).toolCallId ?? ulid();
    this.logger.info(
      { questionId: id, sessionId: req.sessionId, agentId: req.agentId },
      'question pending (stub)',
    );

    return await new Promise<QuestionResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(id);
        reject(new Error(`question ${id} timed out after ${this._timeoutMs}ms`));
      }, this._timeoutMs);
      timer.unref?.();
      this._pending.set(id, { resolve, reject, timer });
    });
  }

  resolve(id: string, response: QuestionResult): void {
    const p = this._pending.get(id);
    if (!p) return;
    clearTimeout(p.timer);
    this._pending.delete(id);
    p.resolve(response);
  }

  /**
   * User closed the question panel without answering. Resolve with `null`
   * (== `dismissedQuestionResult()` per SCHEMAS.md §6.3). This is the
   * canonical "no answer" path — the agent treats `null` as a dismiss.
   */
  dismiss(id: string): void {
    const p = this._pending.get(id);
    if (!p) return;
    clearTimeout(p.timer);
    this._pending.delete(id);
    p.resolve(null);
  }

  override dispose(): void {
    if (this._isDisposed) return;
    for (const [, p] of this._pending) {
      clearTimeout(p.timer);
      try {
        p.reject(new Error('daemon shutting down'));
      } catch {
        // ignore — see approval-broker.ts for rationale
      }
    }
    this._pending.clear();
    super.dispose();
  }
}
