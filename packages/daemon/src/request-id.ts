import { ulid } from 'ulid';

const REQUEST_ID_HEADER = 'x-request-id';

/**
 * Resolve the request_id for a request: use client-supplied `X-Request-Id`
 * verbatim if present, otherwise mint `req_<26-char ULID>`. See PLAN.md §P7.
 */
export function resolveRequestId(headers: Record<string, string | string[] | undefined>): string {
  const raw = headers[REQUEST_ID_HEADER];
  const supplied = Array.isArray(raw) ? raw[0] : raw;
  if (typeof supplied === 'string' && supplied.length > 0) {
    return supplied;
  }
  return `req_${ulid()}`;
}
