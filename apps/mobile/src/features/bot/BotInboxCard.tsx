import {
  BOT_ROUTER_INBOX_KIND_LABELS,
  canDismissBotRouterInboxItem,
  formatBotInboxSummary,
  formatDeliveryPullRequestShortRef,
  formatIssueTrackerLabel,
} from "@t3tools/client-runtime/bot-inbox";
import type { MenuAction } from "@react-native-menu/menu";
import type { BotRouterInboxItem, ProjectId, ThreadId } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { Menu } from "../../components/ui/Menu";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { cn } from "../../lib/cn";
import { formatMobileCompactAge } from "./bot.logic";
import type { MobileBotInboxActions, MobileBotSettledReceipt } from "./useMobileBotInboxActions";

const KIND_PILL_CLASS: Readonly<Record<BotRouterInboxItem["kind"], string>> = {
  watchdog_circuit_open: "bg-danger/15 text-danger-foreground",
  watchdog_confirmation: "bg-warning/15 text-warning-foreground",
  lane_attention: "bg-warning/15 text-warning-foreground",
  approval: "bg-warning/15 text-warning-foreground",
  user_input: "bg-primary/15 text-primary",
  triage_proposal: "bg-subtle text-foreground-muted",
  delivery_attention: "bg-primary/15 text-primary",
  issue_create_confirm: "bg-subtle text-foreground-muted",
  milestone_ready: "bg-subtle text-foreground-muted",
  mention: "bg-subtle text-foreground-muted",
};

function kindPillClass(item: BotRouterInboxItem): string {
  if (
    item.kind === "delivery_attention" &&
    (item.delivery?.reason === "delivery_exception" || item.delivery?.reason === "sync_error")
  ) {
    return "bg-danger/15 text-danger-foreground";
  }
  return KIND_PILL_CLASS[item.kind];
}

function ActionMoreButton(props: {
  readonly disabled: boolean;
  readonly onPress?: () => void;
  readonly actions: MenuAction[];
  readonly onSelect: (id: string) => void;
}) {
  const gt = useGT();
  if (props.actions.length === 0) return null;
  return (
    <Menu
      actions={props.actions}
      onPressAction={({ nativeEvent }) => props.onSelect(nativeEvent.event)}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`More actions`}
        disabled={props.disabled}
        className={cn(
          "min-h-11 flex-row items-center justify-center rounded-full px-3 active:bg-subtle",
          props.disabled && "opacity-50",
        )}
      >
        <Text className="text-xs font-t3-medium text-foreground-muted">{gt`More`}</Text>
      </Pressable>
    </Menu>
  );
}

/** One flat Router decision card with at most two visible actions and a native More menu. */
export function BotInboxCard({
  item,
  inbox,
  onOpenThread,
  onOpenLedger,
}: {
  readonly item: BotRouterInboxItem;
  readonly inbox: MobileBotInboxActions;
  readonly onOpenThread: (threadId: ThreadId) => void;
  readonly onOpenLedger?: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [selectedProjectId, setSelectedProjectId] = useState<ProjectId | undefined>(undefined);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const triage = item.kind === "triage_proposal" ? item.triage : undefined;
  const delivery = item.delivery;
  const approval = item.kind === "approval" ? item.approval : undefined;
  const userInput = item.kind === "user_input" ? item.userInput : undefined;
  const candidateProjects = triage?.candidateProjects;
  const hasProjectChoices = candidateProjects !== undefined && candidateProjects.length > 1;
  const selectedCandidate = candidateProjects?.find(
    (candidate) => candidate.projectId === selectedProjectId,
  );
  const activeProjectId = selectedCandidate?.projectId ?? triage?.projectId;
  const activeProjectTitle = selectedCandidate?.projectTitle ?? triage?.projectTitle;
  const projectOverride =
    hasProjectChoices && activeProjectId !== undefined ? { projectId: activeProjectId } : undefined;
  const matchedThread = triage?.matchedThread;
  const activeAction = inbox.busyByItemId[item.id];
  const anyBusy = activeAction !== undefined;
  const primaryOptions =
    activeProjectId === undefined
      ? projectOverride
      : projectOverride !== undefined
        ? { ...projectOverride, selectedProjectId: activeProjectId }
        : { selectedProjectId: activeProjectId };
  const primary = inbox.resolvePrimaryAction(item, primaryOptions);
  const openThreadId =
    (item.kind === "approval" || item.kind === "user_input"
      ? (item.requestThreadId ?? item.targetThreadId)
      : item.targetThreadId) ??
    item.issueCreate?.sourceThreadId ??
    null;
  const canDismiss =
    inbox.permissions.canDismiss &&
    canDismissBotRouterInboxItem(item) &&
    item.kind !== "milestone_ready" &&
    item.kind !== "mention";
  const summaryBody = formatBotInboxSummary(item, m).trim();
  const issueCreate = item.kind === "issue_create_confirm" ? item.issueCreate : undefined;
  const issueCreateTracker =
    issueCreate === undefined ? null : formatIssueTrackerLabel(issueCreate.tracker);
  const deliveryPullRequests = delivery?.pullRequests ?? [];
  const deliveryServices = delivery?.services ?? [];
  const hiddenPullRequests =
    delivery === undefined
      ? 0
      : Math.max(0, delivery.requiredPullRequests - deliveryPullRequests.length);
  const hiddenServices =
    delivery === undefined ? 0 : Math.max(0, delivery.changedServices - deliveryServices.length);
  const showDeliveryMeta =
    item.kind === "delivery_attention" &&
    delivery !== undefined &&
    (deliveryPullRequests.length > 0 ||
      deliveryServices.length > 0 ||
      hiddenPullRequests > 0 ||
      hiddenServices > 0 ||
      (delivery.provider === "meituan" && delivery.changedServices === 0));
  const commandPreview = approval === undefined ? null : (approval.prompt ?? item.detail ?? null);
  const question = userInput?.questions[0];
  const quickOptions =
    userInput !== undefined &&
    question !== undefined &&
    userInput.responseCapability !== "not_resumable" &&
    inbox.permissions.canRespondToRuntimeRequest &&
    userInput.questions.length === 1 &&
    question.multiSelect !== true &&
    question.options.length >= 1 &&
    question.options.length <= 4
      ? question.options.map((option) => ({
          key: option.value ?? option.label.trim(),
          label: option.label,
          value: option.value ?? option.label.trim(),
        }))
      : [];
  const canRespondApproval =
    approval !== undefined &&
    approval.responseCapability === "live" &&
    (item.requestThreadId ?? item.targetThreadId) !== null &&
    inbox.permissions.canRespondToRuntimeRequest;
  const supportsSessionApproval =
    canRespondApproval &&
    (approval.options === undefined ||
      approval.options.some((option) => option.decision === "acceptForSession"));
  const canActOnTriage = triage !== undefined && inbox.permissions.canActOnTriage;
  const canSkipRelease =
    delivery !== undefined &&
    delivery.canSkipRelease === true &&
    inbox.permissions.canSkipRelease &&
    inbox.permissions.canRefreshDelivery;
  const watchdogItem =
    item.kind === "watchdog_circuit_open" || item.kind === "watchdog_confirmation";
  const laneNotice =
    item.laneThreadId !== null && inbox.existingLaneIds.has(String(item.laneThreadId));

  const menuActions: MenuAction[] = [];
  if (triage !== undefined) {
    menuActions.push({
      id: "details",
      title: detailsOpen ? gt`Hide details` : gt`Details`,
    });
    if (canActOnTriage) {
      if (hasProjectChoices && candidateProjects !== undefined) {
        menuActions.push({
          id: "project",
          title: gt`Project`,
          subactions: candidateProjects.map((candidate) => ({
            id: `project:${String(candidate.projectId)}`,
            title: candidate.projectTitle,
            state: candidate.projectId === activeProjectId ? ("on" as const) : ("off" as const),
          })),
        });
      }
      menuActions.push({ id: "clarify", title: gt`Clarify` });
      menuActions.push({ id: "ignore", title: gt`Ignore`, attributes: { destructive: true } });
    }
  } else {
    if (approval !== undefined && supportsSessionApproval) {
      menuActions.push({ id: "allow_session", title: gt`Allow for session` });
    }
    if (openThreadId !== null) {
      menuActions.push({ id: "open_thread", title: gt`Open thread` });
    }
    if (item.kind === "watchdog_circuit_open" && laneNotice && item.laneThreadId !== null) {
      menuActions.push({
        id: "open_lane",
        title: gt`Open supervision`,
      });
    }
    if (canDismiss) {
      menuActions.push({ id: "dismiss", title: gt`Dismiss` });
    }
    if (canSkipRelease) {
      menuActions.push({ id: "skip_release", title: gt`Skip release` });
    }
  }

  const openMoreAction = (id: string) => {
    switch (id) {
      case "details":
        setDetailsOpen((value) => !value);
        return;
      case "clarify":
        void inbox.runTriageAction(item, "clarify");
        return;
      case "ignore":
        void inbox.runTriageAction(item, "ignore");
        return;
      case "allow_session":
        void inbox.approve(item, "acceptForSession");
        return;
      case "open_thread":
        if (openThreadId !== null) onOpenThread(openThreadId);
        return;
      case "open_lane":
        if (item.laneThreadId !== null) onOpenThread(item.laneThreadId);
        return;
      case "dismiss":
        void inbox.dismiss(item);
        return;
      case "skip_release":
        void inbox.skipRelease(item);
        return;
      default:
        if (id.startsWith("project:")) {
          const projectId = id.slice("project:".length);
          const candidate = candidateProjects?.find(
            (entry) => String(entry.projectId) === projectId,
          );
          if (candidate !== undefined) setSelectedProjectId(candidate.projectId);
        }
    }
  };

  const primaryButton =
    primary !== null ? (
      <Button
        label={primary.label}
        tone="primary"
        loading={primary.busy}
        disabled={primary.disabled}
        onPress={primary.run}
      />
    ) : item.kind === "lane_attention" ? (
      laneNotice && item.laneThreadId !== null ? (
        <Button
          label={gt`Open supervision`}
          tone="primary"
          disabled={anyBusy}
          onPress={() => onOpenThread(item.laneThreadId!)}
        />
      ) : item.targetThreadId !== null ? (
        <Button
          label={gt`Open thread`}
          tone="primary"
          disabled={anyBusy}
          onPress={() => onOpenThread(item.targetThreadId!)}
        />
      ) : null
    ) : null;

  const secondaryButton =
    item.kind === "approval" ? (
      canRespondApproval ? (
        <Button
          label={gt`Decline`}
          tone="secondary"
          loading={activeAction === "decline"}
          disabled={anyBusy}
          onPress={() => void inbox.decline(item)}
        />
      ) : openThreadId !== null ? (
        <Button
          label={gt`Open thread`}
          tone="secondary"
          disabled={anyBusy}
          onPress={() => onOpenThread(openThreadId)}
        />
      ) : null
    ) : item.kind === "user_input" ? (
      openThreadId !== null ? (
        <Button
          label={gt`Open thread`}
          tone="secondary"
          disabled={anyBusy}
          onPress={() => onOpenThread(openThreadId)}
        />
      ) : null
    ) : watchdogItem ? (
      inbox.permissions.canAct && item.targetThreadId !== null ? (
        <Button
          label={gt`Mute 1h`}
          tone="secondary"
          loading={activeAction === "mute_1h"}
          disabled={anyBusy}
          onPress={() => void inbox.muteThread(item, 60)}
        />
      ) : null
    ) : triage !== undefined ? (
      canActOnTriage ? (
        <Button
          label={gt`Save to To do`}
          tone="secondary"
          loading={activeAction === "add_todo"}
          disabled={anyBusy}
          onPress={() => void inbox.runTriageAction(item, "add_todo", projectOverride)}
        />
      ) : null
    ) : item.kind === "delivery_attention" ? (
      onOpenLedger !== undefined ? (
        <Button
          label={gt`Open deliveries`}
          tone="secondary"
          disabled={anyBusy}
          onPress={onOpenLedger}
        />
      ) : openThreadId !== null ? (
        <Button
          label={gt`Open thread`}
          tone="secondary"
          disabled={anyBusy}
          onPress={() => onOpenThread(openThreadId)}
        />
      ) : null
    ) : item.kind === "issue_create_confirm" ? (
      openThreadId !== null ? (
        <Button
          label={gt`Open thread`}
          tone="secondary"
          disabled={anyBusy}
          onPress={() => onOpenThread(openThreadId)}
        />
      ) : canDismiss ? (
        <Button
          label={gt`Dismiss`}
          tone="secondary"
          disabled={anyBusy}
          onPress={() => void inbox.dismiss(item)}
        />
      ) : null
    ) : item.kind === "lane_attention" ? (
      canDismiss ? (
        <Button
          label={gt`Dismiss`}
          tone="secondary"
          disabled={anyBusy}
          onPress={() => void inbox.dismiss(item)}
        />
      ) : null
    ) : null;

  const showActions = primaryButton !== null || secondaryButton !== null || menuActions.length > 0;
  const age = formatMobileCompactAge(item.createdAt);

  return (
    <View className="gap-2 border-b border-border/60 py-3.5">
      <View className="flex-row items-center gap-2">
        <Text
          className={cn(
            "shrink-0 rounded-full px-2 py-0.5 text-2xs font-t3-medium",
            kindPillClass(item),
          )}
          numberOfLines={1}
        >
          {m(BOT_ROUTER_INBOX_KIND_LABELS[item.kind])}
        </Text>
        <Text
          data-privacy="title"
          className="min-w-0 flex-1 text-sm font-t3-semibold text-foreground"
          numberOfLines={1}
        >
          {item.targetTitle}
        </Text>
        {age !== "" ? (
          <Text className="shrink-0 text-2xs text-foreground-muted tabular-nums">{age}</Text>
        ) : null}
      </View>

      {summaryBody !== "" ? (
        <Text className="text-xs leading-normal text-foreground-muted" numberOfLines={2}>
          {triage !== undefined ? (
            <>
              <Text className="font-mono font-t3-medium text-foreground">{triage.displayKey}</Text>
              {" · "}
            </>
          ) : null}
          {summaryBody}
        </Text>
      ) : null}

      {showDeliveryMeta && delivery !== undefined ? (
        <View className="flex-row flex-wrap items-center gap-1.5">
          {deliveryPullRequests.map((pr) => (
            <Text
              key={pr.url}
              className={cn(
                "rounded-full px-2 py-0.5 text-2xs font-t3-medium",
                pr.merged ? "bg-primary/15 text-primary" : "bg-subtle text-foreground-muted",
              )}
              numberOfLines={1}
            >
              {formatDeliveryPullRequestShortRef(pr.url)} ·{" "}
              {pr.merged ? gt`Merged` : gt`Awaiting merge`}
            </Text>
          ))}
          {hiddenPullRequests > 0 ? (
            <Text
              className="rounded-full bg-subtle px-2 py-0.5 text-2xs font-t3-medium text-foreground-muted"
              numberOfLines={1}
            >
              {gt`+${{ count: hiddenPullRequests }}`}
            </Text>
          ) : null}
          {deliveryServices.map((service) => (
            <Text
              key={`${service.appkey}/${service.target}`}
              className={cn(
                "rounded-full px-2 py-0.5 text-2xs font-t3-medium",
                service.released ? "bg-primary/15 text-primary" : "bg-subtle text-foreground-muted",
              )}
              numberOfLines={1}
            >
              {service.appkey} · {service.target} ·{" "}
              {service.released ? gt`Released` : gt`Awaiting release`}
            </Text>
          ))}
          {hiddenServices > 0 ? (
            <Text
              className="rounded-full bg-subtle px-2 py-0.5 text-2xs font-t3-medium text-foreground-muted"
              numberOfLines={1}
            >
              {gt`+${{ count: hiddenServices }}`}
            </Text>
          ) : null}
          {delivery.provider === "meituan" && delivery.changedServices === 0 ? (
            <Text
              className="rounded-full bg-subtle px-2 py-0.5 text-2xs text-foreground-muted"
              numberOfLines={1}
            >
              {gt`No MCM services (PR-only)`}
            </Text>
          ) : null}
        </View>
      ) : null}

      {issueCreate !== undefined ? (
        <View className="gap-1 rounded-lg bg-subtle px-3 py-2">
          <View className="flex-row flex-wrap items-center gap-1.5">
            {issueCreateTracker !== null ? (
              <Text className="rounded-full bg-card px-2 py-0.5 text-2xs font-t3-medium text-foreground">
                {issueCreateTracker}
              </Text>
            ) : null}
            {issueCreate.projectTitle !== undefined ? (
              <Text
                data-privacy="project"
                className="rounded-full bg-card px-2 py-0.5 text-2xs text-foreground-muted"
                numberOfLines={1}
              >
                {issueCreate.projectTitle}
              </Text>
            ) : null}
            {issueCreate.scope !== undefined && issueCreate.scope.trim() !== "" ? (
              <Text
                className="rounded-full bg-card px-2 py-0.5 text-2xs text-foreground-muted"
                numberOfLines={1}
              >
                {issueCreate.scope}
              </Text>
            ) : null}
          </View>
          {issueCreate.body !== undefined && issueCreate.body.trim() !== "" ? (
            <Text
              data-privacy="message"
              className="text-xs leading-normal text-foreground-muted"
              numberOfLines={2}
            >
              {issueCreate.body.trim()}
            </Text>
          ) : null}
        </View>
      ) : null}

      {commandPreview !== null && commandPreview.trim() !== "" ? (
        <View className="rounded-lg bg-subtle px-3 py-2">
          <Text selectable className="font-mono text-xs text-foreground" numberOfLines={3}>
            {commandPreview}
          </Text>
        </View>
      ) : null}

      {approval !== undefined && approval.responseCapability !== "live" ? (
        <Text className="text-xs leading-normal text-warning-foreground">
          {gt`This request can no longer be approved here. Open the thread to continue.`}
        </Text>
      ) : null}

      {item.kind === "user_input" && userInput !== undefined ? (
        <View className="gap-2">
          {quickOptions.length > 0 ? (
            <View className="flex-row flex-wrap gap-2">
              {quickOptions.map((option) => (
                <Pressable
                  key={option.key}
                  accessibilityRole="button"
                  accessibilityLabel={option.label}
                  disabled={anyBusy}
                  onPress={() =>
                    void inbox.answerUserInput(item, {
                      [question!.id]: option.value,
                    })
                  }
                  className={cn(
                    "min-h-11 justify-center rounded-full border border-border px-3.5 active:bg-subtle",
                    anyBusy && "opacity-50",
                  )}
                >
                  <Text className="text-sm text-foreground" numberOfLines={1}>
                    {option.label}
                  </Text>
                </Pressable>
              ))}
            </View>
          ) : (
            <Text className="text-xs leading-normal text-foreground-muted">
              {gt`Reply in the original thread to answer.`}
            </Text>
          )}
        </View>
      ) : null}

      {triage !== undefined && detailsOpen ? (
        <View className="gap-1.5 rounded-lg bg-subtle px-3 py-2">
          <View className="flex-row gap-2">
            <Text className="w-14 text-2xs font-t3-medium text-foreground-muted">
              {gt({ context: "triage summary label for the issue problem" })`Problem`}
            </Text>
            <Text className="min-w-0 flex-1 text-xs text-foreground">{triage.problemSummary}</Text>
          </View>
          <View className="flex-row gap-2">
            <Text className="w-14 text-2xs font-t3-medium text-foreground-muted">
              {gt({ context: "triage summary label for suspected code files" })`Files`}
            </Text>
            <Text className="min-w-0 flex-1 font-mono text-xs text-foreground">
              {triage.suspectedFiles.length === 0
                ? gt`No files inferred yet`
                : triage.suspectedFiles.join(", ")}
            </Text>
          </View>
          {triage.missingInfo.trim() === "" ? null : (
            <View className="flex-row gap-2">
              <Text className="w-14 text-2xs font-t3-medium text-foreground-muted">
                {gt({ context: "triage summary label for missing information" })`Missing`}
              </Text>
              <Text className="min-w-0 flex-1 text-xs text-foreground">{triage.missingInfo}</Text>
            </View>
          )}
          {activeProjectTitle !== undefined ? (
            <View className="flex-row gap-2">
              <Text className="w-14 text-2xs font-t3-medium text-foreground-muted">
                {gt({ context: "triage summary label for target project" })`Project`}
              </Text>
              <Text data-privacy="project" className="min-w-0 flex-1 text-xs text-foreground">
                {activeProjectTitle}
              </Text>
            </View>
          ) : null}
          {matchedThread !== undefined ? (
            <View className="gap-0.5 pt-1">
              <Text className="text-2xs font-t3-medium text-foreground-muted">
                {gt`Active thread`}
              </Text>
              {hasProjectChoices ? (
                <Text
                  data-privacy="project"
                  className="text-2xs text-foreground-muted"
                  numberOfLines={1}
                >
                  {matchedThread.projectTitle}
                </Text>
              ) : null}
              <Text data-privacy="title" className="text-xs text-foreground" numberOfLines={1}>
                {matchedThread.title}
              </Text>
              {matchedThread.branch !== null && matchedThread.branch.trim() !== "" ? (
                <Text className="font-mono text-2xs text-foreground-muted" numberOfLines={1}>
                  {matchedThread.branch}
                </Text>
              ) : null}
              {matchedThread.reason !== undefined && matchedThread.reason.trim() !== "" ? (
                <Text className="text-2xs text-foreground-muted">{matchedThread.reason}</Text>
              ) : null}
            </View>
          ) : null}
          {hasProjectChoices && canActOnTriage ? (
            <View className="flex-row flex-wrap gap-2 pt-1">
              {candidateProjects.map((candidate) => {
                const selected = candidate.projectId === activeProjectId;
                return (
                  <Pressable
                    key={String(candidate.projectId)}
                    accessibilityRole="button"
                    accessibilityLabel={candidate.projectTitle}
                    accessibilityState={{ selected }}
                    disabled={anyBusy}
                    onPress={() => setSelectedProjectId(candidate.projectId)}
                    className={cn(
                      "min-h-11 justify-center rounded-full border px-3 active:bg-subtle",
                      selected ? "border-primary bg-secondary" : "border-border",
                    )}
                  >
                    <Text
                      data-privacy="project"
                      className={cn(
                        "max-w-48 text-xs",
                        selected ? "text-foreground" : "text-foreground-muted",
                      )}
                      numberOfLines={1}
                    >
                      {candidate.projectTitle}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          ) : null}
        </View>
      ) : null}

      {showActions ? (
        <View className="flex-row flex-wrap items-center gap-2 pt-1">
          {primaryButton}
          {secondaryButton}
          <ActionMoreButton disabled={anyBusy} actions={menuActions} onSelect={openMoreAction} />
        </View>
      ) : null}
    </View>
  );
}

/** One-line muted confirmation shown after an item settles. */
export function BotSettledReceiptRow({ receipt }: { readonly receipt: MobileBotSettledReceipt }) {
  return (
    <View className="flex-row items-center gap-2 py-1.5 pl-1">
      <Text className="text-xs text-foreground-muted">✓</Text>
      <Text
        data-privacy="title"
        className="min-w-0 flex-1 text-xs text-foreground-muted"
        numberOfLines={1}
      >
        <Text className="font-t3-medium text-foreground">{receipt.actionLabel}</Text>
        {" · "}
        {receipt.subject}
      </Text>
    </View>
  );
}
