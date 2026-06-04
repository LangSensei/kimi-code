import { describe, expect, it } from 'vitest';

import { createDecorator } from '#/di/instantiation';

describe('createDecorator', () => {
  it('mints a unique brand per call even with the same name', () => {
    const A = createDecorator<{ x: 1 }>('logger');
    const B = createDecorator<{ x: 1 }>('logger');
    expect(A).not.toBe(B);
    // Map identity check: different keys must not collide.
    const m = new Map<unknown, string>();
    m.set(A, 'first');
    m.set(B, 'second');
    expect(m.get(A)).toBe('first');
    expect(m.get(B)).toBe('second');
    expect(m.size).toBe(2);
  });

  it('toString() returns the diagnostic name', () => {
    const ILogger = createDecorator<{ log(m: string): void }>('logger');
    expect(ILogger.toString()).toBe('logger');
    expect(String(ILogger)).toBe('logger');
  });

  it('exposes serviceName for diagnostics', () => {
    const ILogger = createDecorator<{ log(m: string): void }>('logger');
    expect(ILogger.serviceName).toBe('logger');
  });

  it('is callable as a parameter decorator (no-op signature)', () => {
    const IFoo = createDecorator<{ a: 1 }>('foo');
    // Should not throw when used in the parameter-decorator shape.
    // The real `@IFoo`-style consumption lands in a later phase; this only
    // asserts the callable signature is accepted.
    expect(() => (IFoo as unknown as (...args: unknown[]) => void)({}, 'k', 0)).not.toThrow();
  });
});
