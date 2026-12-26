import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import {
  ProviderAdapterProtocolError,
  type ExternalProviderTurn,
} from "@t3tools/provider-core/server/ProviderAdapter";
import type { CodexAppServerClient } from "effect-codex-app-server/client";
import type { V2ThreadTurnsListResponse } from "effect-codex-app-server/schema";
import * as Effect from "effect/Effect";

export const externalReadError = (cause: unknown) =>
  new ProviderAdapterProtocolError({
    driver: ProviderDriverKind.make("codex"),
    detail: "Failed to read external Codex history",
    cause,
  });

// Never guess a boundary from text or time. A rewind, a partial page, or a different
// conversation must not turn old history into new messages. Bound the read under the send lock.
export const readExternalCodexTurns = Effect.fn("readExternalCodexTurns")(function* (
  client: Pick<CodexAppServerClient["Service"], "request">,
  threadId: string,
  afterTurnId: string,
) {
  // Check only IDs on ordinary resumes. In particular, avoid pulling a large tool transcript
  // for a thread that hasn't changed. Never import a suffix without locating its predecessor.
  const head = yield* client.request("thread/turns/list", {
    threadId,
    cursor: null,
    sortDirection: "desc",
    itemsView: "notLoaded",
    limit: 101,
  });
  const count = head.data.findIndex((turn) => turn.id === afterTurnId);
  if (count <= 0 || count > 100) return [];
  const turns: ExternalProviderTurn[] = [];
  const seen = new Set<string>();
  const cursors = new Set<string | null>();
  let cursor: string | null = null;
  let bytes = 0;
  let messageCount = 0;
  while (seen.size < count) {
    if (cursors.has(cursor)) return [];
    cursors.add(cursor);
    const page: V2ThreadTurnsListResponse = yield* client.request("thread/turns/list", {
      threadId,
      cursor,
      sortDirection: "desc",
      itemsView: "full",
      limit: Math.min(10, count - seen.size),
    });
    if (!page.data.length || seen.size + page.data.length > count) return [];
    for (const turn of page.data) {
      if (
        turn.id !== head.data[seen.size]?.id ||
        seen.has(turn.id) ||
        !turn.id.trim() ||
        turn.status === "inProgress" ||
        (turn.itemsView !== undefined && turn.itemsView !== "full")
      )
        return [];
      seen.add(turn.id);
      if (turn.status !== "completed") continue;
      const messages: Array<ExternalProviderTurn["messages"][number]> = [];
      for (const item of turn.items) {
        if (item.type !== "userMessage" && item.type !== "agentMessage") continue;
        const text =
          item.type === "agentMessage"
            ? item.text
            : item.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
        if (!text.trim()) continue;
        bytes += Buffer.byteLength(text);
        if (bytes > 2_000_000 || ++messageCount > 500 || !item.id.trim()) return [];
        messages.push({
          id: item.id,
          role: item.type === "userMessage" ? "user" : "assistant",
          text,
        });
      }
      // An injected transcript or a background wake is not a new user turn.
      if (messages[0]?.role !== "user" || messages[0].text.startsWith("Context handoff ("))
        continue;
      turns.push({
        id: turn.id,
        startedAt: turn.startedAt == null ? null : turn.startedAt * 1000,
        completedAt: turn.completedAt == null ? null : turn.completedAt * 1000,
        messages,
      });
    }
    cursor = page.nextCursor ?? null;
    if (cursor === null && seen.size < count) return [];
  }
  return turns.reverse();
});
