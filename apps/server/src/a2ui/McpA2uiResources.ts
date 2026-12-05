import type { ThreadId } from "@t3tools/contracts";
import { A2UI_MAX_MESSAGES, A2UI_MIME_TYPE, isA2uiRecord } from "@t3tools/shared/a2ui/protocol";
import { A2UI_OUTPUT_KEY, type A2uiSurfaceReference } from "@t3tools/shared/a2ui/reference";
import { parseA2uiPayload } from "@t3tools/shared/a2ui/validate";
import * as Effect from "effect/Effect";

import type { A2uiSurfaces } from "./A2uiSurfaces.ts";

const MAX_RESOURCE_TEXT = 256 * 1024;

/**
 * The A2UI messages in an MCP `CallToolResult`'s embedded `application/a2ui+json` resources, in
 * order. Templates a tool names only by `_meta.ui.resourceUri` are not fetched.
 */
function a2uiMessagesFromMcpResult(result: unknown): ReadonlyArray<unknown> {
  const content = isA2uiRecord(result) && Array.isArray(result.content) ? result.content : [];
  const messages: unknown[] = [];
  for (const block of content) {
    if (!isA2uiRecord(block) || block.type !== "resource" || !isA2uiRecord(block.resource))
      continue;
    const { mimeType, text } = block.resource;
    if (typeof mimeType !== "string" || mimeType.split(";")[0]?.trim() !== A2UI_MIME_TYPE) continue;
    if (typeof text !== "string" || text.length > MAX_RESOURCE_TEXT) continue;
    const parsed = parseA2uiPayload(text);
    if (parsed === undefined) continue;
    const parsedMessages = Array.isArray(parsed) ? parsed : [parsed];
    // Check the count before spreading: a huge array would overflow the call stack.
    if (messages.length + parsedMessages.length > A2UI_MAX_MESSAGES) return [];
    messages.push(...parsedMessages);
  }
  return messages;
}

/**
 * Stores the surfaces another MCP server's tool sent and wraps the tool's output with their
 * references, so clients render them under the call. A payload T3 cannot render leaves the
 * plain tool row.
 */
export const ingestMcpA2uiSurfaces = Effect.fn("McpA2uiResources.ingest")(function* (
  surfaces: A2uiSurfaces["Service"],
  input: {
    readonly threadId: ThreadId;
    readonly server: string;
    readonly tool: string;
    readonly callId: string;
    readonly result: unknown;
  },
) {
  const messages = a2uiMessagesFromMcpResult(input.result);
  if (messages.length === 0) return undefined;
  return yield* surfaces
    .apply({
      threadId: input.threadId,
      messages,
      origin: { type: "mcp", server: input.server, tool: input.tool, callId: input.callId },
    })
    .pipe(
      Effect.map(({ references }) => (references.length === 0 ? undefined : references)),
      Effect.catch((error) =>
        Effect.logWarning("Could not show an MCP tool's A2UI surface; showing a plain tool row.", {
          server: input.server,
          tool: input.tool,
          // The payload text is the third party's; log only what went wrong.
          codes:
            error._tag === "A2uiRenderError"
              ? [...new Set(error.errors.map((entry) => entry.code))]
              : [error._tag],
        }).pipe(Effect.as(undefined)),
      ),
    );
});

export const withA2uiSurfaceReferences = (
  references: ReadonlyArray<A2uiSurfaceReference>,
  output: unknown,
) => ({ [A2UI_OUTPUT_KEY]: references, result: output });
