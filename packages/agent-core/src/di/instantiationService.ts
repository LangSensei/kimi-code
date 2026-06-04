/**
 * Runtime container for the DI subsystem. See `./README.md` (lands in W2.5)
 * for usage. Modelled after VSCode's `InstantiationService`.
 *
 * - W2.2: basic single-level container.
 * - W2.3: `createChild` scopes + `dispose` lifecycle.
 * - W2.4: cyclic dependency detection (lands next commit).
 */

import { SyncDescriptor } from './descriptors';
import type {
  IInstantiationService,
  ServiceCollectionLike,
  ServiceIdentifier,
  ServicesAccessor,
} from './instantiation';
import type { IDisposable } from './lifecycle';
import { ServiceCollection } from './serviceCollection';

export class InstantiationService implements IInstantiationService {
  /** Parent container in the scope chain (root container has no parent). */
  protected readonly _parent: InstantiationService | null;

  /**
   * Cached instances per identifier. First `get(id)` constructs and caches;
   * subsequent calls return the same reference (singleton-per-container).
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  protected readonly _instances = new Map<ServiceIdentifier<any>, any>();

  /**
   * Order in which identifiers were first constructed in this container.
   * Used to teardown in reverse order on `dispose`.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  protected readonly _constructionOrder: ServiceIdentifier<any>[] = [];

  /** Live children created via `createChild`. Disposed transitively. */
  protected readonly _children = new Set<InstantiationService>();

  private _disposed = false;

  constructor(
    public readonly services: ServiceCollection = new ServiceCollection(),
    parent: InstantiationService | null = null,
  ) {
    this._parent = parent;
  }

  invokeFunction<R>(fn: (accessor: ServicesAccessor) => R): R {
    this._assertNotDisposed();
    const accessor: ServicesAccessor = {
      get: <T>(id: ServiceIdentifier<T>): T => this._getOrCreateInstance(id),
    };
    return fn(accessor);
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  createInstance<T>(ctor: new (...args: any[]) => T, ...rest: any[]): T {
    this._assertNotDisposed();
    // W2.3: still no constructor-injection — pure `new ctor(...rest)`. The
    // `@IFoo`-style ctor-arg decorator pipeline lands in a later phase.
    return new ctor(...rest);
  }

  /**
   * Create a scoped child container. The child sees parent registrations
   * transparently; if the child has its own registration for an id, it
   * shadows the parent for resolution. Construction always happens in the
   * owning container, so both child-as-seen-from-parent and parent-as-seen-
   * from-child have a single source of truth.
   */
  createChild(services: ServiceCollectionLike): IInstantiationService {
    this._assertNotDisposed();
    // Defensive: only accept real ServiceCollection instances. The
    // `ServiceCollectionLike` alias exists for the interface surface to avoid
    // a circular type import, but at runtime the child needs a real Map.
    if (!(services instanceof ServiceCollection)) {
      throw new TypeError(
        'createChild requires a ServiceCollection instance (got something else)',
      );
    }
    const child = new InstantiationService(services, this);
    this._children.add(child);
    return child;
  }

  /**
   * Tear down this container and all children. Disposes any cached instance
   * with a `dispose()` method, in REVERSE construction order. Idempotent: a
   * second call is a no-op. Also notifies parent if any (so parent can drop
   * its back-reference) and disposes children transitively.
   */
  dispose(): void {
    if (this._disposed) {
      return;
    }
    this._disposed = true;

    // 1) Dispose children first (depth-first). Iterating a Set we mutate is
    //    unsafe; snapshot then iterate.
    const childSnapshot = Array.from(this._children);
    this._children.clear();
    for (const child of childSnapshot) {
      try {
        child.dispose();
      } catch {
        // Continue tearing down siblings even if one throws.
      }
    }

    // 2) Dispose own instances in reverse construction order, duck-typed
    //    against the `IDisposable` shape.
    for (let i = this._constructionOrder.length - 1; i >= 0; i--) {
      const id = this._constructionOrder[i]!;
      const instance = this._instances.get(id);
      if (instance && typeof (instance as Partial<IDisposable>).dispose === 'function') {
        try {
          (instance as IDisposable).dispose();
        } catch {
          // Swallow: a single failed teardown shouldn't strand siblings.
        }
      }
    }
    this._instances.clear();
    this._constructionOrder.length = 0;

    // 3) Drop our back-reference from parent so parent doesn't double-dispose
    //    us later.
    if (this._parent) {
      this._parent._children.delete(this);
    }
  }

  /**
   * Resolve an identifier in the current container, walking up the parent
   * chain if not registered locally. Construction happens in the OWNING
   * container so its cache holds the singleton.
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

    const localEntry = this.services.get(id);
    if (localEntry === undefined) {
      // Not registered here — delegate to parent (which delegates to its
      // parent, etc.). The instance is cached in whichever container owns
      // the registration.
      if (this._parent) {
        return this._parent._getOrCreateInstance(id);
      }
      throw new Error(`No service registered for identifier '${String(id)}'`);
    }

    let instance: T;
    if (localEntry instanceof SyncDescriptor) {
      // Eager construction with static args. Constructor-arg DI injection
      // lands in a later phase.
      instance = new localEntry.ctor(...localEntry.staticArguments) as T;
    } else {
      // Pre-built instance shorthand — accepted by `ServiceCollection`.
      instance = localEntry as T;
    }
    this._instances.set(id, instance);
    this._constructionOrder.push(id);
    return instance;
  }

  private _assertNotDisposed(): void {
    if (this._disposed) {
      throw new Error('InstantiationService has been disposed');
    }
  }
}
