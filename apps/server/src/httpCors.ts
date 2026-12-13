import { ORCHESTRATION_PROTOCOL_HEADER } from "@t3tools/contracts";
import {
  DESKTOP_DEVELOPMENT_SCHEME,
  DESKTOP_PRODUCTION_SCHEME,
} from "@t3tools/shared/desktopScheme";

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
  ORCHESTRATION_PROTOCOL_HEADER,
] as const;
export const browserApiCorsExposedHeaders = ["etag"] as const;

export const DESKTOP_RENDERER_ORIGINS = [
  `${DESKTOP_PRODUCTION_SCHEME}://app`,
  `${DESKTOP_DEVELOPMENT_SCHEME}://app`,
] as const;

/** MCP refuses every browser Origin with 403, so the browser CORS layer must not answer for it. */
export const MCP_HTTP_PATH = "/mcp";

/** Local context-agent model bridge is loopback-only and refuses every browser Origin with 403. */
export const CONTEXT_AGENT_BRIDGE_PATH = "/api/context-agent/bridge";
