/**
 * Runtime container for the DI subsystem. See `./README.md` (lands in W2.5)
 * for usage. Modelled after VSCode's `InstantiationService`; this commit
 * (W2.2) only ships the basic, single-level container — no `createChild`, no
 * `dispose`, no cycle detection. Those land in W2.3 / W2.4.
 */

import { SyncDescriptor } from './descriptors';
import type {
  IInstantiationService,
  ServiceCollectionLike,
  ServiceIdentifier,
  ServicesAccessor,
} from './instantiation';
import { ServiceCollection } from './serviceCollection';

export class InstantiationService implements IInstantiationService {
  /**
   * Cached instances per identifier. First `get(id)` constructs and caches;
   * subsequent calls return the same reference (singleton-per-container).
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  protected readonly _instances = new Map<ServiceIdentifier<any>, any>();

  constructor(public readonly services: ServiceCollection = new ServiceCollection()) {}

  invokeFunction<R>(fn: (accessor: ServicesAccessor) => R): R {
    const accessor: ServicesAccessor = {
      get: <T>(id: ServiceIdentifier<T>): T => this._getOrCreateInstance(id),
    };
    return fn(accessor);
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  createInstance<T>(ctor: new (...args: any[]) => T, ...rest: any[]): T {
    // W2.2: no constructor-injection — pure `new ctor(...rest)`. The
    // `@IFoo`-style ctor-arg decorator pipeline lands in a later phase.
    return new ctor(...rest);
  }

  createChild(_services: ServiceCollectionLike): IInstantiationService {
    throw new Error('createChild: not yet implemented in W2.2 (lands in W2.3)');
  }

  dispose(): void {
    throw new Error('dispose: not yet implemented in W2.2 (lands in W2.3)');
  }

  /**
   * Resolve an identifier to its cached instance, constructing on first
   * access from the `ServiceCollection` entry (a `SyncDescriptor` or a
   * pre-built instance).
   *
   * TODO(later phase): honour `SyncDescriptor.supportsDelayedInstantiation` by
   * returning a Proxy that defers construction until the first method call.
   * Today we treat Delayed as Eager.
   */
  protected _getOrCreateInstance<T>(id: ServiceIdentifier<T>): T {
    const cached = this._instances.get(id);
    if (cached !== undefined) {
      return cached as T;
    }
    const entry = this.services.get(id);
    if (entry === undefined) {
      throw new Error(`No service registered for identifier '${String(id)}'`);
    }
    let instance: T;
    if (entry instanceof SyncDescriptor) {
      // Eager construction with static args. Constructor-arg DI injection
      // lands in a later phase.
      instance = new entry.ctor(...entry.staticArguments) as T;
    } else {
      // Pre-built instance shorthand — accepted by `ServiceCollection`.
      instance = entry as T;
    }
    this._instances.set(id, instance);
    return instance;
  }
}
