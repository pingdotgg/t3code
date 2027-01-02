import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import {
  isActiveSubagentStatus,
  workflowMemberCachedLabel,
  type RuntimeSubagent,
  type SubagentWorkflowGroup,
} from "@t3tools/client-runtime/state/subagentRuntime";
import { ThreadId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Subagent } from "@t3tools/contracts/orchestrationV2";
import { deriveSubagentElapsedMs } from "@t3tools/shared/orchestrationTiming";
import { formatDuration, formatLiveDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { T, useGT, useMessages, select } from "gt-react-native";
import { ScrollView, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { Chip } from "../../components/ui/Chip";
import { TREE_TEXT_INSET, TreeRow } from "../../components/ui/TreeRow";
import type { TreeRowProps } from "../../components/ui/TreeRow.types";
import { cn } from "../../lib/cn";
import { useThreadShell } from "../../state/entities";
import { SubagentProviderSegment, useSubagentProvider } from "./SubagentRow";
import { SUBAGENT_TONE_TEXT_CLASS, SubagentStatusDot } from "./SubagentStatusDot";
import {
  nextWorkflowSelection,
  resolveSubagentRowPresentation,
  workflowMemberDetail,
  workflowMemberMetadata,
  workflowRail,
  type WorkflowRailTone,
} from "./threadAgentsPresentation";
import { useVisibleElapsedClock } from "./use-visible-second-clock";
import { useSubagentStop } from "./useSubagentStop";

const RAIL_ICON = {
  working: "circle.inset.filled",
  completed: "checkmark.circle.fill",
  failed: "xmark.circle.fill",
  stopped: "circle",
  queued: "circle.dashed",
} as const satisfies Record<WorkflowRailTone, AppSymbolName>;

/** The top of a collapsible workflow card, with its phase rail. */
export function WorkflowHeaderRow(props: {
  readonly environmentId: EnvironmentId;
  readonly subagent: OrchestrationV2Subagent;
  readonly group: SubagentWorkflowGroup;
  /** Held by the list, whose cells unmount as they scroll away. */
  readonly selectedPhase: string | null;
  readonly onSelectPhase: (phase: string | null) => void;
}) {
  const { group, selectedPhase: selected, onSelectPhase: setSelected } = props;
  const gt = useGT();
  const m = useMessages();
  const rail = workflowRail(group, m);
  const open = rail.find((item) => item.key === selected);
  const label = group.workflow.workflowName ?? group.workflow.title;
  const { statusLabel, tone } = resolveSubagentRowPresentation(props.subagent, false, m);
  const stop = useSubagentStop({ environmentId: props.environmentId, subagent: props.subagent });

  return (
    <>
      <TreeRow
        level={0}
        leading={
          <SymbolView
            name="point.3.connected.trianglepath.dotted"
            size={16}
            tintColorClassName="accent-icon"
            type="monochrome"
          />
        }
        title={label}
        meta={
          <>
            <Text
              textRole="label"
              className={cn("shrink-0 font-t3-medium", SUBAGENT_TONE_TEXT_CLASS[tone])}
            >
              {statusLabel}
            </Text>
            <WorkflowElapsed environmentId={props.environmentId} timing={group.workflow} />
          </>
        }
        onPress={
          rail.length === 0 ? undefined : () => setSelected(nextWorkflowSelection(rail, selected))
        }
        disclosure={open ? "chevron.up" : "chevron.down"}
        accessibilityRole="button"
        accessibilityLabel={gt`${{ label }} workflow, ${{ status: statusLabel }}`}
        accessibilityHint={open ? gt`Collapses the workflow` : gt`Opens the current phase`}
        accessibilityState={{ expanded: open !== undefined }}
        stop={stop}
      />
      {rail.length > 0 ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          className="-mt-1.5"
          contentContainerClassName="gap-2 pr-4 pb-3"
          contentContainerStyle={{ paddingLeft: TREE_TEXT_INSET }}
        >
          {rail.map((item) => {
            const count =
              item.tone === "working" || item.tone === "failed"
                ? `${item.completedCount}/${item.members.length}`
                : null;
            return (
              <Chip
                key={item.key}
                icon={RAIL_ICON[item.tone]}
                label={count ? `${count} ${item.title}` : item.title}
                selected={item.key === selected}
                accessibilityLabel={
                  count
                    ? gt`${{ title: item.title }} phase, ${select(
                        { tone: item.tone },
                        {
                          working: "working",
                          completed: "completed",
                          failed: "failed",
                          stopped: "stopped",
                          other: "queued",
                        },
                      )}, ${{ count }} completed`
                    : gt`${{ title: item.title }} phase, ${select(
                        { tone: item.tone },
                        {
                          working: "working",
                          completed: "completed",
                          failed: "failed",
                          stopped: "stopped",
                          other: "queued",
                        },
                      )}`
                }
                onPress={() => setSelected(nextWorkflowSelection(rail, selected, item.key))}
              />
            );
          })}
        </ScrollView>
      ) : null}
    </>
  );
}

/** Stands in for the members of an open phase that has none yet. */
export function WorkflowEmptyRow() {
  return (
    <Text
      textRole="footnote"
      className="py-3 pr-4 text-foreground-muted"
      style={{ paddingLeft: TREE_TEXT_INSET }}
    >
      <T>No agents yet</T>
    </Text>
  );
}

export function WorkflowMemberRow(props: {
  readonly environmentId: EnvironmentId;
  /** The workflow's own subagent. Members run on its provider instance. */
  readonly subagent: OrchestrationV2Subagent;
  readonly member: RuntimeSubagent;
  readonly stem: TreeRowProps["stem"];
  readonly onOpen: (threadId: ThreadId) => void;
}) {
  const { member } = props;
  const gt = useGT();
  const m = useMessages();
  const provider = useSubagentProvider(props.environmentId, props.subagent);
  const threadId = member.childThreadId === null ? null : ThreadId.make(member.childThreadId);
  const shell = useThreadShell(
    threadId === null ? null : scopeThreadRef(props.environmentId, threadId),
  );
  const presentation = resolveSubagentRowPresentation(
    {
      title: member.title,
      prompt: "",
      status: member.status,
      result: null,
      childThreadId: threadId,
    },
    false,
    m,
  );
  const { detail, error } = workflowMemberDetail(member);
  const metadata = workflowMemberMetadata(member, provider.provider, m);
  const labels = [metadata.model, metadata.effort].filter((value) => value !== null);
  const providerName = provider.provider
    ? resolveProviderInstanceDisplayName(provider.provider)
    : null;
  const cached = member.cached ? workflowMemberCachedLabel(m) : null;
  return (
    <TreeRow
      level={0}
      stem={props.stem}
      leading={<SubagentStatusDot tone={presentation.tone} placement="sheet" halo />}
      title={presentation.title}
      meta={
        <>
          <Text
            textRole="label"
            className={cn("shrink-0 font-t3-medium", SUBAGENT_TONE_TEXT_CLASS[presentation.tone])}
          >
            {presentation.statusLabel}
          </Text>
          {cached === null ? (
            <WorkflowElapsed environmentId={props.environmentId} timing={member} />
          ) : (
            <>
              <MetaSeparator />
              <Text textRole="label" className="shrink-0 text-foreground-muted">
                {cached}
              </Text>
            </>
          )}
          {providerName !== null || labels.length > 0 ? (
            <>
              <MetaSeparator />
              <SubagentProviderSegment provider={provider} labels={labels} />
            </>
          ) : null}
          {metadata.speed === null ? null : <MetaSeparator />}
          {metadata.fast ? (
            <View className="shrink-0 flex-row items-center gap-0.5">
              <SymbolView
                name={{ ios: "bolt.fill", android: "bolt" }}
                size={11}
                tintColorClassName="accent-adaptive-amber-700-300"
              />
              <Text textRole="label" className="text-adaptive-amber-700-300">
                {metadata.speed}
              </Text>
            </View>
          ) : metadata.speed !== null ? (
            <Text textRole="label" className="shrink-0 text-foreground-muted">
              {metadata.speed}
            </Text>
          ) : null}
        </>
      }
      footer={
        detail || error ? (
          <View className="gap-1">
            {detail ? (
              <Text textRole="label" numberOfLines={1} className="text-foreground-muted">
                {detail}
              </Text>
            ) : null}
            {error ? (
              <Text textRole="label" numberOfLines={1} className={SUBAGENT_TONE_TEXT_CLASS.failed}>
                {error}
              </Text>
            ) : null}
          </View>
        ) : null
      }
      onPress={threadId !== null && shell !== null ? () => props.onOpen(threadId) : undefined}
      accessibilityLabel={[
        presentation.title,
        presentation.statusLabel,
        ...(cached === null ? [] : [cached]),
        ...(providerName === null ? [] : [providerName]),
        ...labels,
        ...(metadata.speed === null ? [] : [metadata.speed]),
        ...(error === null ? [] : [error]),
      ].join(", ")}
      accessibilityHint={
        shell !== null ? gt`Opens this agent's thread` : gt`Its thread is not available yet`
      }
    />
  );
}

export function MetaSeparator() {
  return (
    <Text
      accessibilityElementsHidden
      importantForAccessibility="no"
      textRole="label"
      className="shrink-0 text-foreground-muted"
    >
      ·
    </Text>
  );
}

function WorkflowElapsed(props: {
  readonly environmentId: EnvironmentId;
  readonly timing: ElapsedTiming;
}) {
  const elapsed = useElapsedLabel(props.environmentId, props.timing);
  return elapsed === null ? null : (
    <>
      <MetaSeparator />
      <Text textRole="label" className="shrink-0 tabular-nums text-foreground-muted">
        {elapsed}
      </Text>
    </>
  );
}

type ElapsedTiming = Parameters<typeof deriveSubagentElapsedMs>[0];

function useElapsedLabel(environmentId: EnvironmentId, timing: ElapsedTiming): string | null {
  const running = isActiveSubagentStatus(timing.status);
  const nowMs = useVisibleElapsedClock(
    environmentId,
    running && timing.startedAt ? Date.parse(timing.startedAt) : null,
  );
  const messages = useMessages();
  const locale = useFormattingLocale();
  const elapsedMs = deriveSubagentElapsedMs(timing, nowMs);
  if (elapsedMs === null || (!running && elapsedMs === 0)) return null;
  return running
    ? formatLiveDuration(elapsedMs, messages, locale)
    : formatDuration(elapsedMs, messages);
}
