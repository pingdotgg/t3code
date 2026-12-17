import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ThreadCheckpointSummary } from "@t3tools/client-runtime/state/thread-checkpoints";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { OrchestrationV2ConversationMessage, ScopedThreadRef } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { part as gtPart, plural, useGT } from "gt-react";
import { HistoryIcon, XIcon } from "lucide-react";
import { useState, useSyncExternalStore, type ReactNode } from "react";

import { getDocumentActivity, subscribeDocumentActivity } from "../../lib/documentActivity";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { useRightPanelStore } from "../../rightPanelStore";
import { useUiStateStore } from "../../uiStateStore";
import { resolveThreadLastVisitedAt } from "../Sidebar.logic";
import { summarizeCatchUp } from "./catchUp.logic";
import { Button } from "../ui/button";
import { DiffStatLabel } from "./DiffStatLabel";

interface Snapshot {
  readonly key: string;
  // The visit tracker moves lastVisitedAt as soon as the thread shows, so the value is read once per open.
  readonly sinceMs: number | null;
  readonly dismissed: boolean;
  readonly viewed: boolean;
  // When the window last stopped being looked at; coming back measures from here.
  readonly leftAtMs: number | null;
}

export interface CatchUp {
  readonly title: string;
  readonly summary: ReactNode;
  readonly onOpenDiff: (() => void) | null;
  readonly onDismiss: () => void;
}

/** What changed in this thread since you last looked, for the composer header. */
export function useCatchUp(input: {
  readonly threadRef: ScopedThreadRef | null;
  readonly shell: Pick<
    EnvironmentThreadShell,
    "lastVisitedAt" | "hasPendingApprovals" | "hasPendingUserInput"
  > | null;
  readonly checkpoints: ReadonlyArray<ThreadCheckpointSummary>;
  readonly messages: ReadonlyArray<
    Pick<OrchestrationV2ConversationMessage, "id" | "role" | "createdBy" | "createdAt">
  >;
}): CatchUp | null {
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
    summary.checkFailures > 0 ? gt`The done check reported a problem` : null,
    summary.pending ? gt`Waiting on your approval or answer` : null,
  ].filter((line) => line !== null);
  return {
    title: gt`Since you looked`,
    summary: (
      <>
        {summary.fileCount > 0 ? (
          <>
            {gt`${plural(
              { count: summary.fileCount },
              {
                one: gtPart`${{ count: summary.fileCount }} file changed`,
                other: gtPart`${{ count: summary.fileCount }} files changed`,
              },
            )}`}{" "}
            <DiffStatLabel
              layout="inline"
              additions={summary.additions}
              deletions={summary.deletions}
            />
            {lines.length > 0 ? " · " : null}
          </>
        ) : null}
        {lines.join(" · ")}
      </>
    ),
    onOpenDiff:
      summary.fileCount > 0 ? () => useRightPanelStore.getState().open(threadRef, "diff") : null,
    onDismiss: () => setSnapshot({ ...snapshot, dismissed: true }),
  };
}

/** The catch-up as a chip in the composer header; it opens the diff and can be dismissed. */
export function ComposerCatchUpChip({ catchUp }: { readonly catchUp: CatchUp }) {
  const gt = useGT();
  const text = (
    <>
      <span className="text-foreground">{catchUp.title}</span> {catchUp.summary}
    </>
  );
  return (
    <span
      data-composer-header-item
      className="flex h-6 min-w-0 items-center gap-1.5 rounded-full bg-foreground/5 ps-2 text-muted-foreground"
    >
      <HistoryIcon aria-hidden className="size-3.5 shrink-0" />
      {catchUp.onOpenDiff === null ? (
        <span className="min-w-0 truncate">{text}</span>
      ) : (
        <button
          type="button"
          onClick={catchUp.onOpenDiff}
          className="min-w-0 truncate text-start hover:text-foreground"
        >
          {text}
        </button>
      )}
      <Button
        variant="ghost"
        size="icon-xs-pill"
        aria-label={gt`Dismiss`}
        onClick={catchUp.onDismiss}
      >
        <XIcon />
      </Button>
    </span>
  );
}
