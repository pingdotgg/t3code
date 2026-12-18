import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import {
  isActiveSubagentStatus,
  workflowMemberCachedLabel,
  type RuntimeSubagent,
  type SubagentWorkflowGroup,
} from "@t3tools/client-runtime/state/subagentRuntime";
import type { ThreadSubagentOverviewRow } from "@t3tools/client-runtime/state/thread-subagents";
import { ThreadId, type EnvironmentId, type OrchestrationV2Subagent } from "@t3tools/contracts";
import { deriveSubagentElapsedMs } from "@t3tools/shared/orchestrationTiming";
import { formatDuration, formatLiveDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { T, useGT, useMessages, select } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { ScrollView, StyleSheet, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { Chip } from "../../components/ui/Chip";
import { ListSection } from "../../components/ui/ListSection";
import { TREE_TEXT_INSET, TreeRow } from "../../components/ui/TreeRow";
import type { TreeRowProps } from "../../components/ui/TreeRow.types";
import { cn } from "../../lib/cn";
import { useQuietThreadShell } from "../../state/entities";
import {
  resolveSubagentProviderFromLookup,
  SubagentProviderSegment,
  useSubagentProvider,
  type SubagentProvider,
  type SubagentProviderLookup,
} from "./SubagentRow";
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

interface ThreadWorkflowGroupProps {
  readonly environmentId: EnvironmentId;
  readonly subagent: OrchestrationV2Subagent;
  readonly group: SubagentWorkflowGroup;
  readonly providerLookup?: SubagentProviderLookup;
  readonly selectedPhase?: string | null;
  readonly onSelectPhase?: (phase: string | null) => void;
  readonly onOpen: (threadId: ThreadId) => void;
  readonly memberDescendants?: ReadonlyMap<ThreadId, ReadonlyArray<ThreadSubagentOverviewRow>>;
  /** Renders a member's descendants, flattened parent-first, under the member's row. */
  readonly renderDescendants?: (rows: ReadonlyArray<ThreadSubagentOverviewRow>) => ReactNode;
}

export function ThreadWorkflowGroup(props: ThreadWorkflowGroupProps) {
  if (props.providerLookup !== undefined && props.subagent.remoteChild === undefined) {
    return (
      <ThreadWorkflowGroupContent
        {...props}
        provider={resolveSubagentProviderFromLookup(props.providerLookup, props.subagent)}
      />
    );
  }
  return <SubscribedThreadWorkflowGroup {...props} />;
}

function SubscribedThreadWorkflowGroup(props: ThreadWorkflowGroupProps) {
  // Members run on the workflow's provider instance.
  const provider = useSubagentProvider(props.environmentId, props.subagent);
  return <ThreadWorkflowGroupContent {...props} provider={provider} />;
}

function ThreadWorkflowGroupContent(
  props: ThreadWorkflowGroupProps & { readonly provider: SubagentProvider },
) {
  const { group, provider } = props;
  const gt = useGT();
  const m = useMessages();
  const [localSelected, setLocalSelected] = useState<string | null>(null);
  const isControlled = props.selectedPhase !== undefined;
  const selected = isControlled ? props.selectedPhase : localSelected;
  const setSelected = (next: string | null) => {
    props.onSelectPhase?.(next);
    if (!isControlled) setLocalSelected(next);
  };
  const rail = workflowRail(group, m);
  const open = rail.find((item) => item.key === selected);
  const label = group.workflow.workflowName ?? group.workflow.title;
  const { statusLabel, tone } = resolveSubagentRowPresentation(props.subagent, false, m);
  const stop = useSubagentStop({ environmentId: props.environmentId, subagent: props.subagent });

  return (
    <ListSection>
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
            <WorkflowElapsed timing={group.workflow} />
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
      {open === undefined ? null : open.members.length === 0 ? (
        <Text
          textRole="footnote"
          className="border-border py-3 pr-4 text-foreground-muted"
          style={{ borderTopWidth: StyleSheet.hairlineWidth, paddingLeft: TREE_TEXT_INSET }}
        >
          <T>No agents yet</T>
        </Text>
      ) : (
        open.members.map((member) => {
          const memberThreadId =
            member.childThreadId === null ? null : ThreadId.make(member.childThreadId);
          const descendants =
            memberThreadId === null ? undefined : props.memberDescendants?.get(memberThreadId);
          const hasDescendants = descendants !== undefined && descendants.length > 0;
          return (
            <View
              key={member.id}
              className="border-border"
              style={{ borderTopWidth: StyleSheet.hairlineWidth }}
            >
              <WorkflowMemberRow
                environmentId={props.environmentId}
                member={member}
                provider={provider}
                stem={
                  hasDescendants
                    ? { active: descendants.some((descendant) => descendant.subtreeActive) }
                    : null
                }
                onOpen={props.onOpen}
              />
              {hasDescendants ? props.renderDescendants?.(descendants) : null}
            </View>
          );
        })
      )}
    </ListSection>
  );
}

function WorkflowMemberRow(props: {
  readonly environmentId: EnvironmentId;
  readonly member: RuntimeSubagent;
  readonly provider: SubagentProvider;
  readonly stem: TreeRowProps["stem"];
  readonly onOpen: (threadId: ThreadId) => void;
}) {
  const { member } = props;
  const gt = useGT();
  const m = useMessages();
  const threadId = member.childThreadId === null ? null : ThreadId.make(member.childThreadId);
  const shell = useQuietThreadShell(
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
  const metadata = workflowMemberMetadata(member, props.provider.provider, m);
  const labels = [metadata.model, metadata.effort].filter((value) => value !== null);
  const providerName = props.provider.provider
    ? resolveProviderInstanceDisplayName(props.provider.provider)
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
            <WorkflowElapsed timing={member} />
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
              <SubagentProviderSegment provider={props.provider} labels={labels} />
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

function WorkflowElapsed(props: { readonly timing: ElapsedTiming }) {
  const elapsed = useElapsedLabel(props.timing);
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

function useElapsedLabel(timing: ElapsedTiming): string | null {
  const running = isActiveSubagentStatus(timing.status);
  const nowMs = useVisibleElapsedClock(
    running && timing.startedAt ? Date.parse(timing.startedAt) : null,
  );
  const messages = useMessages();
  const elapsedMs = deriveSubagentElapsedMs(timing, nowMs);
  if (elapsedMs === null || (!running && elapsedMs === 0)) return null;
  return running ? formatLiveDuration(elapsedMs, messages) : formatDuration(elapsedMs, messages);
}
