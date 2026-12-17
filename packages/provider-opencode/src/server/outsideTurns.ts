import type { OpencodeClient } from "@opencode-ai/sdk/v2";
import type { OrchestrationV2TurnItem, ThreadId } from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { OPENCODE_PROVIDER } from "./adapter.ts";
import * as OpenCodeRuntime from "./OpenCodeRuntime.ts";
import { openCodeToolTurnItem } from "./toolItems.ts";

/** A finished tool call of an exchange made outside T3, for the work log of either generation. */
export function outsideToolWork(input: {
  readonly appThreadId: ThreadId;
  readonly sessionId: string;
  readonly nativeTurnId: string;
  readonly partId: string;
  readonly name: string;
  readonly toolInput: Record<string, unknown>;
  readonly output: string | undefined;
  readonly metadata: unknown;
  readonly failed: boolean;
  readonly title: string | null;
  readonly at: DateTime.Utc;
}): ProviderAdapter.ProviderAdapterOutsideWork {
  const item: OrchestrationV2TurnItem = openCodeToolTurnItem(
    {
      id: IdAllocator.derive.turnItemFromProviderItem({
        driver: OPENCODE_PROVIDER,
        nativeItemId: [input.appThreadId, input.sessionId, input.partId]
          .map(encodeURIComponent)
          .join(":"),
      }),
      threadId: input.appThreadId,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 0,
      status: input.failed ? "failed" : "completed",
      title: input.title,
      startedAt: input.at,
      completedAt: input.at,
      updatedAt: input.at,
    },
    {
      name: input.name,
      input: input.toolInput,
      output: input.output,
      completedMetadata: input.failed ? undefined : input.metadata,
    },
  );
  return { item, nativeTurnId: input.nativeTurnId };
}

type SessionEntry = NonNullable<
  Awaited<ReturnType<OpencodeClient["session"]["messages"]>>["data"]
>[number];

/**
 * OpenCode 1.x: the messages of exchanges completed in the session after T3's user message
 * `afterUserMessageId`, oldest first; none when that message is no longer in the session.
 */
export const readMessagesAfterUserMessage = Effect.fn("OpenCode.readMessagesAfterUserMessage")(
  function* (
    client: OpencodeClient,
    input: {
      readonly appThreadId: ThreadId;
      readonly sessionId: string;
      readonly afterUserMessageId: string;
    },
  ) {
    const response = yield* OpenCodeRuntime.runOpenCodeSdk("session.messages", (signal) =>
      client.session.messages({ sessionID: input.sessionId }, { signal }),
    );
    const entries: ReadonlyArray<SessionEntry> = response.data ?? [];
    const anchor = entries.findIndex(({ info }) => info.id === input.afterUserMessageId);
    if (anchor === -1) return [];
    const newer = entries.slice(anchor + 1);

    const outside: Array<
      ProviderAdapter.ProviderAdapterOutsideMessage | ProviderAdapter.ProviderAdapterOutsideWork
    > = [];
    // A user message sent while an earlier reply was still running is a steer of that turn.
    let busyUntil = -1;
    for (let start = 0; start < newer.length; start++) {
      const prompt = newer[start]!.info;
      if (prompt.role === "assistant") {
        busyUntil = Math.max(busyUntil, prompt.time.completed ?? Number.POSITIVE_INFINITY);
        continue;
      }
      if (prompt.time.created <= busyUntil) continue;
      let end = start + 1;
      while (end < newer.length && newer[end]!.info.role !== "user") end++;
      const replies = newer.slice(start + 1, end).map(({ info }) => info);
      const last = replies.at(-1);
      if (
        last?.role !== "assistant" ||
        last.time.completed === undefined ||
        last.error !== undefined ||
        last.finish === "tool-calls"
      )
        continue;
      for (const { info, parts } of newer.slice(start, end)) {
        const text = parts
          .flatMap((part) =>
            part.type === "text" && part.synthetic !== true && part.ignored !== true
              ? [part.text]
              : [],
          )
          .join("\n")
          .trim();
        const at = DateTime.makeUnsafe(info.time.created);
        if (text !== "")
          outside.push({
            // A fork can copy its source's messages, so the T3 thread is part of the id.
            id: IdAllocator.derive.messageFromProviderItem({
              driver: OPENCODE_PROVIDER,
              nativeItemId: [input.appThreadId, input.sessionId, info.id]
                .map(encodeURIComponent)
                .join(":"),
            }),
            nativeTurnId: prompt.id,
            role: info.role,
            text,
            createdAt: at,
          });
        for (const part of parts) {
          if (part.type !== "tool") continue;
          if (part.state.status !== "completed" && part.state.status !== "error") continue;
          outside.push(
            outsideToolWork({
              appThreadId: input.appThreadId,
              sessionId: input.sessionId,
              nativeTurnId: prompt.id,
              partId: part.id,
              name: part.tool,
              toolInput: part.state.input,
              output: part.state.status === "completed" ? part.state.output : part.state.error,
              metadata: part.state.metadata,
              failed: part.state.status === "error",
              title: part.state.status === "completed" ? (part.state.title ?? null) : null,
              at: DateTime.makeUnsafe(part.state.time.end ?? info.time.created),
            }),
          );
        }
      }
    }
    return outside;
  },
);
