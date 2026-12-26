import { ORCHESTRATION_PROTOCOL_HEADER } from "@t3tools/contracts/environment";
import { CUE_DEVELOPMENT_PROTOCOL_SCHEME, CUE_PROTOCOL_SCHEME } from "@t3tools/shared/cueIdentity";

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
export const browserApiCorsExposedHeaders = ["etag", "content-range", "content-encoding"] as const;

export const DESKTOP_RENDERER_ORIGINS = [
  `${CUE_PROTOCOL_SCHEME}://app`,
  `${CUE_DEVELOPMENT_PROTOCOL_SCHEME}://app`,
] as const;

/** MCP refuses every browser Origin with 403, so the browser CORS layer must not answer for it. */
export const MCP_HTTP_PATH = "/mcp";
