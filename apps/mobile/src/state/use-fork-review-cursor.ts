import {
  resolveQuestionCursor,
  type ThreadPendingUserInput,
} from "@t3tools/client-runtime/state/thread-requests";
import type { RuntimeRequestId } from "@t3tools/contracts";
import { useState } from "react";

// The cursor survives a return to chat. If the current request leaves the queue,
// continue at its position instead of opening the first card again.
export function useForkReviewCursor(
  scope: string,
  choices: readonly ThreadPendingUserInput[],
  inline: boolean,
) {
  const [cursor, setCursor] = useState({
    scope,
    id: choices[0]?.requestId ?? null,
    index: 0,
    open: false,
  });
  const same = cursor.scope === scope;
  const {
    id: preview,
    index,
    reviewing: open,
  } = resolveQuestionCursor(choices, {
    id: same ? cursor.id : null,
    index: same ? cursor.index : 0,
    reviewing: same && cursor.open,
  });
  if (!same || preview !== cursor.id || cursor.index !== index || cursor.open !== open) {
    setCursor({ scope, id: preview, index, open });
  }
  const selected = inline || open ? preview : null;
  const select = (id: RuntimeRequestId | null) => {
    if (id === null) {
      setCursor({ scope, id: preview, index, open: false });
      return;
    }
    const target = choices.findIndex((r) => r.requestId === id);
    setCursor({ scope, id, index: target < 0 ? index : target, open: true });
  };
  const move = (step: number) => {
    if (choices.length < 2) return;
    const next = (index + step + choices.length) % choices.length;
    setCursor({ scope, id: choices[next]!.requestId, index: next, open });
  };
  return { choices, index, selected, select, move };
}
