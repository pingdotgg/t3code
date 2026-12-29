import * as HttpClientError from "effect/http/HttpClientError";

// Extra CAs can fix untrusted chains; expiry/hostname failures report codes only.
export const UNTRUSTED_CERTIFICATE_CODES: ReadonlySet<string> = new Set([
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
]);

// fetch wraps Node error codes in generic TypeErrors.
export function transportErrorCode(error: unknown): string | undefined {
  if (!HttpClientError.isHttpClientError(error) || error.reason._tag !== "TransportError") {
    return undefined;
  }
  for (let cause = error.reason.cause, depth = 0; cause instanceof Error && depth < 3; depth += 1) {
    const code = "code" in cause ? cause.code : undefined;
    if (typeof code === "string" && /^[A-Z0-9_]{1,64}$/.test(code)) return code;
    cause = cause.cause;
  }
  return undefined;
}
