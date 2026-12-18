import { useAtomValue } from "@effect/atom-react";
import {
  formatBotInboxPrimaryActionLabel,
  formatBotInboxSettledActionLabel,
  formatBotInboxSubject,
  partitionBotRouterInboxItems,
  resolveBotHeaderBadgeState,
  resolveBotInboxPrimaryKind,
  upsertSettledReceipt,
  visibleSettledReceipts,
  type BotInboxActionKind,
  type BotInboxPrimaryActionKind,
  type BotRouterUpdateGroup,
} from "@t3tools/client-runtime/bot-inbox";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  CommandId,
  type BotRouterInboxItem,
  type BotRouterOverviewSnapshot,
  type BotRouterTriageAction,
  type EnvironmentId,
  type ProjectId,
  type ProviderApprovalDecision,
  type ProviderUserInputAnswers,
  type ThreadId,
} from "@t3tools/contracts";
import { msg, useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { uuidv4 } from "../../lib/uuid";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { appendComposerDraftText, getComposerDraftSnapshot } from "../../state/use-composer-drafts";
import { useAtomCommand } from "../../state/use-atom-command";
import { rankMobileInboxItems } from "./bot.logic";

/** One in-place confirmation left in the stream after a decision is taken. */
export interface MobileBotSettledReceipt {
  readonly id: string;
  readonly itemId: string;
  readonly actionLabel: string;
  readonly subject: string;
  readonly settledAt: number;
}

export interface MobileBotPrimaryInboxAction {
  readonly kind: BotInboxPrimaryActionKind;
  readonly label: string;
  /** Spins only when this exact primary action is the one running. */
  readonly busy: boolean;
  /** Disables every button on the card while any action on that card is running. */
  readonly disabled: boolean;
  readonly run: () => void;
}

const MAX_SETTLED_RECEIPTS = 20;

interface ReceiptState {
  readonly environmentId: EnvironmentId;
  readonly receipts: ReadonlyArray<MobileBotSettledReceipt>;
}

/**
 * Every Router inbox mutation plus its permission atom, shared by the Bot tab's stream cards, the
 * queue dock, and the supervision dashboard. Successful decisions leave a one-line receipt.
 */
export function useMobileBotInboxActions({
  environmentId,
  overview,
  onRefresh,
  onOpenThread,
  currentThreadId = null,
}: {
  readonly environmentId: EnvironmentId;
  readonly overview: BotRouterOverviewSnapshot | null | undefined;
  readonly onRefresh: () => void;
  readonly onOpenThread: (threadId: ThreadId) => void;
  /** The thread already on screen; clarifying into it must not push a duplicate route. */
  readonly currentThreadId?: ThreadId | null;
}) {
  const gt = useGT();
  const m = useMessages();

  const canAct = useAtomValue(serverEnvironment.botWatchdogAction.permissionAtom(environmentId));
  const canDismiss = useAtomValue(
    serverEnvironment.botRouterDismissInboxItem.permissionAtom(environmentId),
  );
  const canMutateWorkItem = useAtomValue(
    serverEnvironment.mutateWorkItem.permissionAtom(environmentId, { type: "confirm_scope" }),
  );
  const canRefreshDelivery = useAtomValue(
    serverEnvironment.refreshWorkItemDelivery.permissionAtom(environmentId),
  );
  const canCreateMcm = useAtomValue(
    serverEnvironment.createWorkItemMcmPlan.permissionAtom(environmentId),
  );
  const canSkipRelease = useAtomValue(
    serverEnvironment.mutateWorkItem.permissionAtom(environmentId, { type: "skip_release" }),
  );
  const canConfirmIssueCreate = useAtomValue(
    serverEnvironment.botRouterConfirmIssueCreate.permissionAtom(environmentId),
  );
  const canActOnTriage = useAtomValue(
    serverEnvironment.botRouterActOnTriage.permissionAtom(environmentId),
  );
  const canRespondToRuntimeRequest = useEnvironmentScope(
    environmentId,
    AuthOrchestrationOperateScope,
  );

  const runAction = useAtomCommand(serverEnvironment.botWatchdogAction, { reportFailure: false });
  const respondApproval = useAtomCommand(threadEnvironment.respondToApproval, {
    reportFailure: false,
  });
  const respondUserInput = useAtomCommand(threadEnvironment.respondToUserInput, {
    reportFailure: false,
  });
  const dismissItem = useAtomCommand(serverEnvironment.botRouterDismissInboxItem, {
    reportFailure: false,
  });
  const dismissItems = useAtomCommand(serverEnvironment.botRouterDismissInboxItems, {
    reportFailure: false,
  });
  const mutateWorkItem = useAtomCommand(serverEnvironment.mutateWorkItem, {
    reportFailure: false,
  });
  const refreshDelivery = useAtomCommand(serverEnvironment.refreshWorkItemDelivery, {
    reportFailure: false,
  });
  const createMcmPlan = useAtomCommand(serverEnvironment.createWorkItemMcmPlan, {
    reportFailure: false,
  });
  const confirmIssueCreate = useAtomCommand(serverEnvironment.botRouterConfirmIssueCreate, {
    reportFailure: false,
  });
  const actOnTriage = useAtomCommand(serverEnvironment.botRouterActOnTriage, {
    reportFailure: false,
  });

  // A synchronous guard stops same-tick duplicate RPCs (a stream card and the queue dock both
  // tapped), while the state map drives spinners and per-card disabling.
  const inFlightByItemId = useRef<Set<string>>(new Set());
  const inFlightGroups = useRef<Set<string>>(new Set());
  const clearingAllRef = useRef(false);
  const [busyByItemId, setBusyByItemId] = useState<Record<string, BotInboxActionKind>>({});
  const [busyGroupKeys, setBusyGroupKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [clearingAllUpdates, setClearingAllUpdates] = useState(false);
  const [receiptState, setReceiptState] = useState<ReceiptState>(() => ({
    environmentId,
    receipts: [],
  }));
  if (receiptState.environmentId !== environmentId) {
    setReceiptState({ environmentId, receipts: [] });
  }

  const items = Array.isArray(overview?.inboxItems)
    ? rankMobileInboxItems(overview.inboxItems)
    : [];
  const buckets = partitionBotRouterInboxItems(items);
  const badge = resolveBotHeaderBadgeState(buckets);
  const activeItemIds = new Set(items.map((item) => item.id));
  const rawReceipts = receiptState.environmentId === environmentId ? receiptState.receipts : [];
  const settledReceipts = visibleSettledReceipts(rawReceipts, activeItemIds);

  const begin = (itemId: string, kind: BotInboxActionKind): boolean => {
    if (inFlightByItemId.current.has(itemId)) return false;
    inFlightByItemId.current.add(itemId);
    setBusyByItemId((current) => ({ ...current, [itemId]: kind }));
    return true;
  };
  const end = (itemId: string) => {
    inFlightByItemId.current.delete(itemId);
    setBusyByItemId((current) => {
      const next = { ...current };
      delete next[itemId];
      return next;
    });
  };

  const recordReceipt = (item: BotRouterInboxItem, kind: BotInboxActionKind) => {
    const receipt: MobileBotSettledReceipt = {
      id: uuidv4(),
      itemId: item.id,
      actionLabel: formatBotInboxSettledActionLabel(kind, m),
      subject: formatBotInboxSubject(item),
      settledAt: Date.now(),
    };
    setReceiptState((current) => {
      if (current.environmentId !== environmentId) {
        return { environmentId, receipts: [receipt] };
      }
      return {
        environmentId,
        receipts: upsertSettledReceipt(current.receipts, receipt, MAX_SETTLED_RECEIPTS),
      };
    });
  };

  const fail = (title: string, error: unknown) => {
    Dialog.alert(title, errorDisplayMessage(error, m) ?? m(msg("An error occurred.")));
  };

  const runWatchdogAction = async (
    item: BotRouterInboxItem,
    action: "recover_now" | "reset_circuit",
    force = false,
  ) => {
    if (!canAct || item.targetThreadId === null || !begin(item.id, action)) return;
    const result = await runAction({
      environmentId,
      input: {
        threadId: item.targetThreadId,
        action,
        ...(force ? { force: true } : {}),
      },
    });
    end(item.id);
    if (result._tag === "Success") {
      recordReceipt(item, action);
      onRefresh();
      return;
    }
    if (!isAtomCommandInterrupted(result))
      fail(gt`Watchdog action failed`, squashAtomCommandFailure(result));
  };

  const performWatchdogAction = (
    item: BotRouterInboxItem,
    action: "recover_now" | "reset_circuit",
    force = false,
  ) => {
    if (action === "recover_now" && !force) {
      Dialog.confirm({
        title: gt`Recover this thread now?`,
        message: gt`Recovery restarts the agent run for ${{ title: item.targetTitle }}.`,
        cancelText: gt`Cancel`,
        confirmText: gt`Recover now`,
        onConfirm: () => {
          void runWatchdogAction(item, action, true);
        },
      });
      return;
    }
    return runWatchdogAction(item, action, force);
  };

  const approve = async (
    item: BotRouterInboxItem,
    decision: ProviderApprovalDecision = "accept",
  ) => {
    const approval = item.approval;
    const requestThreadId = item.requestThreadId ?? item.targetThreadId;
    if (
      approval === undefined ||
      approval.responseCapability !== "live" ||
      requestThreadId === null ||
      !canRespondToRuntimeRequest
    ) {
      return;
    }
    const kind: BotInboxActionKind = decision === "decline" ? "decline" : "approve";
    if (!begin(item.id, kind)) return;
    const result = await respondApproval({
      environmentId,
      input: {
        threadId: requestThreadId,
        requestId: approval.requestId,
        decision,
      },
    });
    end(item.id);
    if (result._tag === "Success") {
      recordReceipt(item, kind);
      onRefresh();
      return;
    }
    if (!isAtomCommandInterrupted(result))
      fail(
        kind === "decline" ? gt`Could not decline the request` : gt`Could not allow the request`,
        squashAtomCommandFailure(result),
      );
  };

  const decline = async (item: BotRouterInboxItem) => approve(item, "decline");

  const answerUserInput = async (item: BotRouterInboxItem, answers: ProviderUserInputAnswers) => {
    const userInput = item.userInput;
    const requestThreadId = item.requestThreadId ?? item.targetThreadId;
    if (
      userInput === undefined ||
      userInput.responseCapability === "not_resumable" ||
      requestThreadId === null ||
      !canRespondToRuntimeRequest ||
      !begin(item.id, "answer_user_input")
    ) {
      return;
    }
    const result = await respondUserInput({
      environmentId,
      input: {
        threadId: requestThreadId,
        requestId: userInput.requestId,
        answers,
      },
    });
    end(item.id);
    if (result._tag === "Success") {
      recordReceipt(item, "answer_user_input");
      onRefresh();
      return;
    }
    if (!isAtomCommandInterrupted(result))
      fail(gt`Could not answer the question`, squashAtomCommandFailure(result));
  };

  const muteThread = async (item: BotRouterInboxItem, minutes = 60) => {
    if (!canAct || item.targetThreadId === null || !begin(item.id, "mute_1h")) return;
    const result = await runAction({
      environmentId,
      input: {
        threadId: item.targetThreadId,
        action: "mute",
        durationMinutes: minutes,
      },
    });
    end(item.id);
    if (result._tag === "Success") {
      recordReceipt(item, "mute_1h");
      onRefresh();
      return;
    }
    if (!isAtomCommandInterrupted(result))
      fail(gt`Could not mute the thread`, squashAtomCommandFailure(result));
  };

  const dismiss = async (item: BotRouterInboxItem) => {
    if (!canDismiss || !begin(item.id, "dismiss")) return;
    const result = await dismissItem({ environmentId, input: { itemId: item.id } });
    end(item.id);
    if (result._tag === "Success") {
      if (result.value.ok) recordReceipt(item, "dismiss");
      onRefresh();
      return;
    }
    if (!isAtomCommandInterrupted(result))
      fail(gt`Could not dismiss`, squashAtomCommandFailure(result));
  };

  const dismissGroup = async (group: BotRouterUpdateGroup) => {
    if (!canDismiss || group.itemIds.length === 0 || inFlightGroups.current.has(group.key)) return;
    inFlightGroups.current.add(group.key);
    setBusyGroupKeys((current) => new Set([...current, group.key]));
    const result = await dismissItems({
      environmentId,
      input: { itemIds: [...group.itemIds] },
    });
    inFlightGroups.current.delete(group.key);
    setBusyGroupKeys((current) => {
      const next = new Set(current);
      next.delete(group.key);
      return next;
    });
    if (result._tag === "Success") {
      const dismissedSet = new Set(result.value.dismissedIds);
      const dismissedItem = group.items.find((entry) => dismissedSet.has(entry.id));
      if (dismissedItem !== undefined) recordReceipt(dismissedItem, "dismiss");
      if ((result.value.failedIds?.length ?? 0) > 0) {
        Dialog.alert(
          gt`Could not dismiss all items`,
          gt`Some items could not be dismissed. Try again.`,
        );
      }
      onRefresh();
      return;
    }
    if (!isAtomCommandInterrupted(result))
      fail(gt`Could not dismiss`, squashAtomCommandFailure(result));
  };

  const dismissAllUpdates = async () => {
    const targetGroups = buckets.updates;
    const allIds = targetGroups.flatMap((group) => group.itemIds);
    if (!canDismiss || allIds.length === 0 || clearingAllRef.current) return;
    clearingAllRef.current = true;
    setClearingAllUpdates(true);
    const result = await dismissItems({
      environmentId,
      input: { itemIds: allIds },
    });
    clearingAllRef.current = false;
    setClearingAllUpdates(false);
    if (result._tag === "Success") {
      const dismissedSet = new Set(result.value.dismissedIds);
      for (const group of targetGroups) {
        const dismissedItem = group.items.find((entry) => dismissedSet.has(entry.id));
        if (dismissedItem !== undefined) recordReceipt(dismissedItem, "dismiss");
      }
      if ((result.value.failedIds?.length ?? 0) > 0) {
        Dialog.alert(
          gt`Could not dismiss all items`,
          gt`Some items could not be dismissed. Try again.`,
        );
      }
      onRefresh();
      return;
    }
    if (!isAtomCommandInterrupted(result))
      fail(gt`Could not dismiss`, squashAtomCommandFailure(result));
  };

  const confirmScope = async (item: BotRouterInboxItem) => {
    if (!canMutateWorkItem || item.delivery === undefined || !begin(item.id, "confirm_scope")) {
      return;
    }
    const result = await mutateWorkItem({
      environmentId,
      input: {
        type: "confirm_scope",
        commandId: CommandId.make(uuidv4()),
        id: item.delivery.workItemId,
        expectedVersion: item.delivery.workItemVersion,
        scopeRevision: item.delivery.scopeRevision,
      },
    });
    if (result._tag === "Success") {
      if (canRefreshDelivery) {
        const refreshResult = await refreshDelivery({
          environmentId,
          input: { id: item.delivery.workItemId },
        });
        end(item.id);
        onRefresh();
        if (refreshResult._tag !== "Success") {
          if (!isAtomCommandInterrupted(refreshResult)) {
            fail(
              gt`Delivery scope confirmed, but refreshing delivery status failed.`,
              squashAtomCommandFailure(refreshResult),
            );
          }
          return;
        }
        recordReceipt(item, "confirm_scope");
        return;
      }
      end(item.id);
      recordReceipt(item, "confirm_scope");
      onRefresh();
      return;
    }
    end(item.id);
    if (!isAtomCommandInterrupted(result))
      fail(gt`Could not confirm the delivery scope`, squashAtomCommandFailure(result));
  };

  const refreshDeliveryStatus = async (item: BotRouterInboxItem) => {
    if (!canRefreshDelivery || item.delivery === undefined || !begin(item.id, "refresh_delivery")) {
      return;
    }
    const result = await refreshDelivery({
      environmentId,
      input: { id: item.delivery.workItemId },
    });
    end(item.id);
    if (result._tag === "Success") {
      recordReceipt(item, "refresh_delivery");
      onRefresh();
      return;
    }
    if (!isAtomCommandInterrupted(result))
      fail(gt`Could not refresh delivery`, squashAtomCommandFailure(result));
  };

  const confirmCreate = async (item: BotRouterInboxItem) => {
    if (!canConfirmIssueCreate || !begin(item.id, "confirm_create")) return;
    const result = await confirmIssueCreate({ environmentId, input: { itemId: item.id } });
    end(item.id);
    if (result._tag === "Success") {
      onRefresh();
      if (result.value.ok === false) {
        fail(
          gt`Could not create the issue`,
          new Error(result.value.message ?? m(msg("An error occurred."))),
        );
        return;
      }
      recordReceipt(item, "confirm_create");
      const issueUrl = result.value.issueUrl;
      const message = result.value.message;
      if (issueUrl === null) {
        Dialog.alert(
          gt`Issue creation started`,
          message ?? gt`The issue creation session was started.`,
        );
      } else if (message !== null && message.trim() !== "") {
        Dialog.alert(gt`Issue created`, `${message}\n${issueUrl}`);
      }
      const openedThreadId = result.value.sideChatThreadId ?? result.value.threadId;
      if (openedThreadId !== null) onOpenThread(openedThreadId);
      return;
    }
    if (!isAtomCommandInterrupted(result))
      fail(gt`Could not create the issue`, squashAtomCommandFailure(result));
  };

  const runTriageAction = async (
    item: BotRouterInboxItem,
    action: BotRouterTriageAction,
    options?: { readonly projectId?: ProjectId; readonly threadId?: ThreadId },
  ) => {
    if (!canActOnTriage || !begin(item.id, action)) return;
    const result = await actOnTriage({
      environmentId,
      input: {
        itemId: item.id,
        action,
        ...(options?.projectId === undefined ? {} : { projectId: options.projectId }),
        ...(options?.threadId === undefined ? {} : { threadId: options.threadId }),
      },
    });
    end(item.id);
    if (result._tag === "Success") {
      onRefresh();
      if (result.value.ok === false) {
        fail(
          gt`Could not handle the issue proposal`,
          new Error(result.value.message ?? m(msg("An error occurred."))),
        );
        return;
      }
      if (action === "start_lane") {
        recordReceipt(item, "start_lane");
        const openedThreadId = result.value.threadId ?? result.value.laneThreadId;
        if (openedThreadId !== null) onOpenThread(openedThreadId);
        else Dialog.alert(gt`Thread started`, result.value.message ?? gt`The thread was started.`);
        return;
      }
      if (action === "continue_thread") {
        recordReceipt(item, "continue_thread");
        const openedThreadId = result.value.threadId ?? result.value.laneThreadId;
        if (openedThreadId !== null) onOpenThread(openedThreadId);
        else
          Dialog.alert(gt`Sent to existing thread`, gt`The issue was sent to the existing thread.`);
        return;
      }
      if (action === "clarify") {
        recordReceipt(item, "clarify");
        const prompt = result.value.clarificationPrompt;
        const botThreadId = result.value.threadId ?? overview?.botThreadId ?? null;
        if (prompt === null || prompt.trim() === "") return;
        if (botThreadId === null) {
          Dialog.alert(gt`Ask the Bot to clarify`, prompt);
          return;
        }
        const draftKey = scopedThreadKey({ environmentId, threadId: botThreadId });
        const existing = getComposerDraftSnapshot(draftKey).text;
        appendComposerDraftText(draftKey, existing.trim() === "" ? prompt : `\n\n${prompt}`);
        // The Bot tab already shows this thread; pushing it again would stack a duplicate route.
        if (currentThreadId !== botThreadId) onOpenThread(botThreadId);
        return;
      }
      if (action === "add_todo") {
        recordReceipt(item, "add_todo");
        // Server copy is English; keep the visible dialog localized.
        Dialog.alert(gt`Added to the Todo list`, gt`Saved to the Delivery ledger Todo list.`);
        return;
      }
      recordReceipt(item, "ignore");
      return;
    }
    if (!isAtomCommandInterrupted(result))
      fail(gt`Could not handle the issue proposal`, squashAtomCommandFailure(result));
  };

  const createMcm = async (item: BotRouterInboxItem) => {
    if (item.delivery === undefined) return;
    const activeThreadId = item.delivery.activeMcmThreadId;
    if (activeThreadId !== undefined) {
      onOpenThread(activeThreadId);
      return;
    }
    if (!canCreateMcm || !begin(item.id, "create_mcm")) return;
    const result = await createMcmPlan({
      environmentId,
      input: { id: item.delivery.workItemId },
    });
    end(item.id);
    if (result._tag === "Success") {
      recordReceipt(item, "create_mcm");
      onRefresh();
      onOpenThread(result.value.threadId);
      return;
    }
    if (!isAtomCommandInterrupted(result))
      fail(gt`Could not create the MCM plan`, squashAtomCommandFailure(result));
  };

  const skipRelease = async (item: BotRouterInboxItem) => {
    if (
      !canSkipRelease ||
      !canRefreshDelivery ||
      item.delivery === undefined ||
      !begin(item.id, "skip_release")
    ) {
      return;
    }
    const result = await mutateWorkItem({
      environmentId,
      input: {
        type: "skip_release",
        commandId: CommandId.make(uuidv4()),
        id: item.delivery.workItemId,
        expectedVersion: item.delivery.workItemVersion,
        scopeRevision: item.delivery.scopeRevision,
      },
    });
    if (result._tag !== "Success") {
      end(item.id);
      if (!isAtomCommandInterrupted(result))
        fail(gt`Could not skip release`, squashAtomCommandFailure(result));
      return;
    }
    const refreshResult = await refreshDelivery({
      environmentId,
      input: { id: item.delivery.workItemId },
    });
    end(item.id);
    onRefresh();
    if (refreshResult._tag === "Success") {
      const syncError = refreshResult.value.item.delivery?.syncError;
      if (syncError && /completed state/iu.test(syncError)) {
        Dialog.alert(
          gt`Choose the completed ONES state`,
          gt`Release was skipped. Select a completed state to finish this delivery.`,
        );
        return;
      }
      recordReceipt(item, "skip_release");
      return;
    }
    if (!isAtomCommandInterrupted(refreshResult))
      fail(gt`Could not refresh delivery`, squashAtomCommandFailure(refreshResult));
  };

  const permissions = {
    canAct,
    canDismiss,
    canMutateWorkItem,
    canRefreshDelivery,
    canCreateMcm,
    canSkipRelease,
    canConfirmIssueCreate,
    canActOnTriage,
    canRespondToRuntimeRequest,
  };

  const resolvePrimaryAction = (
    item: BotRouterInboxItem,
    options?: { readonly projectId?: ProjectId; readonly selectedProjectId?: ProjectId },
  ): MobileBotPrimaryInboxAction | null => {
    const kind = resolveBotInboxPrimaryKind(
      item,
      permissions,
      options?.selectedProjectId === undefined
        ? undefined
        : { selectedProjectId: options.selectedProjectId },
    );
    if (kind === null) return null;
    const activeKind = busyByItemId[item.id];
    const run = () => {
      switch (kind) {
        case "reset_circuit":
          void performWatchdogAction(item, "reset_circuit");
          return;
        case "recover_now":
          void performWatchdogAction(item, "recover_now");
          return;
        case "approve":
          void approve(item);
          return;
        case "confirm_scope":
          void confirmScope(item);
          return;
        case "create_mcm":
          void createMcm(item);
          return;
        case "refresh_delivery":
          void refreshDeliveryStatus(item);
          return;
        case "confirm_create":
          void confirmCreate(item);
          return;
        case "continue_thread":
          void runTriageAction(
            item,
            "continue_thread",
            item.triage?.matchedThread !== undefined
              ? { threadId: item.triage.matchedThread.threadId }
              : undefined,
          );
          return;
        case "start_lane":
          void runTriageAction(
            item,
            "start_lane",
            options?.projectId !== undefined ? { projectId: options.projectId } : undefined,
          );
          return;
        case "clarify":
        case "add_todo":
        case "ignore":
          void runTriageAction(item, kind);
          return;
      }
    };
    return {
      kind,
      label: formatBotInboxPrimaryActionLabel(kind, item, m),
      busy: activeKind === kind,
      disabled: activeKind !== undefined,
      run,
    };
  };

  const lanes = Array.isArray(overview?.lanes) ? overview.lanes : [];
  const existingLaneIds = new Set(
    lanes.filter((lane) => lane.laneExists).map((lane) => String(lane.laneThreadId)),
  );

  return {
    items,
    buckets,
    badge,
    lanes,
    existingLaneIds,
    settledReceipts,
    busyByItemId,
    busyGroupKeys,
    clearingAllUpdates,
    permissions,
    performWatchdogAction,
    approve,
    decline,
    answerUserInput,
    muteThread,
    dismiss,
    dismissGroup,
    dismissAllUpdates,
    confirmScope,
    refreshDeliveryStatus,
    confirmCreate,
    createMcm,
    skipRelease,
    runTriageAction,
    resolvePrimaryAction,
  };
}

export type MobileBotInboxActions = ReturnType<typeof useMobileBotInboxActions>;
