/**
 * `@moonshot-ai/services` — in-process service container for the kimi-code
 * daemon. Houses broker interfaces (reverse-RPC: KimiCore → daemon) and the
 * `HarnessBridge` that owns the in-process `KimiCore` instance.
 *
 * Positive `IXxxService` interfaces (e.g. `ISessionService`) land per Chain
 * in Phase 1; W3 ships only the broker (reverse) side + the bridge shell.
 */

export * from './interfaces';
