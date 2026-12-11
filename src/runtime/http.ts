export const HTTP_STATUS = {
  OK: 200,
  BAD_REQUEST: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  METHOD_NOT_ALLOWED: 405,
  CONFLICT: 409,
  PRECONDITION_FAILED: 412,
  PAYLOAD_TOO_LARGE: 413,
  UNSUPPORTED_MEDIA_TYPE: 415,
  TOO_MANY_REQUESTS: 429,
  INTERNAL_SERVER_ERROR: 500,
  SERVER_ERROR_START: 500,
  SERVICE_UNAVAILABLE: 503,
} as const

/** Returns true when the HTTP status indicates a transient server error (5xx). */
export function isTransientServerError(status: number): boolean {
  return status >= HTTP_STATUS.SERVER_ERROR_START
}

/** Returns true when the status is retryable (429 or 5xx). */
export function isTransientHttpStatus(status: number): boolean {
  return status === HTTP_STATUS.TOO_MANY_REQUESTS || isTransientServerError(status)
}
