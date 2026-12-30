// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro

import { useAtomValue } from "@effect/atom-react";
import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  islandAnswer,
  islandApproval,
  islandItems,
  islandUserInput,
} from "@t3tools/client-runtime/notch-island";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { threadRuntimeIsActive, type ThreadStructure } from "@t3tools/client-runtime/state/models";
import {
  resolveActiveThreadRun,
  threadCanSteer,
} from "@t3tools/client-runtime/state/thread-workflows";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { DesktopNotchIslandChat, DesktopNotchIslandChatCommand } from "@t3tools/contracts/ipc";
import {
  isCompactionCommandMessage,
  isProviderNativeSubagentThread,
} from "@t3tools/contracts/orchestrationV2";
import { isSlashCommand } from "@t3tools/shared/composerTrigger";
import { useNavigate } from "@tanstack/react-router";
import { useMessages } from "gt-react";
import { useEffect, useRef, useState } from "react";
import { getClientSettings, isClientSettingsHydrated } from "../hooks/useSettings";
import { useStableCallback } from "../hooks/useStableCallback";
import { newMessageId } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";
import {
  readThreadShell,
  useHiddenThreadKeys,
  useQuietThreadShell,
  useThreadStructureValue,
  useThreadVisibleTurnItems,
} from "../state/entities";
import { useEnvironmentScope, readEnvironmentScope } from "../state/session";
import {
  environmentThreadDetails,
  environmentThreadShells,
  threadEnvironment,
} from "../state/threads";
import { useAtomCommand } from "../state/use-atom-command";
import { popOutThread } from "../threadPopoutActions";
import { revealThreadPopout } from "../threadPopoutStore";
import { buildThreadRouteParams } from "../threadRoutes";

type SendResult = NonNullable<DesktopNotchIslandChat["sendResult"]>;

function selectSteerRunId(projection: ThreadStructure | null) {
  if (!projection) return null;
  const run = resolveActiveThreadRun(projection);
  if (!run || run.status === "waiting") return null;
  const message = projection.messages.find((entry) => entry.id === run.userMessageId);
  const canSteer = threadCanSteer(projection, {
    activeRunId: run.id,
    compactCommandIsActive: message !== undefined && isCompactionCommandMessage(message),
    compactionRunning: projection.turnItems.some(
      (item) => item.type === "compaction" && item.runId === run.id && item.status === "running",
    ),
  });
  return canSteer ? run.id : null;
}

export function NotchIslandChatBridge() {
  const [open, setOpen] = useState<ScopedThreadRef | null>(null);
  // The native chat can close and reopen while its send is awaiting the server.
  const [receipts, setReceipts] = useState<ReadonlyArray<{ key: string; result: SendResult }>>([]);
  const finish = (key: string, result: SendResult) =>
    setReceipts((current) =>
      [{ key, result }, ...current.filter((entry) => entry.key !== key)].slice(0, 32),
    );
  const navigate = useNavigate();
  const m = useMessages();
  const handle = useStableCallback((command: DesktopNotchIslandChatCommand) => {
    if (command.type === "close") {
      setOpen(null);
      return;
    }
    if (command.type === "sony") return;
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
  if (!open) return null;
  const key = scopedThreadKey(open);
  return (
    <OpenChat
      key={key}
      thread={open}
      sendResult={receipts.find((entry) => entry.key === key)?.result ?? null}
      finish={finish}
    />
  );
}

function OpenChat({
  thread,
  sendResult,
  finish,
}: {
  thread: ScopedThreadRef;
  sendResult: SendResult | null;
  finish: (key: string, result: SendResult) => void;
}) {
  const m = useMessages();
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
  const canOperate =
    useEnvironmentScope(environmentId, AuthOrchestrationOperateScope) &&
    !!shell &&
    !isProviderNativeSubagentThread(shell.source);
  const working = threadRuntimeIsActive(shell?.runtime);
  const steerRunId = useThreadStructureValue(
    canOperate && working ? thread : null,
    selectSteerRunId,
  );
  const approval = canOperate ? islandApproval(requests?.approvals[0]) : null;
  const userInput =
    canOperate && !approval && !shell.source.pendingRuntimeRequest?.userOnly
      ? islandUserInput(requests?.userInputs[0])
      : null;
  const [answerResult, setAnswerResult] = useState<SendResult | null>(null);
  const answering = useRef(new Set<string>());
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const start = useAtomCommand(threadEnvironment.startTurn);
  const stop = useAtomCommand(threadEnvironment.interruptTurn);
  const respond = useAtomCommand(threadEnvironment.respondToApproval);
  const answer = useAtomCommand(threadEnvironment.respondToUserInput, { reportFailure: false });
  const readOperableThread = () => {
    const current = readThreadShell(thread);
    if (
      !current ||
      current.archivedAt != null ||
      current.deletedAt != null ||
      isProviderNativeSubagentThread(current.source) ||
      appAtomRegistry.get(environmentThreadShells.hiddenThreadKeysAtom).has(threadKey(thread)) ||
      !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope) ||
      !isClientSettingsHydrated() ||
      getClientSettings().broadcastMode
    )
      return null;
    return current;
  };
  const send = async (command: Extract<DesktopNotchIslandChatCommand, { type: "send" }>) => {
    const current = readOperableThread();
    if (!current || !command.text.trim()) return false;
    const expectsActiveTurn = command.dispatchMode !== "start";
    if (expectsActiveTurn !== threadRuntimeIsActive(current.runtime)) return false;
    if (command.dispatchMode === "steer") {
      const target = appAtomRegistry.get(
        environmentThreadDetails.structureValueAtom(thread, selectSteerRunId),
      );
      if (!target || target !== current.runtime?.activeRunId || target !== command.steerRunId) {
        return false;
      }
      if (isSlashCommand({ text: command.text, attachments: [] })) return false;
    }
    const result = await start({
      environmentId,
      input: {
        threadId,
        message: { messageId: newMessageId(), role: "user", text: command.text, attachments: [] },
        runtimeMode: current.runtimeMode,
        interactionMode: current.interactionMode,
        dispatchMode: command.dispatchMode,
      },
    });
    return result._tag === "Success";
  };
  const handle = useStableCallback((command: DesktopNotchIslandChatCommand) => {
    if (!("threadId" in command) || command.threadId !== key || hidden || !shell) return;
    if (command.type === "toggle") {
      setExpanded((current) => {
        const next = new Set(current);
        if (command.open) next.add(command.itemId);
        else next.delete(command.itemId);
        return next;
      });
      return;
    }
    if (command.type === "send") {
      void send(command).then((accepted) =>
        finish(key, { requestId: command.requestId, accepted }),
      );
      return;
    }
    const current = readOperableThread();
    if (!canOperate || !current) return;
    if (command.type === "stop") {
      void stop({ environmentId, input: { threadId } });
      return;
    }
    if (command.type !== "answer" && command.type !== "approval") return;
    const latestRequests = appAtomRegistry.get(
      environmentThreadDetails.pendingRequestsAtom(thread),
    );
    const pending = latestRequests?.approvals[0];
    if (command.type === "answer") {
      const { requestId, attemptId } = command;
      const response =
        userInput?.requestId === requestId &&
        !current.source.pendingRuntimeRequest?.userOnly &&
        !islandApproval(pending)
          ? islandAnswer(latestRequests?.userInputs[0], command)
          : null;
      if (!response || answering.current.has(requestId)) {
        setAnswerResult({ requestId: attemptId, accepted: false });
        return;
      }
      answering.current.add(requestId);
      void answer({ environmentId, input: { threadId, ...response } }).then((result) => {
        answering.current.delete(requestId);
        setAnswerResult({ requestId: attemptId, accepted: result._tag === "Success" });
      });
      return;
    }
    if (
      pending &&
      command.requestId === approval?.requestId &&
      command.requestId === islandApproval(pending)?.requestId
    ) {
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
      working,
      steerRunId: steerRunId === shell.runtime?.activeRunId ? steerRunId : null,
      sendResult,
      answerResult,
      userInput,
      items: islandItems(items, expanded, m, working),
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
