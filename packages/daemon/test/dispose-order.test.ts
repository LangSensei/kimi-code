/**
 * Dispose-order observability (closes W4 STATUS observability gap).
 *
 * W4 enforced dispose order STRUCTURALLY via `InstantiationService._constructionOrder`
 * (`a.get(X)` records X) but didn't add a SIDE-EFFECT-RECORDING test that
 * actually verifies the array. W5.1 adds it now that we're inserting new
 * services into the dispose chain — a wrong insertion order would silently
 * break broker→logger emit safety.
 *
 * Test strategy: register a stub for every DI decorator the daemon uses,
 * where each stub's `dispose()` pushes its name to a shared `disposeOrder`
 * array. Touch each service in CONSTRUCTION order (matches `start.ts`), then
 * call `ix.dispose()`. Assert the recorded array is REVERSE of construction.
 *
 * Construction order under W5.2:
 *   ILogger → IRestGateway → IConnectionRegistry → ISessionClientsService →
 *   IEventBus → IApprovalBroker → IQuestionBroker → IWSGateway →
 *   IHarnessBridge
 *
 * Expected dispose order (reverse):
 *   IHarnessBridge → IWSGateway → IQuestionBroker → IApprovalBroker →
 *   IEventBus → ISessionClientsService → IConnectionRegistry → IRestGateway
 *   → ILogger
 *
 * The third (focused) test verifies SessionClients drops AFTER EventBus so
 * the bus has stopped publishing before its subscriber index goes away —
 * the same logic that protects WSGateway-before-brokers.
 */

import { describe, expect, it } from 'vitest';

import {
  InstantiationService,
  ServiceCollection,
  type IDisposable,
} from '@moonshot-ai/agent-core';
import { IApprovalBroker, IEventBus, IHarnessBridge, IQuestionBroker } from '@moonshot-ai/services';

import { IConnectionRegistry } from '../src/services/connection-registry';
import { ILogger } from '../src/services/logger';
import { IRestGateway } from '../src/services/rest-gateway';
import { ISessionClientsService } from '../src/services/session-clients';
import { IWSGateway } from '../src/services/ws-gateway';

/** Stub implementation whose `dispose()` records ordering. */
function makeRecorder<T>(name: string, sink: string[]): T & IDisposable {
  return {
    dispose(): void {
      sink.push(name);
    },
  } as T & IDisposable;
}

describe('Dispose order is reverse-of-construction (W5.1 closes W4 gap)', () => {
  it('records 9 services in exact reverse order', () => {
    const order: string[] = [];

    const services = new ServiceCollection(
      [ILogger, makeRecorder('ILogger', order)],
      [IRestGateway, makeRecorder('IRestGateway', order)],
      [IConnectionRegistry, makeRecorder('IConnectionRegistry', order)],
      [ISessionClientsService, makeRecorder('ISessionClientsService', order)],
      [IEventBus, makeRecorder('IEventBus', order)],
      [IApprovalBroker, makeRecorder('IApprovalBroker', order)],
      [IQuestionBroker, makeRecorder('IQuestionBroker', order)],
      [IWSGateway, makeRecorder('IWSGateway', order)],
      [IHarnessBridge, makeRecorder('IHarnessBridge', order)],
    );
    const ix = new InstantiationService(services);

    // Touch in CONSTRUCTION order so _constructionOrder reflects start.ts.
    ix.invokeFunction((a) => {
      a.get(ILogger);
      a.get(IRestGateway);
      a.get(IConnectionRegistry);
      a.get(ISessionClientsService);
      a.get(IEventBus);
      a.get(IApprovalBroker);
      a.get(IQuestionBroker);
      a.get(IWSGateway);
      a.get(IHarnessBridge);
    });

    ix.dispose();

    expect(order).toEqual([
      'IHarnessBridge',
      'IWSGateway',
      'IQuestionBroker',
      'IApprovalBroker',
      'IEventBus',
      'ISessionClientsService',
      'IConnectionRegistry',
      'IRestGateway',
      'ILogger',
    ]);
  });

  it('logger disposes LAST so broker dispose() can still emit log lines', () => {
    const order: string[] = [];
    const services = new ServiceCollection(
      [ILogger, makeRecorder('ILogger', order)],
      [IEventBus, makeRecorder('IEventBus', order)],
      [IHarnessBridge, makeRecorder('IHarnessBridge', order)],
    );
    const ix = new InstantiationService(services);
    ix.invokeFunction((a) => {
      a.get(ILogger);
      a.get(IEventBus);
      a.get(IHarnessBridge);
    });
    ix.dispose();
    // Verify logger is last regardless of order.
    expect(order[order.length - 1]).toBe('ILogger');
  });

  it('WSGateway disposes before brokers so brokers never emit on a live socket', () => {
    const order: string[] = [];
    const services = new ServiceCollection(
      [IEventBus, makeRecorder('IEventBus', order)],
      [IApprovalBroker, makeRecorder('IApprovalBroker', order)],
      [IQuestionBroker, makeRecorder('IQuestionBroker', order)],
      [IWSGateway, makeRecorder('IWSGateway', order)],
    );
    const ix = new InstantiationService(services);
    ix.invokeFunction((a) => {
      a.get(IEventBus);
      a.get(IApprovalBroker);
      a.get(IQuestionBroker);
      a.get(IWSGateway);
    });
    ix.dispose();
    expect(order.indexOf('IWSGateway')).toBeLessThan(order.indexOf('IEventBus'));
    expect(order.indexOf('IWSGateway')).toBeLessThan(order.indexOf('IApprovalBroker'));
    expect(order.indexOf('IWSGateway')).toBeLessThan(order.indexOf('IQuestionBroker'));
  });

  it('SessionClients disposes AFTER EventBus so the bus stops publishing before subscriber index drops', () => {
    const order: string[] = [];
    const services = new ServiceCollection(
      [ISessionClientsService, makeRecorder('ISessionClientsService', order)],
      [IEventBus, makeRecorder('IEventBus', order)],
    );
    const ix = new InstantiationService(services);
    ix.invokeFunction((a) => {
      a.get(ISessionClientsService);
      a.get(IEventBus);
    });
    ix.dispose();
    // EventBus disposes BEFORE SessionClients (reverse-of-construction):
    expect(order.indexOf('IEventBus')).toBeLessThan(order.indexOf('ISessionClientsService'));
  });
});
