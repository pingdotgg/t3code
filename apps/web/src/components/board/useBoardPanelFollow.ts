import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { BoardCardId, EnvironmentId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { useEffect, useRef } from "react";

import { useRightPanelStore } from "../../rightPanelStore";
import { useBoard } from "../../state/board";
import { boardPathKey, useBoardUiStore } from "./boardUiStore";

/** A plan counts as just proposed for this long, so an old one waiting opens nothing. */
const FRESH_PLAN_MS = 2 * 60_000;

/**
 * When an agent in this thread proposes a plan, the thread's board panel opens on it, so the user
 * reads and takes it beside the chat. A revision opens it again.
 */
export function useBoardPlanFollow(ref: ScopedThreadRef | null): void {
  const board = useBoard();
  const handled = useRef(new Set<string>());
  const environmentId: EnvironmentId | null = ref?.environmentId ?? null;
  const threadId: ThreadId | null = ref?.threadId ?? null;
  const known = [...board.cards, ...board.drafts];
  const own =
    environmentId === null || threadId === null
      ? undefined
      : known.find(
          (card) =>
            card.environmentId === environmentId &&
            card.archivedAt === null &&
            card.threadIds.includes(threadId),
        );
  // The plan lands on the thread's card, or on its requirement when the thread is on a task.
  const requirementId = own === undefined ? null : (own.parentCardId ?? own.id);
  const planned = board.drafts.filter(
    (card) => card.environmentId === environmentId && card.parentCardId === requirementId,
  );
  const newest = planned.reduce<string | null>(
    (latest, card) => (latest === null || card.createdAt > latest ? card.createdAt : latest),
    null,
  );
  const planKey = requirementId === null || newest === null ? null : `${requirementId}@${newest}`;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens the panel once per newly proposed plan, through the right panel store
  useEffect(() => {
    if (environmentId === null || threadId === null || planKey === null || newest === null) {
      return;
    }
    if (handled.current.has(planKey)) return;
    handled.current.add(planKey);
    if (Date.now() - Date.parse(newest) > FRESH_PLAN_MS) return;
    const thread = scopeThreadRef(environmentId, threadId);
    const cardId = planKey.slice(0, planKey.lastIndexOf("@")) as BoardCardId;
    useBoardUiStore.getState().openCardDetail(boardPathKey(thread), { environmentId, cardId });
    useRightPanelStore.getState().open(thread, "board");
  }, [environmentId, threadId, planKey, newest]);
}
