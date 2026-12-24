import { useAtomValue } from "@effect/atom-react";
import {
  nextThreadActivitySnapshot,
  nextThreadAnnouncement,
  type ThreadActivityInput,
  type ThreadActivityMemory,
  type ThreadActivityStatus,
  type ThreadAnnouncementMemory,
} from "@t3tools/client-runtime/state/thread-activity-announcement";
import {
  createTurnDetailSpeaker,
  NO_TURN_DETAIL,
} from "@t3tools/client-runtime/state/turn-detail-announcement";
import { spokenMarkdownText } from "@t3tools/client-runtime/work-log/presentation";
import {
  threadFeedTurnDetail,
  type ThreadFeedEntry,
} from "@t3tools/client-runtime/work-log/thread-feed";
import type {
  OrchestrationV2ExecutionNode,
  OrchestrationV2RunAttempt,
} from "@t3tools/contracts/orchestrationV2";
import { useEffect, useRef, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { useAppForeground, useIsFocused } from "../../lib/screenState.ts";
import { preferencesAtom } from "../../state/preferences.ts";
import { announce } from "../../ui/uikit.ts";

/** apps/mobile's hook: says when the open thread starts working, needs the user, or finishes. */
export function useThreadStatusAnnouncements({
  threadKey,
  subject,
  detailBehind,
  approvalRequestId,
  userInputRequestId,
  shellRequestId,
  shellPendingUserInput,
  working,
  run,
}: ThreadActivityInput & {
  /** Null when nothing should be announced, such as a provider subagent's thread. */
  readonly threadKey: string | null;
  /** The thread's title, said after each status when another thread is on screen beside it. */
  readonly subject: string | null;
  /** See isDetailBehindShell. */
  readonly detailBehind: boolean;
}): void {
  const m = useMessages();
  const focused = useIsFocused();
  const foreground = useAppForeground();
  const activeKey = focused && foreground ? threadKey : null;
  const memoryRef = useRef<{
    threadKey: string;
    activity: ThreadActivityMemory;
    announcement: ThreadAnnouncementMemory;
  } | null>(null);
  const runId = run?.runId ?? null;
  const runStatus = run?.status ?? null;

  useEffect(() => {
    if (activeKey === null) {
      memoryRef.current = null;
      return;
    }
    if (detailBehind) return;
    const previous = memoryRef.current?.threadKey === activeKey ? memoryRef.current : null;
    const activity = nextThreadActivitySnapshot(previous?.activity ?? null, {
      approvalRequestId,
      userInputRequestId,
      shellRequestId,
      shellPendingUserInput,
      working,
      run: runId === null || runStatus === null ? null : { runId, status: runStatus },
    });
    const next = nextThreadAnnouncement(previous?.announcement ?? null, activity.snapshot, m);
    memoryRef.current = { threadKey: activeKey, activity, announcement: next.memory };
    if (next.announcement !== null) {
      announce(subject === null ? next.announcement : `${next.announcement}: ${subject}`);
    }
  }, [
    m,
    activeKey,
    subject,
    detailBehind,
    approvalRequestId,
    userInputRequestId,
    shellRequestId,
    shellPendingUserInput,
    working,
    runId,
    runStatus,
  ]);
}

/** apps/mobile's hook: reads the open thread's messages, and its steps, when asked to. */
export function useTurnDetailAnnouncements(input: {
  /** Null when nothing should be spoken, such as a provider subagent's thread. */
  readonly threadKey: string | null;
  /** See isDetailBehindShell. */
  readonly detailBehind: boolean;
  readonly status: ThreadActivityStatus;
  /** Builds the feed only when it is read out. */
  readonly buildFeed: () => ReadonlyArray<ThreadFeedEntry>;
  readonly attempts: ReadonlyArray<OrchestrationV2RunAttempt> | undefined;
  readonly nodes: ReadonlyArray<OrchestrationV2ExecutionNode> | undefined;
  readonly windowsHost: boolean;
}): void {
  const { threadKey, detailBehind, status, buildFeed, attempts, nodes, windowsHost } = input;
  const m = useMessages();
  const level = useAtomValue(
    preferencesAtom,
    (preferences) => preferences.screenReaderAnnouncements,
  );
  const focused = useIsFocused();
  const foreground = useAppForeground();
  const activeKey = focused && foreground && level !== "status" ? threadKey : null;
  const [speaker] = useState(() => createTurnDetailSpeaker(announce));

  useEffect(() => {
    if (activeKey === null) {
      speaker.reset();
      return;
    }
    if (detailBehind) {
      speaker.pause();
      return;
    }
    speaker.update({
      threadKey: activeKey,
      level,
      status,
      detail: (knownTailId) =>
        status === "idle"
          ? NO_TURN_DETAIL
          : threadFeedTurnDetail(buildFeed(), { attempts, nodes, knownTailId, windowsHost }, m),
      plainText: spokenMarkdownText,
      m,
    });
  }, [speaker, activeKey, detailBehind, level, status, buildFeed, attempts, nodes, windowsHost, m]);

  useEffect(() => () => speaker.reset(), [speaker]);
}
