import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ThreadCheckpointSummary } from "@t3tools/client-runtime/state/thread-checkpoints";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { OrchestrationV2ConversationMessage, ScopedThreadRef } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { part as gtPart, plural, useGT } from "gt-react";
import { HistoryIcon } from "lucide-react";
import { useState, useSyncExternalStore } from "react";

import { getDocumentActivity, subscribeDocumentActivity } from "../../lib/documentActivity";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { useRightPanelStore } from "../../rightPanelStore";
import { useUiStateStore } from "../../uiStateStore";
import { resolveThreadLastVisitedAt } from "../Sidebar.logic";
import { summarizeCatchUp } from "./catchUp.logic";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";
import { InlineButton } from "../ui/button";

interface Snapshot {
  readonly key: string;
  // The visit tracker moves lastVisitedAt as soon as the thread shows, so the value is read once per open.
  readonly sinceMs: number | null;
  readonly dismissed: boolean;
  readonly viewed: boolean;
  // When the window last stopped being looked at; coming back measures from here.
  readonly leftAtMs: number | null;
}

/** A card over the composer saying what changed in this thread since you last looked. */
export function useCatchUpBannerItem(input: {
  readonly threadRef: ScopedThreadRef | null;
  readonly shell: Pick<
    EnvironmentThreadShell,
    "lastVisitedAt" | "hasPendingApprovals" | "hasPendingUserInput"
  > | null;
  readonly checkpoints: ReadonlyArray<ThreadCheckpointSummary>;
  readonly messages: ReadonlyArray<
    Pick<OrchestrationV2ConversationMessage, "id" | "role" | "createdBy" | "createdAt">
  >;
}): ComposerBannerStackItem | null {
  const gt = useGT();
  const { threadRef, shell } = input;
  const key = threadRef === null ? null : scopedThreadKey(threadRef);
  const localVisitedAt = useUiStateStore((store) =>
    key === null ? undefined : store.threadLastVisitedAtById[key],
  );
  const view = useOwnerWindow();
  const viewed = useSyncExternalStore(
    (listener) => subscribeDocumentActivity(listener, view),
    () => {
      const activity = getDocumentActivity(view);
      return activity.visible && activity.focused;
    },
  );
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  if (key !== null && shell !== null && snapshot?.key !== key) {
    const visitedAt = resolveThreadLastVisitedAt(shell.lastVisitedAt, localVisitedAt);
    setSnapshot({
      key,
      sinceMs: visitedAt === undefined ? null : Date.parse(visitedAt),
      dismissed: false,
      viewed,
      leftAtMs: null,
    });
  } else if (snapshot !== null && snapshot.viewed !== viewed) {
    // The clock is read inside the updater so the compiler cannot cache it across renders.
    setSnapshot((current) =>
      current === null
        ? current
        : viewed
          ? {
              ...current,
              viewed,
              sinceMs: current.leftAtMs ?? current.sinceMs,
              dismissed: current.leftAtMs === null ? current.dismissed : false,
              leftAtMs: null,
            }
          : { ...current, viewed, leftAtMs: Date.now() },
    );
  }
  if (threadRef === null || shell === null || snapshot?.key !== key || snapshot.sinceMs === null)
    return null;
  const sinceMs = snapshot.sinceMs;
  const messageTimes = input.messages.map((message) => ({
    id: message.id,
    typed: message.role === "user" && message.createdBy === "user",
    createdAtMs: DateTime.toEpochMillis(message.createdAt),
  }));
  if (
    snapshot.dismissed ||
    messageTimes.some((message) => message.typed && message.createdAtMs > sinceMs)
  )
    return null;
  const summary = summarizeCatchUp({
    sinceMs,
    checkpoints: input.checkpoints.map((checkpoint) => ({
      completedAtMs: Date.parse(checkpoint.completedAt),
      files: checkpoint.files,
    })),
    messages: messageTimes,
    pending: shell.hasPendingApprovals || shell.hasPendingUserInput,
  });
  if (summary === null) return null;
  const lines = [
    summary.fileCount > 0
      ? gt`${plural(
          { count: summary.fileCount },
          {
            one: gtPart`${{ count: summary.fileCount }} file changed`,
            other: gtPart`${{ count: summary.fileCount }} files changed`,
          },
        )} (+${{ additions: summary.additions }} −${{ deletions: summary.deletions }})`
      : null,
    summary.checkFailures > 0 ? gt`The done check reported a problem` : null,
    summary.pending ? gt`Waiting on your approval or answer` : null,
  ].filter((line) => line !== null);
  return {
    id: "catch-up",
    variant: "info",
    icon: <HistoryIcon />,
    title: gt`Since you looked`,
    description: (
      <>
        {lines.join(" · ")}
        {summary.topPaths.length > 0 ? (
          <>
            {" "}
            <InlineButton onClick={() => useRightPanelStore.getState().open(threadRef, "diff")}>
              {summary.topPaths.join(", ")}
            </InlineButton>
          </>
        ) : null}
      </>
    ),
    dismissLabel: gt`Dismiss`,
    onDismiss: () => setSnapshot({ ...snapshot, dismissed: true }),
  };
}
