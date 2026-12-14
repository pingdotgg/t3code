import {
  resolveQuestionCursor,
  type QuestionCursor,
} from "@t3tools/client-runtime/state/thread-requests";
import { useState } from "react";
import type { PendingUserInput } from "../../session-logic";
import { snoozedQuestionUntil } from "./ForkInboxSnooze.logic";

export function useForkInboxCursor(
  scope: string,
  requests: readonly PendingUserInput[],
  now: string,
) {
  const [cursor, setCursor] = useState<(QuestionCursor & { scope: string }) | null>(null);
  const time = Date.parse(now);
  const ready = requests.filter((request) => !snoozedQuestionUntil(request.questions[0], time));
  const current = cursor?.scope === scope ? cursor : null;
  const { index, id, reviewing } = resolveQuestionCursor(
    ready,
    current ?? { id: null, index: 0, reviewing: false },
  );
  if (cursor && (!current || current.id !== id || current.index !== index)) {
    setCursor(current && id ? { scope, id, index, reviewing } : null);
  }
  const move = (target: number, review: boolean) => {
    const next = ready[target];
    if (next) setCursor({ scope, id: next.requestId, index: target, reviewing: review });
  };
  return {
    selected: reviewing ? (id ?? null) : null,
    ready,
    index,
    move,
  };
}
