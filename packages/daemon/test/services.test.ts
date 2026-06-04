/**
 * Service stubs (W4.4 / P0.14) — broker unit tests.
 *
 * Hermetic: we wire a real `InstantiationService` with stub `ILogger` impl,
 * exercise `request` / `resolve` / `dismiss` / `dispose` directly. No
 * HarnessBridge needed for the broker behavior tests — that's covered by
 * `start.test.ts`'s end-to-end and `bridge.test.ts` in the services package.
 *
 * Timing: we override `timeoutMs` to a small value (50ms) so a real timer fires
 * within the test rather than waiting 60s. `vi.useFakeTimers` would also
 * work but is heavier and forces every consumer's Promise into manual flushing.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  InstantiationService,
  ServiceCollection,
  type ApprovalResponse,
  type QuestionResult,
} from '@moonshot-ai/agent-core';
import {
  IApprovalBroker,
  IEventBus,
  IQuestionBroker,
  type IEventBus as IEventBusT,
} from '@moonshot-ai/services';

import { DaemonApprovalBroker } from '../src/services/approval-broker';
import { DaemonEventBus } from '../src/services/event-bus';
import { ILogger, type ILogger as ILoggerT } from '../src/services/logger';
import { DaemonQuestionBroker } from '../src/services/question-broker';

/** No-op logger that satisfies `ILogger` without pulling pino. */
class TestLogger implements ILoggerT {
  info(): void {}
  warn(): void {}
  error(): void {}
  debug(): void {}
  child(): ILoggerT {
    return this;
  }
}

let ix: InstantiationService;
let testLogger: TestLogger;

beforeEach(() => {
  testLogger = new TestLogger();
  const collection = new ServiceCollection([ILogger, testLogger]);
  ix = new InstantiationService(collection);
});

afterEach(() => {
  ix.dispose();
});

describe('DaemonEventBus (stub)', () => {
  it('queues published events and drains them on demand', () => {
    const bus = new DaemonEventBus(testLogger);
    const ev1 = { type: 'session.created', sessionId: 's1' } as unknown as Parameters<
      IEventBusT['publish']
    >[0];
    const ev2 = { type: 'message.added', sessionId: 's1' } as unknown as Parameters<
      IEventBusT['publish']
    >[0];
    bus.publish(ev1);
    bus.publish(ev2);
    expect(bus._drainForTest()).toEqual([ev1, ev2]);
    // Second drain returns empty — the queue was reset.
    expect(bus._drainForTest()).toEqual([]);
    bus.dispose();
  });

  it('post-dispose publish is a no-op', () => {
    const bus = new DaemonEventBus(testLogger);
    bus.dispose();
    bus.publish({ type: 'session.created' } as unknown as Parameters<IEventBusT['publish']>[0]);
    expect(bus._drainForTest()).toEqual([]);
  });
});

describe('DaemonApprovalBroker (stub)', () => {
  it('settles request() via resolve(id, response) using toolCallId as the key', async () => {
    const broker = new DaemonApprovalBroker(testLogger);
    const pending = broker.request({
      sessionId: 'sess_1',
      agentId: 'agent_1',
      toolCallId: 'tc_approval_1',
    } as Parameters<typeof broker.request>[0]);

    const response: ApprovalResponse = { decision: 'approved' };
    broker.resolve('tc_approval_1', response);
    await expect(pending).resolves.toEqual(response);

    broker.dispose();
  });

  it('rejects with timeout error after the configured timeoutMs', async () => {
    const broker = new DaemonApprovalBroker(testLogger, { timeoutMs: 30 });
    const pending = broker.request({
      sessionId: 'sess_1',
      agentId: 'agent_1',
      toolCallId: 'tc_timeout',
    } as Parameters<typeof broker.request>[0]);

    await expect(pending).rejects.toThrow(/timed out after 30ms/);
    broker.dispose();
  });

  it('dispose rejects all pending requests with "daemon shutting down"', async () => {
    const broker = new DaemonApprovalBroker(testLogger);
    const p1 = broker.request({
      sessionId: 's',
      agentId: 'a',
      toolCallId: 'tc_a',
    } as Parameters<typeof broker.request>[0]);
    const p2 = broker.request({
      sessionId: 's',
      agentId: 'a',
      toolCallId: 'tc_b',
    } as Parameters<typeof broker.request>[0]);

    broker.dispose();
    await expect(p1).rejects.toThrow(/daemon shutting down/);
    await expect(p2).rejects.toThrow(/daemon shutting down/);
  });

  it('resolve() for an unknown id is a no-op', () => {
    const broker = new DaemonApprovalBroker(testLogger);
    // Doesn't throw.
    broker.resolve('does-not-exist', { decision: 'approved' });
    broker.dispose();
  });
});

describe('DaemonQuestionBroker (stub)', () => {
  it('settles request() via resolve(id, answers)', async () => {
    const broker = new DaemonQuestionBroker(testLogger);
    const pending = broker.request({
      sessionId: 's',
      agentId: 'a',
      toolCallId: 'tc_q1',
    } as Parameters<typeof broker.request>[0]);

    const response: QuestionResult = { answers: { x: 'y' } };
    broker.resolve('tc_q1', response);
    await expect(pending).resolves.toEqual(response);

    broker.dispose();
  });

  it('dismiss(id) resolves the Promise with null per SCHEMAS §6.3', async () => {
    const broker = new DaemonQuestionBroker(testLogger);
    const pending = broker.request({
      sessionId: 's',
      agentId: 'a',
      toolCallId: 'tc_dismiss',
    } as Parameters<typeof broker.request>[0]);

    broker.dismiss('tc_dismiss');
    await expect(pending).resolves.toBeNull();
    broker.dispose();
  });

  it('dispose rejects pending question Promises', async () => {
    const broker = new DaemonQuestionBroker(testLogger);
    const pending = broker.request({
      sessionId: 's',
      agentId: 'a',
      toolCallId: 'tc_q_dispose',
    } as Parameters<typeof broker.request>[0]);

    broker.dispose();
    await expect(pending).rejects.toThrow(/daemon shutting down/);
  });
});

describe('DI graph — broker resolution through the container', () => {
  it('resolves broker decorators against the same instances registered in the collection', () => {
    const eventBus = new DaemonEventBus(testLogger);
    const approval = new DaemonApprovalBroker(testLogger);
    const question = new DaemonQuestionBroker(testLogger);

    // We don't need a HarnessBridge for this — just check the wiring symmetry.
    const collection = new ServiceCollection(
      [ILogger, testLogger],
      [IEventBus, eventBus],
      [IApprovalBroker, approval],
      [IQuestionBroker, question],
    );
    const localIx = new InstantiationService(collection);
    localIx.invokeFunction((a) => {
      expect(a.get(IEventBus)).toBe(eventBus);
      expect(a.get(IApprovalBroker)).toBe(approval);
      expect(a.get(IQuestionBroker)).toBe(question);
      expect(a.get(ILogger)).toBe(testLogger);
    });
    localIx.dispose();
  });
});
