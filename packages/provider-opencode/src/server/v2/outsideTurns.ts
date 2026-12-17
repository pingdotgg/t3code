import { Session, type OpenCodeClient } from "@opencode/client/effect";
import type { ThreadId } from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";

import { OPENCODE_PROVIDER } from "../adapter.ts";

type SessionMessage = Effect.Success<ReturnType<OpenCodeClient["message"]["list"]>>["data"][number];

const PAGE_SIZE = 50;
// A rewind can remove the anchor. Stop after a bounded walk instead of reading a whole long chat.
const PAGE_LIMIT = 20;

/** T3 sends every prompt and steer under its own ids (see `turnPromptId` in `adapter.ts`). */
const isT3Prompt = (id: string) => id.startsWith("msg_t3_");

const textOf = (content: ReadonlyArray<{ readonly type: string; readonly text?: string }>) =>
  content.flatMap((part) => (part.type === "text" && part.text ? [part.text] : [])).join("\n");

/**
 * The messages of exchanges completed in the session after T3's prompt `afterPromptId`, oldest
 * first; none when that prompt is no longer in the session.
 */
export const readMessagesAfterPrompt = Effect.fn("OpenCode2.readMessagesAfterPrompt")(function* (
  client: OpenCodeClient,
  input: {
    readonly appThreadId: ThreadId;
    readonly sessionId: string;
    readonly afterPromptId: string;
  },
) {
  const newer: Array<SessionMessage> = [];
  let cursor: string | undefined;
  let found = false;
  for (let page = 0; page < PAGE_LIMIT && !found; page++) {
    const response = yield* client.message.list({
      sessionID: Session.ID.make(input.sessionId),
      ...(cursor === undefined ? { order: "desc" as const } : { cursor }),
      limit: PAGE_SIZE,
    });
    for (const message of response.data) {
      if (message.id === input.afterPromptId) {
        found = true;
        break;
      }
      newer.push(message);
    }
    const next = response.cursor.next;
    if (next === undefined || next === cursor || response.data.length === 0) break;
    cursor = next;
  }
  if (!found) return [];
  newer.reverse();

  const outside: Array<ProviderAdapter.ProviderAdapterOutsideMessage> = [];
  for (let start = 0; start < newer.length; start++) {
    const prompt = newer[start]!;
    if (prompt.type !== "user" || isT3Prompt(prompt.id)) continue;
    let end = start + 1;
    while (end < newer.length && newer[end]!.type !== "user") end++;
    // A steer sent mid-exchange opens its own group, so the exchange ends at the next idle.
    const idle = newer.slice(start).find((message) => message.type === "idle");
    if (idle?.type !== "idle" || idle.outcome !== "succeeded") continue;
    const exchange = newer.slice(start, end).flatMap((message) => {
      const text =
        message.type === "user"
          ? message.text.trim()
          : message.type === "assistant"
            ? textOf(message.content).trim()
            : "";
      if (text === "" || (message.type !== "user" && message.type !== "assistant")) return [];
      return [
        {
          // A fork can copy its source's messages, so the T3 thread is part of the id.
          id: IdAllocator.derive.messageFromProviderItem({
            driver: OPENCODE_PROVIDER,
            nativeItemId: [input.appThreadId, input.sessionId, message.id]
              .map(encodeURIComponent)
              .join(":"),
          }),
          nativeTurnId: prompt.id,
          role: message.type,
          text,
          createdAt: message.time.created,
        } satisfies ProviderAdapter.ProviderAdapterOutsideMessage,
      ];
    });
    outside.push(...exchange);
  }
  return outside;
});
