import { BOT_ROUTER_INBOX_KIND_LABELS } from "@t3tools/client-runtime/bot-inbox";
import type { BotRouterInboxItem, ProjectId, ThreadId } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { cn } from "../../lib/cn";
import type { MobileBotInboxActions, MobileBotSettledReceipt } from "./useMobileBotInboxActions";

const CARD_ACCENT: Readonly<Record<BotRouterInboxItem["kind"], string>> = {
  watchdog_circuit_open: "border-l-danger-foreground",
  watchdog_confirmation: "border-l-warning-foreground",
  lane_attention: "border-l-warning-foreground",
  triage_proposal: "border-l-primary",
  delivery_attention: "border-l-primary",
  issue_create_confirm: "border-l-primary",
  approval: "border-l-border",
  user_input: "border-l-border",
  milestone_ready: "border-l-border",
  mention: "border-l-border",
};

function TrackerPill({ tracker }: { readonly tracker: string }) {
  const gt = useGT();
  const label = tracker === "meituan" ? gt`ONES` : tracker === "github" ? gt`GitHub` : tracker;
  return (
    <Text className="rounded-md bg-secondary px-1.5 py-0.5 text-2xs font-t3-medium text-foreground-muted">
      {label}
    </Text>
  );
}

/** One flat Router decision card with exactly one primary button. */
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
  const triage = item.kind === "triage_proposal" ? item.triage : undefined;
  const delivery = item.delivery;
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
  const laneThreadId = item.laneThreadId;
  const targetThreadId = item.targetThreadId;
  // The lane thread only exists after `botLaneEnsure`; never navigate to a lane the server will
  // report as "Thread not found". Approvals and questions always keep their target thread reachable.
  const laneExists = laneThreadId !== null && inbox.existingLaneIds.has(String(laneThreadId));
  const showOpenThread =
    item.kind !== "triage_proposal" &&
    item.kind !== "delivery_attention" &&
    targetThreadId !== null;
  const showOpenLane = item.kind !== "delivery_attention" && laneExists;
  const awaitingPlanBody =
    delivery?.reason === "awaiting_plan"
      ? delivery.activeMcmThreadId !== undefined
        ? gt`An MCM plan session is running for #${{ issueId: delivery.issueId }}; open the session or skip release to finish.`
        : delivery.changedServices === 1
          ? gt`All required pull requests for #${{ issueId: delivery.issueId }} are merged; create an MCM plan for 1 changed service or skip release to finish.`
          : gt`All required pull requests for #${{ issueId: delivery.issueId }} are merged; create an MCM plan for ${{ count: delivery.changedServices }} changed services or skip release to finish.`
      : null;
  const summaryBody = awaitingPlanBody ?? item.summary;
  const dismiss =
    inbox.permissions.canDismiss &&
    item.kind !== "delivery_attention" &&
    item.kind !== "triage_proposal" ? (
      <Button
        label={gt`Dismiss`}
        size="compact"
        tone="text"
        disabled={anyBusy}
        onPress={() => void inbox.dismiss(item)}
      />
    ) : null;

  return (
    <View className={cn("flex-col gap-2 border-l-2 py-1 pl-4", CARD_ACCENT[item.kind])}>
      <View className="flex-row flex-wrap items-center gap-2">
        {triage !== undefined ? (
          <TrackerPill tracker={triage.tracker} />
        ) : delivery !== undefined ? (
          <TrackerPill tracker={delivery.provider} />
        ) : null}
        <Text className="text-2xs font-t3-medium text-foreground-muted">
          {m(BOT_ROUTER_INBOX_KIND_LABELS[item.kind])}
        </Text>
        {triage !== undefined ? (
          <Text data-privacy="project" className="text-2xs text-foreground-muted" numberOfLines={1}>
            {activeProjectTitle}
          </Text>
        ) : null}
        {triage !== undefined ? (
          <Text className="font-mono text-xs font-medium text-foreground">{triage.displayKey}</Text>
        ) : null}
        {delivery !== undefined ? (
          <Text className="font-mono text-xs text-foreground-muted">#{delivery.issueId}</Text>
        ) : null}
        {delivery !== undefined ? (
          <Text className="text-2xs text-foreground-muted tabular-nums">
            {gt`PR`} {delivery.mergedPullRequests}/{delivery.requiredPullRequests}
            {delivery.provider === "meituan"
              ? ` · ${gt`Services`} ${delivery.releasedServices}/${delivery.changedServices}`
              : ""}
          </Text>
        ) : null}
      </View>

      <Text className="text-sm font-t3-semibold leading-5 text-foreground" data-privacy="title">
        {item.targetTitle}
      </Text>

      {triage !== undefined ? (
        <View className="gap-1">
          <View className="flex-row gap-3">
            <Text className="w-16 text-xs font-t3-medium text-foreground-muted">{gt`Problem`}</Text>
            <Text className="min-w-0 flex-1 text-xs text-foreground">{triage.problemSummary}</Text>
          </View>
          <View className="flex-row gap-3">
            <Text className="w-16 text-xs font-t3-medium text-foreground-muted">
              {gt({ context: "triage summary label for suspected code files" })`Files`}
            </Text>
            <Text className="min-w-0 flex-1 font-mono text-xs text-foreground">
              {triage.suspectedFiles.length === 0
                ? gt`No files inferred yet`
                : triage.suspectedFiles.join(", ")}
            </Text>
          </View>
          {triage.missingInfo.trim() === "" ? null : (
            <View className="flex-row gap-3">
              <Text className="w-16 text-xs font-t3-medium text-foreground-muted">
                {gt({ context: "triage summary label for missing information" })`Missing`}
              </Text>
              <Text className="min-w-0 flex-1 text-xs text-foreground">{triage.missingInfo}</Text>
            </View>
          )}
        </View>
      ) : summaryBody.trim() === "" ? null : (
        <Text className="text-xs text-foreground-muted" data-privacy="title">
          {summaryBody}
        </Text>
      )}

      {matchedThread !== undefined ? (
        <View className="gap-1 rounded-md bg-subtle px-3 py-2">
          <Text className="text-2xs font-t3-medium text-foreground-muted">{gt`Active thread`}</Text>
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

      {triage !== undefined && hasProjectChoices && inbox.permissions.canActOnTriage ? (
        <View className="flex-row flex-wrap gap-2">
          {candidateProjects.map((candidate) => {
            const selected = candidate.projectId === activeProjectId;
            return (
              <Pressable
                key={String(candidate.projectId)}
                accessibilityRole="button"
                accessibilityState={{ selected }}
                disabled={anyBusy}
                onPress={() => setSelectedProjectId(candidate.projectId)}
              >
                <Text
                  data-privacy="project"
                  className={cn(
                    "max-w-48 rounded-full border px-3 py-1 text-xs",
                    selected
                      ? "border-primary bg-secondary text-foreground"
                      : "border-border text-foreground-muted",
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

      <View className="flex-row flex-wrap items-center gap-2 pt-1">
        {primary !== null ? (
          <Button
            label={primary.label}
            size="compact"
            tone="primary"
            loading={primary.busy}
            disabled={primary.disabled}
            onPress={primary.run}
          />
        ) : null}
        {delivery !== undefined &&
        delivery.canSkipRelease === true &&
        inbox.permissions.canSkipRelease &&
        inbox.permissions.canRefreshDelivery ? (
          <Button
            label={gt`Skip release & finish`}
            size="compact"
            tone="secondary"
            loading={activeAction === "skip_release"}
            disabled={anyBusy}
            onPress={() => void inbox.skipRelease(item)}
          />
        ) : null}
        {triage !== undefined && inbox.permissions.canActOnTriage ? (
          <>
            {matchedThread !== undefined && primary?.kind !== "start_lane" ? (
              <Button
                label={gt`Start new lane`}
                size="compact"
                tone="secondary"
                loading={activeAction === "start_lane"}
                disabled={anyBusy}
                onPress={() => void inbox.runTriageAction(item, "start_lane", projectOverride)}
              />
            ) : null}
            <Button
              label={gt`Clarify`}
              size="compact"
              tone="secondary"
              loading={activeAction === "clarify"}
              disabled={anyBusy}
              onPress={() => void inbox.runTriageAction(item, "clarify")}
            />
            <Button
              label={gt`Add to Todo`}
              size="compact"
              tone="text"
              loading={activeAction === "add_todo"}
              disabled={anyBusy}
              onPress={() => void inbox.runTriageAction(item, "add_todo", projectOverride)}
            />
            <Button
              label={gt`Ignore`}
              size="compact"
              tone="text"
              loading={activeAction === "ignore"}
              disabled={anyBusy}
              onPress={() => void inbox.runTriageAction(item, "ignore")}
            />
          </>
        ) : null}
        {delivery !== undefined && onOpenLedger !== undefined ? (
          <Button label={gt`Open ledger`} size="compact" tone="secondary" onPress={onOpenLedger} />
        ) : null}
        {delivery !== undefined &&
        delivery.canRefreshDelivery &&
        inbox.permissions.canRefreshDelivery &&
        !(primary !== null && primary.kind === "refresh_delivery") ? (
          <Button
            label={gt`Refresh delivery`}
            size="compact"
            tone="text"
            loading={activeAction === "refresh_delivery"}
            disabled={anyBusy}
            onPress={() => void inbox.refreshDeliveryStatus(item)}
          />
        ) : null}
        {showOpenThread ? (
          <Button
            label={gt`Open thread`}
            size="compact"
            tone="secondary"
            onPress={() => {
              if (targetThreadId !== null) onOpenThread(targetThreadId);
            }}
          />
        ) : null}
        {showOpenLane ? (
          <Button
            label={gt`Open lane`}
            size="compact"
            tone={showOpenThread ? "text" : "secondary"}
            onPress={() => {
              if (laneThreadId !== null) onOpenThread(laneThreadId);
            }}
          />
        ) : null}
        {dismiss}
      </View>
    </View>
  );
}

/** One-line muted confirmation shown in place of the card it settled. */
export function BotSettledReceiptRow({ receipt }: { readonly receipt: MobileBotSettledReceipt }) {
  return (
    <View className="flex-row items-center gap-2 border-l-2 border-border py-1.5 pl-4">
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
