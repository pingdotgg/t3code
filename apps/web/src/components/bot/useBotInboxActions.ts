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
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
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
import { useNavigate } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { useRef, useState } from "react";

import { queueBotHandoff } from "../../lib/botHandoff";
import { randomUUID } from "../../lib/utils";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { rankInboxItems } from "./botSuperAgent.logic";

/** One in-place confirmation left in the stream after a decision is taken. */
export interface BotSettledReceipt {
  readonly id: string;
  readonly itemId: string;
  readonly actionLabel: string;
  readonly subject: string;
  readonly settledAt: number;
}

export interface BotPrimaryInboxAction {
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
  readonly receipts: ReadonlyArray<BotSettledReceipt>;
}

/**
 * Every Router inbox mutation plus its permission atom, shared by the stream cards and the queue
 * dock. Successful decisions leave a one-line receipt so the in-place card folds into the stream.
 */
export function useBotInboxActions({
  environmentId,
  overview,
  onRefresh,
}: {
  readonly environmentId: EnvironmentId;
  readonly overview: BotRouterOverviewSnapshot | null | undefined;
  readonly onRefresh: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();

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
  const respondToApproval = useAtomCommand(threadEnvironment.respondToApproval, {
    reportFailure: false,
  });
  const respondToUserInput = useAtomCommand(threadEnvironment.respondToUserInput, {
    reportFailure: false,
  });

  // A synchronous guard stops same-tick duplicate RPCs (a stream card and the queue dock both
  // clicked), while the state map drives spinners and per-card disabling.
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

  // The Bot page remounts per environment, but a caller can switch environments in place.
  if (receiptState.environmentId !== environmentId) {
    setReceiptState({ environmentId, receipts: [] });
  }
  const items = Array.isArray(overview?.inboxItems) ? rankInboxItems(overview.inboxItems) : [];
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
    const receipt: BotSettledReceipt = {
      id: randomUUID(),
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

  const openThread = (threadId: ThreadId) => {
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(environmentId, threadId)),
    });
  };

  const performWatchdogAction = async (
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
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Watchdog action failed`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
        }),
      );
    }
  };

  const respondApprovalDecision = async (
    item: BotRouterInboxItem,
    decision: ProviderApprovalDecision,
    actionKind: "approve" | "decline",
  ) => {
    const approval = item.approval;
    const requestThreadId = item.requestThreadId ?? item.targetThreadId;
    if (
      !canRespondToRuntimeRequest ||
      approval === undefined ||
      requestThreadId === null ||
      !begin(item.id, actionKind)
    ) {
      return;
    }
    const result = await respondToApproval({
      environmentId,
      input: {
        threadId: requestThreadId,
        requestId: approval.requestId,
        decision,
      },
    });
    end(item.id);
    if (result._tag === "Success") {
      recordReceipt(item, actionKind);
      onRefresh();
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not respond to the approval`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
        }),
      );
    }
  };

  const approve = async (item: BotRouterInboxItem, decision: ProviderApprovalDecision = "accept") =>
    respondApprovalDecision(item, decision, "approve");

  const decline = async (item: BotRouterInboxItem) =>
    respondApprovalDecision(item, "decline", "decline");

  const answerUserInput = async (item: BotRouterInboxItem, answers: ProviderUserInputAnswers) => {
    const userInput = item.userInput;
    const requestThreadId = item.requestThreadId ?? item.targetThreadId;
    if (
      !canRespondToRuntimeRequest ||
      userInput === undefined ||
      requestThreadId === null ||
      !begin(item.id, "answer_user_input")
    ) {
      return;
    }
    const result = await respondToUserInput({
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
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not answer the question`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
        }),
      );
    }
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
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not mute supervision`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
        }),
      );
    }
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
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not dismiss`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
        }),
      );
    }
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
      if (dismissedItem !== undefined) {
        recordReceipt(dismissedItem, "dismiss");
      }
      if ((result.value.failedIds?.length ?? 0) > 0) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not dismiss all items`,
            description: gt`Some items could not be dismissed. Try again.`,
          }),
        );
      }
      onRefresh();
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not dismiss`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
        }),
      );
    }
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
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not dismiss all items`,
            description: gt`Some items could not be dismissed. Try again.`,
          }),
        );
      }
      onRefresh();
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not dismiss`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
        }),
      );
    }
  };

  const confirmScope = async (item: BotRouterInboxItem) => {
    if (!canMutateWorkItem || item.delivery === undefined || !begin(item.id, "confirm_scope")) {
      return;
    }
    const result = await mutateWorkItem({
      environmentId,
      input: {
        type: "confirm_scope",
        commandId: CommandId.make(randomUUID()),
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
            toastManager.add(
              stackedThreadToast({
                type: "error",
                title: gt`Delivery scope confirmed, but refreshing delivery status failed.`,
                description:
                  thrownErrorMessage(squashAtomCommandFailure(refreshResult), m) ?? gt`Try again.`,
              }),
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
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not confirm the delivery scope`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
        }),
      );
    }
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
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not refresh delivery`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
        }),
      );
    }
  };

  const confirmCreate = async (item: BotRouterInboxItem) => {
    if (!canConfirmIssueCreate || !begin(item.id, "confirm_create")) return;
    const result = await confirmIssueCreate({ environmentId, input: { itemId: item.id } });
    end(item.id);
    if (result._tag === "Success") {
      onRefresh();
      if (result.value.ok === false) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not create the issue`,
            description: result.value.message ?? gt`Try again.`,
          }),
        );
        return;
      }
      recordReceipt(item, "confirm_create");
      const issueUrl = result.value.issueUrl;
      const message = result.value.message;
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: issueUrl === null ? gt`Issue creation started` : gt`Issue created`,
          description:
            issueUrl === null
              ? (message ?? gt`The issue creation session was started.`)
              : message !== null && message.trim() !== ""
                ? `${message}\n${issueUrl}`
                : issueUrl,
        }),
      );
      const openedThreadId = result.value.sideChatThreadId ?? result.value.threadId;
      if (openedThreadId !== null) openThread(openedThreadId);
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not create the issue`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
        }),
      );
    }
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
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not handle the issue proposal`,
            description: result.value.message ?? gt`Try again.`,
          }),
        );
        return;
      }
      if (action === "start_lane") {
        recordReceipt(item, "start_lane");
        toastManager.add(
          stackedThreadToast({
            type: "success",
            title: gt`Thread started`,
            description: result.value.message ?? gt`The thread is now supervised by the Bot.`,
          }),
        );
        const openedThreadId = result.value.threadId ?? result.value.laneThreadId;
        if (openedThreadId !== null) openThread(openedThreadId);
        return;
      }
      if (action === "continue_thread") {
        recordReceipt(item, "continue_thread");
        toastManager.add(
          stackedThreadToast({
            type: "success",
            title: gt`Sent to existing thread`,
            // Server copy is English; keep the visible toast localized.
            description: gt`The issue was sent to the existing thread.`,
          }),
        );
        const openedThreadId = result.value.threadId ?? result.value.laneThreadId;
        if (openedThreadId !== null) openThread(openedThreadId);
        return;
      }
      if (action === "clarify") {
        recordReceipt(item, "clarify");
        const prompt = result.value.clarificationPrompt;
        if (prompt !== null && prompt.trim() !== "") {
          queueBotHandoff(environmentId, prompt);
          toastManager.add(
            stackedThreadToast({
              type: "info",
              title: gt`Clarification added to the Bot prompt`,
              description: gt`Review it in the Bot thread before sending.`,
            }),
          );
        }
        return;
      }
      if (action === "add_todo") {
        recordReceipt(item, "add_todo");
        toastManager.add(
          stackedThreadToast({
            type: "success",
            title: gt`Added to the Todo list`,
            // Server copy is English; keep the visible toast localized.
            description: gt`Saved to the Delivery ledger Todo list.`,
          }),
        );
        return;
      }
      recordReceipt(item, "ignore");
      toastManager.add(
        stackedThreadToast({
          type: "info",
          title: gt`Issue ignored`,
          description: gt`It will not be proposed again.`,
        }),
      );
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not handle the issue proposal`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
        }),
      );
    }
  };

  const viewRequirement = (item: BotRouterInboxItem) => {
    if (item.delivery === undefined) return;
    // The Bot ledger can open the work item's detail drawer directly from the delivery record.
    void navigate({
      to: "/bot",
      search: {
        env: environmentId,
        view: "ledger",
        workItemId: item.delivery.workItemId,
        environmentId,
        provider: item.delivery.provider,
        issueProvider: item.delivery.provider,
        issueId: item.delivery.issueId,
        issueUrl: item.delivery.issueUrl,
        issueProjectId: item.delivery.projectId,
        issueScope: item.delivery.repository,
      },
    });
  };

  const createMcm = async (item: BotRouterInboxItem) => {
    if (item.delivery === undefined) return;
    const activeThreadId = item.delivery.activeMcmThreadId;
    if (activeThreadId !== undefined) {
      openThread(activeThreadId);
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
      openThread(result.value.threadId);
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not create the MCM plan`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
        }),
      );
    }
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
        commandId: CommandId.make(randomUUID()),
        id: item.delivery.workItemId,
        expectedVersion: item.delivery.workItemVersion,
        scopeRevision: item.delivery.scopeRevision,
      },
    });
    if (result._tag !== "Success") {
      end(item.id);
      if (!isAtomCommandInterrupted(result)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not skip release`,
            description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
          }),
        );
      }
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
        viewRequirement(item);
        toastManager.add(
          stackedThreadToast({
            type: "info",
            title: gt`Choose the completed ONES state`,
            description: gt`Release was skipped. Select a completed state to finish this delivery.`,
          }),
        );
        return;
      }
      recordReceipt(item, "skip_release");
      return;
    }
    if (!isAtomCommandInterrupted(refreshResult)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not refresh delivery`,
          description:
            thrownErrorMessage(squashAtomCommandFailure(refreshResult), m) ?? gt`Try again.`,
        }),
      );
    }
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

  /** The one primary decision a card offers; `null` when the reader can only open or dismiss. */
  const resolvePrimaryAction = (
    item: BotRouterInboxItem,
    options?: { readonly projectId?: ProjectId; readonly selectedProjectId?: ProjectId },
  ): BotPrimaryInboxAction | null => {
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
        case "approve":
          void approve(item);
          return;
        case "reset_circuit":
          void performWatchdogAction(item, "reset_circuit");
          return;
        case "recover_now":
          void performWatchdogAction(item, "recover_now", true);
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
    viewRequirement,
    openThread,
    resolvePrimaryAction,
  };
}

export type BotInboxActions = ReturnType<typeof useBotInboxActions>;
