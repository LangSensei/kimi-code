/**
 * Feishu-style response envelope.
 *
 * All REST responses share this shape — HTTP status is always 200, business
 * outcome lives in `code`. See PLAN.md §P1.
 */
export interface Envelope<T> {
  code: number;
  msg: string;
  data: T | null;
  request_id: string;
}

export function okEnvelope<T>(data: T, requestId: string): Envelope<T> {
  return { code: 0, msg: 'success', data, request_id: requestId };
}

export function errEnvelope(code: number, msg: string, requestId: string): Envelope<null> {
  return { code, msg, data: null, request_id: requestId };
}
