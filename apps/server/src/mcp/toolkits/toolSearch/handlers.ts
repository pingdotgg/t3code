import * as Effect from "effect/Effect";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolExposure from "../../McpToolExposure.ts";
import { ToolSearchToolkit } from "./tools.ts";

export const layer = McpToolAccess.toLayer(ToolSearchToolkit, {
  tool_search: McpToolAccess.readsAsCaller(({ query }) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext.pipe(
        Effect.flatMap((current) =>
          McpInvocationContext.requireThreadScope(current, "tool_search"),
        ),
      );
      const exposure = yield* McpToolExposure.McpToolExposure;
      const tools = yield* exposure.search(scope.thread.providerSessionId, query, {
        mode: scope.toolExposure,
      });
      const omitted = exposure.countMatches(query, scope.toolExposure) - tools.length;
      return {
        tools,
        ...(omitted > 0
          ? {
              notice: `More tools matched than shown (${omitted} omitted). Search a more specific name.`,
            }
          : {}),
      };
    }),
  ),
});
