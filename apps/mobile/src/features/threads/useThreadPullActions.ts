import { resolveSnoozePreset } from "@t3tools/client-runtime/state/thread-settled";
import {
  threadPullSlots,
  type ThreadPullActionId,
} from "@t3tools/client-runtime/thread-pull-settings";
import type { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";

import type { PullAction } from "../../components/PullActionWheel";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentThreadShells } from "../../state/threads";
import { useThreadListActions } from "../home/useThreadListActions";
import { useAdaptiveWorkspaceLayout } from "../layout/adaptive-workspace-context";
import { useForkFromRun } from "./useForkFromRun";
import { useThreadPullSettings } from "./useThreadPullSettings";

export function useThreadPullActions(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly canSettle: boolean;
  readonly canSnooze: boolean;
  readonly canArchive: boolean;
  readonly canPin: boolean;
  readonly pinned: boolean;
  readonly canSideChat: boolean;
  readonly onStartSideChat: () => void;
  readonly forkTarget: { readonly sourceThreadId: ThreadId; readonly runId: RunId } | null;
  readonly now: string;
  readonly onReturnToList: (() => void) | undefined;
}): ReadonlyArray<PullAction> {
  const gt = useGT();
  const settings = useThreadPullSettings();
  const { startNewTaskInThreadProject } = useAdaptiveWorkspaceLayout();
  const { archiveThread, pinThread, settleThread, snoozeThread, unpinThread } =
    useThreadListActions();
  const { busy: forking, fork } = useForkFromRun();
  if (!settings.enabled) return [];
  const { environmentId, threadId, onReturnToList, forkTarget } = input;
  const snooze = settings.snooze;
  const liveThread = () =>
    appAtomRegistry.get(environmentThreadShells.threadShellAtom({ environmentId, threadId }));
  const action = (id: ThreadPullActionId): PullAction => {
    switch (id) {
      case "settle":
        return {
          id,
          icon: "checkmark",
          label: gt({ context: "verb, thread action" })`Settle`,
          tone: "success",
          enabled: input.canSettle,
          run: () => {
            const thread = liveThread();
            if (!thread) return;
            void settleThread(thread, onReturnToList);
          },
        };
      case "new-thread":
        return {
          id,
          icon: "square.and.pencil",
          label: gt({ context: "short label under a button that starts a new thread" })`New`,
          tone: "primary",
          enabled: true,
          run: () => startNewTaskInThreadProject({ environmentId, threadId }),
        };
      case "snooze":
        return {
          id,
          icon: "clock",
          label: gt({ context: "verb, thread action" })`Snooze`,
          tone: "warning",
          enabled: input.canSnooze && resolveSnoozePreset(snooze, new Date(input.now)) !== null,
          run: () => {
            const thread = liveThread();
            const preset = resolveSnoozePreset(snooze, new Date());
            if (!thread || !preset) return;
            void snoozeThread(thread, preset.snoozedUntil, onReturnToList);
          },
        };
      case "archive":
        return {
          id,
          icon: "archivebox",
          label: gt({ context: "verb, thread action" })`Archive`,
          tone: "primary",
          enabled: input.canArchive,
          run: () => {
            const thread = liveThread();
            if (!thread) return;
            void archiveThread(thread, onReturnToList);
          },
        };
      case "pin":
        return {
          id,
          icon: input.pinned ? "pin.slash" : "pin",
          label: input.pinned
            ? gt({ context: "verb, thread action" })`Unpin`
            : gt({ context: "verb, thread action" })`Pin`,
          tone: "neutral",
          enabled: input.canPin,
          run: () => {
            const thread = liveThread();
            if (!thread) return;
            void (thread.pinnedAt == null ? pinThread(thread) : unpinThread(thread));
          },
        };
      case "side-chat":
        return {
          id,
          icon: "bubble.left.and.bubble.right",
          label: gt({ context: "short label under a button that starts a side chat" })`Side chat`,
          tone: "neutral",
          enabled: input.canSideChat,
          run: () => input.onStartSideChat(),
        };
      case "fork":
        return {
          id,
          icon: "arrow.triangle.branch",
          label: gt({ context: "verb, thread action" })`Fork`,
          tone: "neutral",
          enabled: forkTarget !== null && !forking,
          run: () => {
            if (forkTarget === null) return;
            const thread = liveThread();
            void fork({
              environmentId,
              sourceThreadId: forkTarget.sourceThreadId,
              runId: forkTarget.runId,
              sourceTitle: thread?.title ?? gt`Thread`,
            });
          },
        };
    }
  };
  return threadPullSlots(settings).map(action);
}
