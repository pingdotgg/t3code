import * as Effect from "effect/Effect";
import * as McpSchema from "effect/ai/McpSchema";
import {
  McpInvocationContext,
  McpToolAccess,
  resultToolkitRegistration,
} from "../../../../apps/server/src/extensionApi.ts";
import { ReleaseService } from "./ReleaseService.ts";
import { ReleaseToolkit } from "./ReleaseToolDefinitions.ts";

const handlers = McpToolAccess.toLayer(
  ReleaseToolkit,
  Effect.gen(function* () {
    const releases = yield* ReleaseService;
    return {
      thread_deploy: McpToolAccess.writes(() =>
        Effect.gen(function* () {
          const invocation = yield* McpInvocationContext;
          if (!invocation.thread) {
            return new McpSchema.CallToolResult({
              isError: true,
              content: [{ type: "text", text: "Deploy needs a calling thread." }],
            });
          }
          const job = yield* releases.start({
            kind: "deploy",
            threadId: invocation.thread.threadId,
          });
          return new McpSchema.CallToolResult({
            content: [
              {
                type: "text",
                text: `Deploy started (${job.id}). It merges to main first, then deploys; the result is posted to this thread when it finishes.`,
              },
            ],
          });
        }).pipe(
          Effect.catch((error) =>
            Effect.succeed(
              new McpSchema.CallToolResult({
                isError: true,
                content: [{ type: "text", text: `Couldn't start the deploy: ${error.message}` }],
              }),
            ),
          ),
        ),
      ),
    };
  }),
);

export const ReleaseMcpToolsLive = resultToolkitRegistration(ReleaseToolkit, handlers);
