// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro

import { useAtomValue } from "@effect/atom-react";
import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { islandItems, islandApproval } from "@t3tools/client-runtime/notch-island";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/models";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { DesktopNotchIslandChatCommand } from "@t3tools/contracts/ipc";
import { useNavigate } from "@tanstack/react-router";
import { useMessages } from "gt-react";
import { useEffect, useRef, useState } from "react";
import { useStableCallback } from "../hooks/useStableCallback";
import { newMessageId } from "../lib/utils";
import {
  useHiddenThreadKeys,
  useQuietThreadShell,
  useThreadVisibleTurnItems,
} from "../state/entities";
import { useEnvironmentScope, readEnvironmentScope } from "../state/session";
import { environmentThreadDetails, threadEnvironment } from "../state/threads";
import { useAtomCommand } from "../state/use-atom-command";
import { popOutThread } from "../threadPopoutActions";
import { revealThreadPopout } from "../threadPopoutStore";
import { buildThreadRouteParams } from "../threadRoutes";

export function NotchIslandChatBridge() {
  const [open, setOpen] = useState<ScopedThreadRef | null>(null);
  const navigate = useNavigate();
  const m = useMessages();
  const handle = useStableCallback((command: DesktopNotchIslandChatCommand) => {
    if (command.type === "close") {
      setOpen(null);
      return;
    }
    const ref = parseScopedThreadKey(command.threadId);
    if (!ref) return;
    if (command.type === "open") setOpen(ref);
    if (command.type === "popout") {
      setOpen(null);
      popOutThread(ref, m);
    }
    if (command.type === "navigate" && !revealThreadPopout(ref)) {
      void window.desktopBridge?.revealWindow();
      void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(ref) });
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows the native panel's selected chat
  useEffect(() => window.desktopBridge?.notchIsland?.onChatCommand(handle), [handle]);
  return open ? <OpenChat key={scopedThreadKey(open)} thread={open} /> : null;
}

function OpenChat({ thread }: { thread: ScopedThreadRef }) {
  const { environmentId, threadId } = thread;
  const key = scopedThreadKey(thread);
  const shell = useQuietThreadShell(thread);
  const hidden =
    useHiddenThreadKeys().has(threadKey(thread)) ||
    !shell ||
    shell.archivedAt != null ||
    shell.deletedAt != null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- dismisses a transcript that is no longer visible to this renderer
  useEffect(() => {
    if (hidden) void window.desktopBridge?.notchIsland?.publishChat(null);
  }, [hidden]);
  const items = useThreadVisibleTurnItems(thread);
  const requests = useAtomValue(environmentThreadDetails.pendingRequestsAtom(thread));
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const approval = canOperate ? islandApproval(requests?.approvals[0]) : null;
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const start = useAtomCommand(threadEnvironment.startTurn);
  const stop = useAtomCommand(threadEnvironment.interruptTurn);
  const respond = useAtomCommand(threadEnvironment.respondToApproval);
  const handle = useStableCallback((command: DesktopNotchIslandChatCommand) => {
    if (command.type === "close" || command.threadId !== key || hidden || !shell) return;
    if (command.type === "toggle") {
      setExpanded((current) => {
        const next = new Set(current);
        if (command.open) next.add(command.itemId);
        else next.delete(command.itemId);
        return next;
      });
      return;
    }
    if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
    if (command.type === "stop") void stop({ environmentId, input: { threadId } });
    if (command.type === "send" && command.text.trim())
      void start({
        environmentId,
        input: {
          threadId,
          message: { messageId: newMessageId(), role: "user", text: command.text, attachments: [] },
          runtimeMode: shell.runtimeMode,
          interactionMode: shell.interactionMode,
          dispatchMode: threadRuntimeIsActive(shell.runtime) ? "queue" : "start",
        },
      });
    const pending = requests?.approvals[0];
    if (command.type === "approval" && pending && command.requestId === approval?.requestId) {
      void respond({
        environmentId,
        input: { threadId, requestId: pending.requestId, decision: command.decision },
      });
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes only for the lifetime of the native transcript
  useEffect(() => window.desktopBridge?.notchIsland?.onChatCommand(handle), [handle]);
  const timer = useRef<number | null>(null);
  const publish = () => {
    timer.current = null;
    if (hidden || !shell) return;
    void window.desktopBridge?.notchIsland?.publishChat({
      threadId: key,
      title: shell.title.slice(0, 240),
      working: threadRuntimeIsActive(shell.runtime),
      items: islandItems(items, expanded),
      approval,
      canOperate,
    });
  };
  const latest = useRef(publish);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- coalesces streamed tokens into a bounded number of IPC messages
  useEffect(() => {
    latest.current = publish;
    if (timer.current === null) timer.current = window.setTimeout(() => latest.current(), 150);
  }, [publish]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels the outstanding native update on close
  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
      timer.current = null;
    },
    [],
  );
  return null;
}
