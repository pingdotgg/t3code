import { useAtomValue } from "@effect/atom-react";
import { parseThreadKey, threadKey } from "@t3tools/client-runtime/state/entities";
import { selectNextAttentionThread } from "@t3tools/client-runtime/state/thread-list";
import { resolveSnoozePreset } from "@t3tools/client-runtime/state/thread-settled";
import {
  threadPullSlots,
  type ThreadPullActionId,
} from "@t3tools/client-runtime/thread-pull-settings";
import type { EnvironmentId, RunId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useGT } from "gt-react-native";

import type { PullAction } from "../../components/PullActionWheel";
import { appAtomRegistry } from "../../state/atom-registry";
import { threadListEnvironmentsAtom } from "../../state/presentation";
import { environmentThreadShells } from "../../state/threads";
import { useThreadListActions } from "../home/useThreadListActions";
import { useAdaptiveWorkspaceLayout } from "../layout/adaptive-workspace-context";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { useForkFromRun } from "./useForkFromRun";
import { useThreadPullSettings } from "./useThreadPullSettings";

const NO_NEXT_THREAD_ATOM = Atom.make(false);

function resolveNextAttentionThread(
  read: <A>(atom: Atom.Atom<A>) => A,
  current: ScopedThreadRef,
  now: string,
) {
  const threads = read(environmentThreadShells.threadShellsAtom);
  const listEnvironments = read(threadListEnvironmentsAtom);
  return selectNextAttentionThread({
    current,
    threads,
    now,
    settlementEnvironmentIds: listEnvironments.settlementEnvironmentIds,
    snoozeEnvironmentIds: listEnvironments.snoozeEnvironmentIds,
  });
}

const nextAttentionThreadAvailableAtom = Atom.family((key: string) => {
  const ref = parseThreadKey(key);
  return Atom.make(
    (get) => resolveNextAttentionThread(get, ref, new Date().toISOString()) !== null,
  ).pipe(Atom.withLabel(`mobile-next-attention-thread:${key}`));
});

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
  const selectDetail = useSelectWorkspaceDetail();
  const { archiveThread, pinThread, settleThread, snoozeThread, unpinThread } =
    useThreadListActions();
  const { busy: forking, fork } = useForkFromRun();
  const slots = settings.enabled ? threadPullSlots(settings) : [];
  const hasNextThread = useAtomValue(
    slots.includes("next-thread")
      ? nextAttentionThreadAvailableAtom(
          threadKey({ environmentId: input.environmentId, threadId: input.threadId }),
        )
      : NO_NEXT_THREAD_ATOM,
  );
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
      case "next-thread":
        return {
          id,
          icon: "arrow.forward.circle",
          label: gt({ context: "short label under a button that opens the next thread" })`Next`,
          tone: "primary",
          enabled: hasNextThread,
          run: () => {
            const next = resolveNextAttentionThread(
              (atom) => appAtomRegistry.get(atom),
              { environmentId, threadId },
              new Date().toISOString(),
            );
            if (next === null) return;
            selectDetail({
              name: "Thread",
              params: { environmentId: String(next.environmentId), threadId: String(next.id) },
            });
          },
        };
    }
  };
  return slots.map(action);
}
