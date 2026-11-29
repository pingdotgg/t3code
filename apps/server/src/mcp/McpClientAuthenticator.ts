import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type { HttpServerRequest } from "effect/http";
import type * as McpInvocationContext from "./McpInvocationContext.ts";

export class McpClientAuthenticator extends Context.Service<
  McpClientAuthenticator,
  {
    readonly authenticate: (
      request: HttpServerRequest.HttpServerRequest,
    ) => Effect.Effect<McpInvocationContext.McpInvocationScope | undefined>;
  }
>()(
  // @effect-diagnostics-next-line deterministicKeys:off -- keep the public tag stable across the lazy split.
  "t3/mcp/McpHttpServer/McpClientAuthenticator",
) {}
