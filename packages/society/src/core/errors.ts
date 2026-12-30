/**
 * Errors a society caller can act on, carrying the stable code and HTTP status the API and the
 * MCP server report.
 */

export type SocietyErrorCode =
  | "not_found"
  | "invalid_request"
  | "conflict"
  | "unauthorized"
  | "internal";

const STATUS_BY_CODE: Record<SocietyErrorCode, number> = {
  not_found: 404,
  invalid_request: 400,
  conflict: 409,
  unauthorized: 401,
  internal: 500,
};

export class SocietyError extends Error {
  readonly code: SocietyErrorCode;
  readonly statusCode: number;
  override readonly name = "SocietyError";

  constructor(code: SocietyErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.code = code;
    this.statusCode = STATUS_BY_CODE[code];
  }
}

export function isSocietyError(error: unknown): error is SocietyError {
  return error instanceof SocietyError;
}
