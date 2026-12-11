import type { RunId, ScopedThreadRef } from "@t3tools/contracts";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import { useEffect, useRef } from "react";

import { canOpenLinksInApp } from "~/browser/browserLinkTarget";
import { openUrlInPreview } from "~/browser/openFileInPreview";
import { recordVisitForThread } from "~/browserHistoryStore";
import { readThreadPreviewState, setActivePreviewTab } from "~/previewStateStore";
import { useRightPanelStore } from "~/rightPanelStore";
import { previewEnvironment } from "~/state/preview";
import { useAtomCommand } from "~/state/use-atom-command";

// Settings and thread switches unmount ChatView; do not repeat a completed handoff.
const openedRuns = new Map<string, RunId>();

export function pullRequestHandoffUrls(
  projection: Pick<ThreadStructure, "messages" | "visibleTurnItems">,
  runId: RunId,
  pullRequests: ReadonlyArray<{ readonly url: string }>,
): string[] {
  const answer = projection.messages.findLast((message) => {
    if (message.runId !== runId || message.role !== "assistant" || message.streaming) return false;
    const item = projection.visibleTurnItems.find(
      ({ item }) => item.type === "assistant_message" && item.messageId === message.id,
    )?.item;
    return (
      item?.type !== "assistant_message" ||
      (item.delivery !== "async" && (item.phase === undefined || item.phase === "final_answer"))
    );
  });
  if (!answer) return [];
  return [...new Set(pullRequests.map(({ url }) => url))].filter((url) => {
    const escaped = url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`${escaped}(?=$|[\\s)\\]}>?#.,;!\`])`).test(answer.text);
  });
}

export function usePullRequestHandoff(input: {
  readonly threadRef: ScopedThreadRef | null;
  readonly enabled: boolean;
  readonly ready: boolean;
  readonly projection: Pick<ThreadStructure, "messages" | "visibleTurnItems"> | null;
  readonly runningTurnId: RunId | null;
  readonly latestRun: { readonly runId: RunId; readonly status: string } | null;
  readonly pullRequests: ReadonlyArray<{ readonly url: string }>;
}) {
  const { threadRef, enabled, ready, projection, runningTurnId, latestRun, pullRequests } = input;
  const openPreview = useAtomCommand(previewEnvironment.open, { reportFailure: false });
  const observation = useRef<{
    threadKey: string;
    runId: RunId;
    userActionRevision: number;
  } | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens browser tabs for a completed agent reply while preserving later user panel choices
  useEffect(() => {
    if (!threadRef || !latestRun) return;
    const threadKey = scopedThreadKey(threadRef);
    const panels = useRightPanelStore.getState();
    if (
      observation.current?.threadKey !== threadKey ||
      observation.current.runId !== latestRun.runId
    ) {
      observation.current = {
        threadKey,
        runId: latestRun.runId,
        userActionRevision: panels.getUserActionRevision(threadRef),
      };
    }
    if (
      !ready ||
      !enabled ||
      !projection ||
      runningTurnId !== null ||
      latestRun.status !== "completed" ||
      openedRuns.get(threadKey) === latestRun.runId ||
      !canOpenLinksInApp(threadRef)
    )
      return;
    const urls = pullRequestHandoffUrls(projection, latestRun.runId, pullRequests);
    if (urls.length === 0) return;
    openedRuns.set(threadKey, latestRun.runId);
    const userActionRevision = observation.current.userActionRevision;
    const open = async () => {
      for (const url of urls) {
        const preview = readThreadPreviewState(threadRef);
        const existing = Object.values(preview.sessions).find(
          (snapshot) =>
            !preview.suppressedTabIds.has(snapshot.tabId) &&
            !preview.closingTabIds.has(snapshot.tabId) &&
            snapshot.navStatus._tag !== "Idle" &&
            snapshot.navStatus.url === url,
        );
        if (existing) {
          if (
            panels.openProactive(
              threadRef,
              { kind: "preview", tabId: existing.tabId },
              userActionRevision,
            )
          ) {
            setActivePreviewTab(threadRef, existing.tabId);
          }
          continue;
        }
        const result = await openUrlInPreview({
          threadRef,
          url,
          openPreview,
          proactiveUserActionRevision: userActionRevision,
        });
        if (isAtomCommandInterrupted(result)) return;
        if (result._tag === "Failure") {
          console.warn(
            "Could not open the handed-back pull request in T3's browser.",
            result.cause,
          );
        } else {
          recordVisitForThread(threadRef, url);
        }
      }
    };
    void open();
  }, [threadRef, enabled, ready, projection, runningTurnId, latestRun, pullRequests, openPreview]);
}
