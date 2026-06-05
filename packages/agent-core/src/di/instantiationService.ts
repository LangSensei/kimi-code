/**
 * Runtime container for the DI subsystem. See `./README.md` (lands in W2.5)
 * for usage. Modelled after VSCode's `InstantiationService`.
 *
 * - W2.2: basic single-level container.
 * - W2.3: `createChild` scopes + `dispose` lifecycle.
 * - W2.4: cyclic dependency detection across the parent chain.
 */

import { SyncDescriptor } from './descriptors';
import { CyclicDependencyError } from './errors';
import {
  IInstantiationService as IInstantiationServiceDecorator,
  type IInstantiationService,
  type ServiceCollectionLike,
  type ServiceIdentifier,
  type ServicesAccessor,
} from './instantiation';
import type { IDisposable } from './lifecycle';
import { ServiceCollection } from './serviceCollection';

// #region -- tracing ---
//
// `Trace` is vendored verbatim from krow
// `packages/core/src/platform/instantiation/instantiationService.ts:7-83`
// (which in turn is the VSCode original). Currently nothing inside
// `InstantiationService` calls `traceInvocation` / `branch` / `traceCreation`;
// the wiring lands together with the Graph-based cycle detection in P1.1 so
// existing tests stay byte-for-byte identical in this commit. The class is
// installed now so P1.1 has a smaller diff and the `_enableTracing` flag is
// a stable construction-time setting.

// eslint-disable-next-line @typescript-eslint/no-unused-vars
const enum TraceType {
  None = 0,
  Creation = 1,
  Invocation = 2,
  Branch = 3,
}

export class Trace {

  static all = new Set<string>();

  private static readonly _None = new class extends Trace {
    constructor() { super(TraceType.None, null); }
    override stop() { }
    override branch() { return this; }
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  static traceInvocation(_enableTracing: boolean, fn: any): Trace {
    return !_enableTracing ? Trace._None : new Trace(TraceType.Invocation, fn.name || new Error().stack!.split('\n').slice(3, 4).join('\n'));
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  static traceCreation(_enableTracing: boolean, ctor: any): Trace {
    return !_enableTracing ? Trace._None : new Trace(TraceType.Creation, ctor.name);
  }

  private static _totals: number = 0;
  private readonly _start: number = Date.now();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private readonly _dep: [ServiceIdentifier<any>, boolean, Trace?][] = [];

  private constructor(
    readonly type: TraceType,
    readonly name: string | null
  ) { }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  branch(id: ServiceIdentifier<any>, first: boolean): Trace {
    const child = new Trace(TraceType.Branch, id.toString());
    this._dep.push([id, first, child]);
    return child;
  }

  stop() {
    const dur = Date.now() - this._start;
    Trace._totals += dur;

    let causedCreation = false;

    function printChild(n: number, trace: Trace) {
      const res: string[] = [];
      const prefix = new Array(n + 1).join('\t');
      for (const [id, first, child] of trace._dep) {
        if (first && child) {
          causedCreation = true;
          res.push(`${prefix}CREATES -> ${id}`);
          const nested = printChild(n + 1, child);
          if (nested) {
            res.push(nested);
          }
        } else {
          res.push(`${prefix}uses -> ${id}`);
        }
      }
      return res.join('\n');
    }

    const lines = [
      `${this.type === TraceType.Creation ? 'CREATE' : 'CALL'} ${this.name}`,
      `${printChild(1, this)}`,
      `DONE, took ${dur.toFixed(2)}ms (grand total ${Trace._totals.toFixed(2)}ms)`
    ];

    if (dur > 2 || causedCreation) {
      Trace.all.add(lines.join('\n'));
    }
  }
}

// #endregion

export class InstantiationService implements IInstantiationService {
  /** Phantom brand so the class satisfies the `IInstantiationService` interface. */
  declare readonly _serviceBrand: undefined;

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

  /**
   * Per-tree construction stack (only mutated/read on the ROOT container of
   * the tree). Tracks ids currently mid-construction across the entire
   * parent/child tree, so a cycle that crosses container boundaries is still
   * caught.
   *
   * Order matters: we keep an array (not a set) so the `path` reported by
   * `CyclicDependencyError` reflects the actual construction sequence.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private readonly _inProgress: ServiceIdentifier<any>[] = [];

  private _disposed = false;

  constructor(
    public readonly services: ServiceCollection = new ServiceCollection(),
    parent: InstantiationService | null = null,
    protected readonly _enableTracing: boolean = false,
  ) {
    this._parent = parent;
    // Self-register so `@IInstantiationService`-decorated ctor params resolve
    // to the live container that constructed them (krow / VSCode parity:
    // `instantiationService.ts:110`). Each container — root and every child
    // — stamps its OWN slot, so `child.invokeFunction(a => a.get(I)) === child`
    // even when the parent already registered itself.
    this.services.set(IInstantiationServiceDecorator, this);
  }

  invokeFunction<R>(fn: (accessor: ServicesAccessor) => R): R {
    this._assertNotDisposed();
    const accessor: ServicesAccessor = {
      get: <T>(id: ServiceIdentifier<T>): T => this._getOrCreateInstance(id),
    };
    return fn(accessor);
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  createInstance<T>(descriptor: SyncDescriptor<T>): T;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  createInstance<T>(ctor: new (...args: any[]) => T, ...rest: any[]): T;
  // Implementation. Two-way overload: either a `SyncDescriptor` packaging
  // ctor + static args (rest is appended after the static args) or a bare
  // `ctor` plus rest args. Constructor-arg `@IFoo` injection still lands in
  // P1.1 — this commit only widens the call shape.
  createInstance<T>(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ctorOrDescriptor: SyncDescriptor<T> | (new (...args: any[]) => T),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ...rest: any[]
  ): T {
    this._assertNotDisposed();
    if (ctorOrDescriptor instanceof SyncDescriptor) {
      const allArgs = [...ctorOrDescriptor.staticArguments, ...rest];
      return new ctorOrDescriptor.ctor(...allArgs) as T;
    }
    return new ctorOrDescriptor(...rest);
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
   * Cycle detection: a tree-wide in-progress stack lives on the ROOT
   * container, so cycles that cross container boundaries (e.g. parent has
   * `A→B`; child has `B→A`) are still caught. The stack mutation is
   * exception-safe via try/finally.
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

    // Cycle detection against the tree-wide stack.
    const root = this._root();
    if (root._inProgress.includes(id)) {
      // Construct the human path: existing stack + the repeated id at the end.
      const path = [...root._inProgress, id].map((x) => String(x));
      throw new CyclicDependencyError(path);
    }
    root._inProgress.push(id);
    try {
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
    } finally {
      // Pop only our own entry (use lastIndexOf to be robust even if a nested
      // recursion left something past us, though it shouldn't).
      const popIdx = root._inProgress.lastIndexOf(id);
      if (popIdx >= 0) {
        root._inProgress.splice(popIdx, 1);
      }
    }
  }

  /** Walk up to the tree root. Used for the shared in-progress stack. */
  private _root(): InstantiationService {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    let cur: InstantiationService = this;
    while (cur._parent) {
      cur = cur._parent;
    }
    return cur;
  }

  private _assertNotDisposed(): void {
    if (this._disposed) {
      throw new Error('InstantiationService has been disposed');
    }
  }
}
