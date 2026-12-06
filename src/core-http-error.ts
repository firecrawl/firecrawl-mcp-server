import { SdkError } from 'firecrawl';

/**
 * A failed answer from Core on a path that does not go through the SDK. The
 * status travels with the error so a credential rejection stays recognisable
 * wherever it was raised, rather than being inferred from a message string.
 */
export class CoreHttpError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(message: string, status: number, code?: unknown) {
    super(message);
    this.name = 'CoreHttpError';
    this.status = status;
    this.code = typeof code === 'string' ? code : undefined;
  }
}

const API_CODE = /^[A-Za-z][A-Za-z0-9_]{2,63}$/;
// Node and axios transport codes (ECONNRESET, ERR_BAD_REQUEST) name the
// transport, not the failure, so they never stand in for an API code.
const TRANSPORT_CODE =
  /^(?:ERR_[A-Z0-9_]+|ECONN[A-Z]+|ETIMEDOUT|ENOTFOUND|EPIPE|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH)$/;

const STATUS_CODES: Readonly<Record<number, string>> = {
  400: 'invalid_request',
  401: 'unauthorized',
  402: 'insufficient_credits',
  403: 'forbidden',
  404: 'not_found',
  408: 'timeout',
  409: 'conflict',
  413: 'payload_too_large',
  422: 'invalid_request',
  429: 'rate_limited',
};

// The API refuses a site it does not serve with text written for a person: an
// apology and a sales contact. An agent gets the reason and what to do instead.
const UNSUPPORTED_SITE = /we do not support this site/i;
const UNSUPPORTED_SITE_MESSAGE =
  "Firecrawl can't scrape this site because it is currently not supported. Check Alexandria for a relevant provider if available, or use another source.";

export type ApiErrorDetails = {
  code: string;
  status: number;
  message: string;
  retryAfterSeconds?: number;
};

function retryAfterSeconds(details: unknown, message: string): number | undefined {
  const body = (details ?? {}) as { retryAfterSeconds?: unknown; retry_after_seconds?: unknown };
  const value = body.retryAfterSeconds ?? body.retry_after_seconds;
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  const match = /retry after (\d+)\s*s(?:ec(?:ond)?s?)?\b/i.exec(message);
  return match && Number(match[1]) > 0 ? Number(match[1]) : undefined;
}

/**
 * The machine-readable shape of a failed Firecrawl API request, for a
 * CoreHttpError or an SDK error with an HTTP status: the API's own error code
 * when the response supplies one, else a name for the status. Undefined for any other
 * error, such as a bug, a network error or an error an embedder's tool throws.
 * The API answers some failed requests, such as a scrape whose host has no DNS
 * record, with 200 and `success: false`; either error type can carry the API's
 * code, and that counts as a failed request too.
 */
export function apiErrorDetails(error: unknown): ApiErrorDetails | undefined {
  if (!(error instanceof CoreHttpError || error instanceof SdkError)) return undefined;
  const status = error.status;
  if (status === undefined) return undefined;
  const sdk = error instanceof SdkError ? error : undefined;
  const apiCode =
    error.code && API_CODE.test(error.code) && !TRANSPORT_CODE.test(error.code) ? error.code : undefined;
  const answeredFailure = status >= 200 && status < 300 && apiCode !== undefined;
  if ((status < 400 || status >= 600) && !answeredFailure) return undefined;
  if (UNSUPPORTED_SITE.test(error.message)) {
    return { code: 'unsupported_site', status, message: UNSUPPORTED_SITE_MESSAGE };
  }
  const retryAfter = retryAfterSeconds(sdk?.details, error.message);
  return {
    code: apiCode ?? STATUS_CODES[status] ?? (status >= 500 ? 'server_error' : `http_${status}`),
    status,
    message: error.message,
    ...(retryAfter !== undefined ? { retryAfterSeconds: retryAfter } : {}),
  };
}

const NETWORK_CODE =
  /^(?:ECONN[A-Z]+|ETIMEDOUT|ENOTFOUND|EPIPE|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|UND_ERR_SOCKET|UND_ERR_(?:CONNECT|HEADERS|BODY)_TIMEOUT)$/;
const TIMEOUT_CODE = /^(?:ECONNABORTED|ETIMEDOUT|UND_ERR_(?:CONNECT|HEADERS|BODY)_TIMEOUT)$/;

/**
 * The shape of a request that never got an answer: the connection was refused,
 * reset or timed out, so there is no status and no message from the server it
 * called. Axios and the SDK put the transport code on the error, and `fetch`
 * puts it on the error's cause. Undefined for any other error.
 */
export function networkErrorDetails(error: unknown): { code: string; message: string } | undefined {
  if (!(error instanceof Error) || (error as { status?: unknown }).status !== undefined) return undefined;
  const code = [error, error.cause]
    .map((source) => (source as { code?: unknown } | undefined)?.code)
    .find((value): value is string => typeof value === 'string' && NETWORK_CODE.test(value));
  if (!code) return undefined;
  return {
    code: TIMEOUT_CODE.test(code) ? 'timeout' : 'network_error',
    message: `The connection failed before an answer arrived (${code}), so it is not known whether the request ran. A read such as a scrape or search can be sent again as it is; for a call that creates or changes something, check whether it took effect before sending it again.`,
  };
}
