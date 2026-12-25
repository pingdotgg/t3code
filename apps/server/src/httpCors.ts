import { ORCHESTRATION_PROTOCOL_HEADER } from "@t2code/contracts/environment";

export const browserApiCorsAllowedMethods = ["GET", "POST", "OPTIONS"] as const;
export const browserApiCorsAllowedHeaders = [
  "authorization",
  "b3",
  "traceparent",
  "content-type",
  "content-encoding",
  "dpop",
  "if-none-match",
  "if-modified-since",
  // Disk-image previews probe with a suffix range (`bytes=-512`), which is not CORS-safelisted.
  "range",
  ORCHESTRATION_PROTOCOL_HEADER,
] as const;
export const browserApiCorsExposedHeaders = [
  "accept-ranges",
  "content-range",
  "content-length",
  "content-encoding",
  "etag",
] as const;

export const DESKTOP_RENDERER_ORIGINS = ["t2code://app", "t2code-dev://app"] as const;

/** MCP refuses every browser Origin with 403, so the browser CORS layer must not answer for it. */
export const MCP_HTTP_PATH = "/mcp";
