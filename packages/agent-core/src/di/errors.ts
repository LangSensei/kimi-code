/**
 * Errors raised by the DI subsystem.
 */

/**
 * Thrown when `_getOrCreateInstance` detects a cycle in the dependency
 * graph. `path` is the construction stack at the moment the cycle was
 * detected, in construction order (root → ... → repeated-id). The repeated
 * id appears at both ends so the cycle is visually obvious.
 */
export class CyclicDependencyError extends Error {
  constructor(public readonly path: ReadonlyArray<string>) {
    super(`Cyclic DI dependency detected: ${path.join(' → ')}`);
    this.name = 'CyclicDependencyError';
  }
}
