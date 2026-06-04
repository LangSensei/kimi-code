# `@moonshot-ai/agent-core` Dependency Injection Container

A VSCode-style DI container for the agent-core / daemon stack. Provides:

- **Service identifiers** — branded callable values minted by `createDecorator`.
- **Registration** — `ServiceCollection` (per-container) and `registerSingleton`
  (module-global registry).
- **Resolution** — `InstantiationService` with singleton-per-container
  semantics, scoped child containers (`createChild`), idempotent
  `dispose()`, and tree-wide cyclic-dependency detection.

The design intentionally mirrors VSCode's `vs/platform/instantiation` API so
the conceptual model carries over.

## Why this and not a DI library?

Two reasons:

1. **Zero runtime dependencies** — the container is ~200 LoC of plain
   TypeScript; pulling in `tsyringe` / `inversify` would dwarf the entire
   subsystem.
2. **Familiar shape** — most kimi-code contributors have seen VSCode's
   service pattern. Same identifier-as-decorator trick, same `accessor.get`
   call site idiom, same `createChild` scope story.

## Core concepts

| Term                  | Lives in                | Role                                                                |
| --------------------- | ----------------------- | ------------------------------------------------------------------- |
| `ServiceIdentifier<T>` | `createDecorator<T>()`  | Branded callable; serves as the `Map` key for resolution.           |
| `SyncDescriptor<T>`   | `descriptors.ts`        | Wraps a ctor + static args; constructed lazily by the container.    |
| `ServiceCollection`   | `serviceCollection.ts`  | Per-container map of id → (descriptor \| instance).                 |
| `InstantiationService`| `instantiationService.ts`| The runtime container: resolves, caches, scopes, disposes.         |
| `IDisposable` / `Disposable` | `lifecycle.ts`   | Teardown contract (services with a `dispose` method get called).    |
| `registerSingleton`   | `extensions.ts`         | Module-global registry consulted at bootstrap time.                 |

## Complete bootstrap example

The block below is the exact code exercised by
`packages/agent-core/test/di/extensions.test.ts`. Copy-paste into a script
runner and it works:

```ts
import {
  createDecorator,
  registerSingleton,
  getSingletonServiceDescriptors,
  InstantiationService,
  ServiceCollection,
  SyncDescriptor,
} from '@moonshot-ai/agent-core';

// 1. Declare a service interface and identifier.
interface ILogger {
  log(message: string): void;
}
const ILogger = createDecorator<ILogger>('logger');

// 2. Implement it.
class ConsoleLogger implements ILogger {
  log(message: string): void {
    // eslint-disable-next-line no-console
    console.log(`[log] ${message}`);
  }
}

// 3. Register at module load time.
registerSingleton(ILogger, ConsoleLogger);

// 4. At bootstrap, build the root container from the registry.
const services = new ServiceCollection(
  ...getSingletonServiceDescriptors().map(
    ([id, descriptor]) => [id, descriptor] as const,
  ),
);
const ix = new InstantiationService(services);

// 5. Use it via invokeFunction.
ix.invokeFunction((accessor) => {
  const logger = accessor.get(ILogger);
  logger.log('hello world');
});

// 6. Scoped child for per-request / per-session services.
interface IRequestContext {
  requestId: string;
}
const IRequestContext = createDecorator<IRequestContext>('requestContext');
class RequestContext implements IRequestContext {
  constructor(public readonly requestId: string) {}
}
const child = ix.createChild(
  new ServiceCollection([
    IRequestContext,
    new SyncDescriptor(RequestContext, ['req-123']),
  ]),
);
child.invokeFunction((accessor) => {
  // Child sees parent services transparently.
  accessor.get(ILogger).log(`handling ${accessor.get(IRequestContext).requestId}`);
});

// 7. Teardown — disposes children transitively, in reverse construction order.
ix.dispose();
```

## Pre-built instance shorthand

When you already have an instance and don't need lazy construction, register
it directly:

```ts
const services = new ServiceCollection([ILogger, new ConsoleLogger()]);
```

## Service composition (constructor-arg injection)

This phase does **not** ship `@IFoo`-style constructor injection. To compose
services for now, capture the accessor inside the ctor:

```ts
class Foo {
  constructor(
    private readonly _logger: ILogger,
    private readonly _clock: IClock,
  ) {}
}

const services = new ServiceCollection(
  [ILogger, new SyncDescriptor(ConsoleLogger)],
  [IClock, new SyncDescriptor(SystemClock)],
);
const ix = new InstantiationService(services);
const foo = ix.invokeFunction((a) =>
  ix.createInstance(Foo, a.get(ILogger), a.get(IClock)),
);
```

A later phase will add ctor-parameter decorators so the resolver can satisfy
dependencies automatically.

## Cycle detection

`InstantiationService` maintains a tree-wide construction stack on the root
container. If a ctor synchronously requests a service whose own ctor is
already mid-construction (directly via `A → A` or transitively via `A → B →
A`), the resolver throws `CyclicDependencyError` whose `path` reflects the
construction order including the repeated id at the end:

```ts
try {
  ix.invokeFunction((a) => a.get(IA));
} catch (e) {
  if (e instanceof CyclicDependencyError) {
    console.error(e.path); // ['A', 'B', 'A']
  }
}
```

Cycles that cross a parent/child boundary are caught because the stack lives
on the root.

## Lifecycle

- `dispose()` is idempotent.
- Children are torn down first (depth-first); then the container disposes
  its own cached instances in **reverse construction order**.
- Only instances with a `dispose()` method are called (duck-typed); pure
  data services need do nothing.
- `Disposable` base class is provided for the common "I own a stack of
  sub-disposables" case — `this._register(child)` returns the child and
  guarantees LIFO teardown.

## File layout

```
packages/agent-core/src/di/
├── README.md                ← you are here
├── index.ts                 ← public barrel (the only file you import from)
├── instantiation.ts         ← createDecorator + IInstantiationService interface
├── descriptors.ts           ← SyncDescriptor + InstantiationType enum
├── serviceCollection.ts     ← ServiceCollection
├── instantiationService.ts  ← runtime container (resolution + scopes + dispose)
├── lifecycle.ts             ← IDisposable + Disposable base class
├── errors.ts                ← CyclicDependencyError
└── extensions.ts            ← registerSingleton + getSingletonServiceDescriptors
```

Tests live under `packages/agent-core/test/di/`.
