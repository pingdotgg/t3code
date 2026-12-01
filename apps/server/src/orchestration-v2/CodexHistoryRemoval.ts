import {
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2TurnItem,
  type ThreadId,
} from "@t3tools/contracts";
import type * as DateTime from "effect/DateTime";

const SYNC_ITEM_PREFIX = "codex-history:";

export function codexHistoryRemovalEvent(input: {
  readonly threadId: ThreadId;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly nativeTurnIds: ReadonlyArray<string>;
  readonly occurredAt: DateTime.Utc;
}):
  | Omit<Extract<OrchestrationV2DomainEvent, { type: "native-history.items-removed" }>, "id">
  | undefined {
  const { threadId, providerThread, turnItems, nativeTurnIds, occurredAt } = input;
  const nativeThread = providerThread.nativeThreadRef;
  if (
    providerThread.appThreadId !== threadId ||
    providerThread.driver !== "codex" ||
    nativeThread?.strength !== "strong" ||
    !nativeThread.nativeId
  ) {
    return undefined;
  }

  const nativeThreadPrefix = encodeURIComponent(nativeThread.nativeId) + ":";
  const mirrorPrefix =
    SYNC_ITEM_PREFIX + [threadId, providerThread.id].map(encodeURIComponent).join(":") + ":";
  const nativeTurns = new Set(nativeTurnIds.map((id) => encodeURIComponent(id)));
  const items = turnItems.flatMap((item) => {
    if (
      item.threadId !== threadId ||
      item.providerThreadId !== providerThread.id ||
      item.runId !== null ||
      !item.id.startsWith(mirrorPrefix) ||
      (item.type !== "user_message" && item.type !== "assistant_message")
    ) {
      return [];
    }
    const ref = item.nativeItemRef;
    const key = ref?.fingerprint;
    if (
      ref?.driver !== "codex" ||
      ref.strength !== "strong" ||
      !key?.startsWith(nativeThreadPrefix) ||
      nativeTurns.has(key.slice(nativeThreadPrefix.length))
    ) {
      return [];
    }
    return [{ turnItemId: item.id, messageId: item.messageId }];
  });

  const [first, ...rest] = items;
  if (first === undefined) return undefined;
  return {
    type: "native-history.items-removed",
    threadId,
    occurredAt,
    payload: { providerThreadId: providerThread.id, items: [first, ...rest] },
  };
}
