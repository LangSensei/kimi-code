/**
 * Core DI types: service identifiers (decorators), accessor, and the public
 * `IInstantiationService` interface. Modelled after VSCode's
 * `InstantiationService`. Pure runtime / no Node deps.
 *
 * The container itself lives in `./instantiationService.ts`; this file only
 * defines the brands and contracts so `serviceCollection.ts` can stay free of
 * container code.
 */

/**
 * A branded identifier for a service. At the value level a `ServiceIdentifier`
 * is callable so it can stand in as a TypeScript parameter decorator in future
 * commits (`constructor(@ILogger logger: ILogger)`). The brand fields are
 * never read; they exist purely to keep the structural type unique per-id and
 * to carry the human-readable name for diagnostics.
 */
export interface ServiceIdentifier<T> {
  // Parameter-decorator callable signature (used by future
  // `@IFoo`-style ctor-arg decorators; this commit does not consume it).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  <U>(target: any, key: string | symbol, index: number): void;

  /** Human-readable diagnostic name passed to `createDecorator`. */
  readonly serviceName: string;

  /** Phantom marker so two decorators with different `T` are not assignable. */
  readonly $serviceMarker: { readonly _: T };
}

/**
 * Mints a unique service identifier. Each call returns a fresh callable with
 * a unique brand — calling `createDecorator('logger')` twice produces two
 * distinct identifiers (they share a name but not identity).
 */
export function createDecorator<T>(name: string): ServiceIdentifier<T> {
  // The unique brand lives on the function object itself; we never need
  // the symbol, only the function reference identity matters for Map keys.
  const id = function serviceDecorator<U>(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    _target: any,
    _key: string | symbol,
    _index: number,
  ): void {
    // No-op in this phase. Once `@IFoo`-injection lands we'll stash dependency
    // metadata on the target ctor here.
  } as ServiceIdentifier<T>;

  Object.defineProperty(id, 'serviceName', {
    value: name,
    enumerable: false,
    writable: false,
    configurable: false,
  });
  Object.defineProperty(id, '$serviceMarker', {
    // The marker object itself is unique per-call, which guarantees
    // structural uniqueness even between two decorators that happen to
    // share both `T` and `name`.
    value: { _: undefined as unknown as T },
    enumerable: false,
    writable: false,
    configurable: false,
  });
  Object.defineProperty(id, 'toString', {
    value: function toString(): string {
      return name;
    },
    enumerable: false,
    writable: false,
    configurable: false,
  });
  return id;
}

/**
 * The accessor handed to `invokeFunction(fn)` callbacks. The only way to
 * resolve a service from outside the container is via this object — which
 * makes it trivial to swap containers for testing.
 */
export interface ServicesAccessor {
  get<T>(id: ServiceIdentifier<T>): T;
}

/**
 * The runtime container. See `./instantiationService.ts` for the
 * implementation (lands in W2.2+).
 */
export interface IInstantiationService {
  invokeFunction<R>(fn: (accessor: ServicesAccessor) => R): R;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  createInstance<T>(ctor: new (...args: any[]) => T, ...rest: any[]): T;
  createChild(services: ServiceCollectionLike): IInstantiationService;
  dispose(): void;
}

/**
 * Structural alias to avoid a circular import with `./serviceCollection.ts`.
 * Anything `ServiceCollection`-shaped (set/get/has/forEach) satisfies this.
 */
export interface ServiceCollectionLike {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  set<T>(id: ServiceIdentifier<T>, instanceOrDescriptor: any): unknown;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  get<T>(id: ServiceIdentifier<T>): any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  has(id: ServiceIdentifier<any>): boolean;
  forEach(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    callback: (id: ServiceIdentifier<any>, value: any) => void,
  ): void;
}
