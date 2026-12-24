import { ORCHESTRATION_PROTOCOL_HEADER } from "@t3tools/contracts/environment";
import { APP_DEVELOPMENT_SCHEME, APP_SCHEME } from "@t3tools/shared/appIdentity";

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

// The T4 desktop window loads from t3everything://. Upstream t3code:// stays accepted so
// existing tests and a side-by-side T3 window can still reach this server.
export const DESKTOP_RENDERER_ORIGINS = [
  `${APP_SCHEME}://app`,
  `${APP_DEVELOPMENT_SCHEME}://app`,
  "t3code://app",
  "t3code-dev://app",
] as const;

/** MCP refuses every browser Origin with 403, so the browser CORS layer must not answer for it. */
export const MCP_HTTP_PATH = "/mcp";
