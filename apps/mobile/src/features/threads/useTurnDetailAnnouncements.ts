import { useAtomValue } from "@effect/atom-react";
import { useIsFocused } from "@react-navigation/native";
import type { ThreadActivityStatus } from "@t3tools/client-runtime/state/thread-activity-announcement";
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
import { useMessages } from "gt-react-native";
import { useEffect, useState } from "react";
import { AccessibilityInfo } from "react-native";

import { useAppActive } from "../../lib/appState";
import { screenReaderAnnouncementsAtom } from "../../state/preferences";

/** Reads the open thread's messages, and its steps, to VoiceOver and TalkBack when asked to. */
export function useTurnDetailAnnouncements(input: {
  /** Null when nothing should be spoken, such as a provider subagent's thread. */
  readonly threadKey: string | null;
  /** See isDetailBehindShell. */
  readonly detailBehind: boolean;
  readonly status: ThreadActivityStatus;
  readonly feed: ReadonlyArray<ThreadFeedEntry>;
  readonly attempts: ReadonlyArray<OrchestrationV2RunAttempt> | undefined;
  readonly nodes: ReadonlyArray<OrchestrationV2ExecutionNode> | undefined;
  readonly windowsHost: boolean;
}) {
  const { threadKey, detailBehind, status, feed, attempts, nodes, windowsHost } = input;
  const m = useMessages();
  const level = useAtomValue(screenReaderAnnouncementsAtom);
  const focused = useIsFocused();
  const appActive = useAppActive();
  const activeKey = focused && appActive && level !== "status" ? threadKey : null;
  const [speaker] = useState(() =>
    createTurnDetailSpeaker((text) =>
      AccessibilityInfo.announceForAccessibilityWithOptions(text, { queue: true }),
    ),
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- speaks committed messages and steps through the platform screen reader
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
          : threadFeedTurnDetail(feed, { attempts, nodes, knownTailId, windowsHost }, m),
      plainText: spokenMarkdownText,
      m,
    });
  }, [speaker, activeKey, detailBehind, level, status, feed, attempts, nodes, windowsHost, m]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drops a step still waiting to be spoken when the thread closes
  useEffect(() => () => speaker.reset(), [speaker]);
}
