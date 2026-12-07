import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { PullRequestRef, ScopedThreadRef } from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useGT } from "gt-react";
import { MessageSquareShareIcon } from "lucide-react";

import type { ComposerThreadTarget } from "~/composerDraftStore";
import { useQuietThreadShell } from "~/state/entities";
import { ITEM_ICON_CLASS, type CommandPaletteActionItem } from "../CommandPalette.logic";
import { ThreadDetailsControl } from "../chat/ThreadDetailsControl";
import { useReviewAsk } from "./useReviewAskBanner";

type RowReference = Pick<PullRequestRef, "host" | "repository" | "number"> | null | undefined;

/** Opens the editor from a pull request row, or null when that row cannot ask for review. */
export function useReviewAskRowEntry(
  composerTarget: ComposerThreadTarget | undefined,
  reference: RowReference,
): (() => void) | null {
  const threadRef = typeof composerTarget === "object" ? composerTarget : null;
  const thread = useQuietThreadShell(threadRef);
  const state = useReviewAsk(threadRef, thread?.pullRequests);
  const { link } = state;
  if (
    !state.entryAvailable ||
    link === undefined ||
    reference == null ||
    reference.number !== link.number ||
    reference.repository !== link.repository
  ) {
    return null;
  }
  return state.openEditor;
}

/** "Ask for review" on the thread's own pull request row, for after the bar is dismissed or cleared. */
export function ReviewAskMenuItem({
  composerTarget,
  reference,
}: {
  composerTarget: ComposerThreadTarget | undefined;
  reference: RowReference;
}) {
  const gt = useGT();
  const open = useReviewAskRowEntry(composerTarget, reference);
  if (open === null) return null;
  return (
    <ThreadDetailsControl type="button" variant="ghost" size="sm" part="meta" onClick={open}>
      {gt("Ask for review")}
    </ThreadDetailsControl>
  );
}

export function useReviewAskPaletteItem(
  activeThread: Pick<EnvironmentThreadShell, "environmentId" | "id" | "pullRequests"> | null,
): CommandPaletteActionItem | null {
  const gt = useGT();
  const threadRef: ScopedThreadRef | null =
    activeThread === null ? null : scopeThreadRef(activeThread.environmentId, activeThread.id);
  const state = useReviewAsk(threadRef, activeThread?.pullRequests);
  if (!state.entryAvailable) return null;
  return {
    kind: "action",
    value: "action:review-ask",
    searchTerms: ["ask for review", "reviewer", "slack", "merge request", "pull request"],
    title: gt("Ask for review"),
    icon: <MessageSquareShareIcon className={ITEM_ICON_CLASS} />,
    run: async () => state.openEditor(),
  };
}
