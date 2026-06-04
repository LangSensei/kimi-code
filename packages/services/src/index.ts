/**
 * `@moonshot-ai/services` — in-process service container for the kimi-code
 * daemon. Houses broker interfaces (reverse-RPC: KimiCore → daemon) and the
 * `HarnessBridge` that owns the in-process `KimiCore` instance.
 *
 * Positive `IXxxService` interfaces (e.g. `ISessionService`) land per Chain
 * in Phase 1; W3 ships only the broker (reverse) side + the bridge shell.
 */

export * from './interfaces';
export { BridgeClientAPI } from './bridge/bridge-client-api';
export type { BridgeClientAPIDeps } from './bridge/bridge-client-api';
export {
  HarnessBridge,
  IHarnessBridge,
  type HarnessBridgeOptions,
  type HarnessRPC,
} from './bridge/harness-bridge';
export {
  defaultServicesModule,
  type ServiceModuleEntry,
} from './module';
export {
  SessionServiceImpl,
  toProtocolSession,
} from './impls/session-service-impl';
export {
  MessageServiceImpl,
  deriveMessageId,
  parseMessageId,
  toProtocolMessage,
} from './impls/message-service-impl';
export { PromptServiceImpl } from './impls/prompt-service-impl';
export type {
  SyntheticPromptAbortedEvent,
  SyntheticPromptCompletedEvent,
} from './impls/prompt-service-impl';
// NOTE: `registerHarnessBridge` (./bridge/lifecycle.ts) is intentionally not
// re-exported. `defaultServicesModule()` is the canonical wiring path; the
// registry-style helper exists only for legacy side-effect-on-import contexts.
