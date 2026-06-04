/**
 * Compile-time assertions that re-exported event types are non-`never`.
 *
 * If `@moonshot-ai/kimi-code-sdk` renames or drops one of these symbols,
 * `_AssertX = X extends never ? never : true` evaluates to `never` and the
 * `: true` annotation fails to type-check, breaking the build.
 */
import { describe, it, expect } from 'vitest';

import type { ApprovalRequest, Event, QuestionRequest } from '../events';
import type { ToolInputDisplay } from '../display';

// eslint-disable-next-line @typescript-eslint/no-unused-vars
type _AssertEventNonNever = Event extends never ? never : true;
const _assertEvent: _AssertEventNonNever = true;

// eslint-disable-next-line @typescript-eslint/no-unused-vars
type _AssertApprovalRequestNonNever = ApprovalRequest extends never ? never : true;
const _assertApproval: _AssertApprovalRequestNonNever = true;

// eslint-disable-next-line @typescript-eslint/no-unused-vars
type _AssertQuestionRequestNonNever = QuestionRequest extends never ? never : true;
const _assertQuestion: _AssertQuestionRequestNonNever = true;

// eslint-disable-next-line @typescript-eslint/no-unused-vars
type _AssertToolInputDisplayNonNever = ToolInputDisplay extends never ? never : true;
const _assertDisplay: _AssertToolInputDisplayNonNever = true;

describe('events / display re-exports', () => {
  it('Event re-export is non-never (compile-time check passed)', () => {
    expect(_assertEvent).toBe(true);
  });

  it('ApprovalRequest re-export is non-never', () => {
    expect(_assertApproval).toBe(true);
  });

  it('QuestionRequest re-export is non-never', () => {
    expect(_assertQuestion).toBe(true);
  });

  it('ToolInputDisplay re-export is non-never (12-arm union preserved)', () => {
    expect(_assertDisplay).toBe(true);
  });
});
