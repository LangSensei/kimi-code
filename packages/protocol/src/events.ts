/**
 * Event payload type re-exports from `@moonshot-ai/kimi-code-sdk`
 * (PLAN.md D2 / D3, SCHEMAS.md §4).
 *
 * **No runtime Zod schemas.** PLAN D3 ("高频事件走 unchecked path") forbids
 * double-writing event payload schemas. The TS types below are the SOT;
 * daemon WS handlers serialize them as-is with `snake_case` field naming
 * already enforced upstream.
 *
 * Symbol mapping (this prompt → node-sdk export name):
 *   - `Event`            → `Event` (re-exported from `@moonshot-ai/agent-core`)
 *   - `ApprovalRequest`  → `ApprovalRequest`
 *   - `QuestionRequest`  → `QuestionRequest`
 *
 * All three are exported from `packages/node-sdk/src/events.ts` via
 * `packages/node-sdk/src/index.ts:76` (`export * from '#/events'`), which
 * is the public surface this re-export pulls from.
 */
export type {
  ApprovalRequest,
  Event,
  QuestionRequest,
} from '@moonshot-ai/kimi-code-sdk';
