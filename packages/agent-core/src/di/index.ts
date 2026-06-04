/**
 * Barrel for `@moonshot-ai/agent-core` DI subsystem. This file is the only
 * surface that should be imported from outside the `di/` directory.
 *
 * Modelled after VSCode's `vs/platform/instantiation`. See `./README.md` for
 * usage (lands in W2.5).
 */

export type {
  IInstantiationService,
  ServiceIdentifier,
  ServicesAccessor,
  ServiceCollectionLike,
} from './instantiation';
export { createDecorator } from './instantiation';
export { InstantiationType, SyncDescriptor } from './descriptors';
export { ServiceCollection } from './serviceCollection';
export { InstantiationService } from './instantiationService';
export { Disposable } from './lifecycle';
export type { IDisposable } from './lifecycle';
export { CyclicDependencyError } from './errors';
export {
  registerSingleton,
  getSingletonServiceDescriptors,
  _clearRegistryForTests,
} from './extensions';
