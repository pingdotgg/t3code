import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  workflowMemberCachedLabel,
  type RuntimeSubagent,
  type SubagentWorkflowGroup,
} from "@t3tools/client-runtime/state/subagentRuntime";
import type { ThreadSubagentOverviewRow } from "@t3tools/client-runtime/state/thread-subagents";
import { ThreadId, type EnvironmentId, type OrchestrationV2Subagent } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useState, type ReactNode } from "react";
import { ScrollView, ScrollViewContent, Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { TREE_TEXT_INSET, TreeCard, TreeRow, type TreeRowProps } from "../../ui/TreeRow.tsx";
import {
  MetaElapsed,
  MetaSeparator,
  MetaText,
  resolveSubagentProviderFromLookup,
  SubagentProviderSegment,
  SubagentStatusDot,
  toneColor,
  useSubagentProvider,
  type SubagentProvider,
  type SubagentProviderLookup,
} from "./SubagentMeta.tsx";
import {
  nextWorkflowSelection,
  resolveSubagentRowPresentation,
  workflowMemberDetail,
  workflowMemberMetadata,
  workflowRail,
  type WorkflowRailTone,
} from "./threadAgentsPresentation.ts";
import { useSubagentStop } from "./useSubagentStop.ts";

const NO_THREAD_SHELL_ATOM = Atom.make<EnvironmentThreadShell | null>(null);

const RAIL_ICON: Record<WorkflowRailTone, string> = {
  working: "circle.inset.filled",
  completed: "checkmark.circle.fill",
  failed: "xmark.circle.fill",
  stopped: "circle",
  queued: "circle.dashed",
};

export interface ThreadWorkflowGroupProps {
  readonly environmentId: EnvironmentId;
  readonly subagent: OrchestrationV2Subagent;
  readonly group: SubagentWorkflowGroup;
  readonly onOpen: (threadId: ThreadId, title: string) => void;
  readonly providerLookup?: SubagentProviderLookup;
  readonly selectedPhase?: string | null;
  readonly onSelectPhase?: (phase: string | null) => void;
  readonly memberDescendants?: ReadonlyMap<ThreadId, ReadonlyArray<ThreadSubagentOverviewRow>>;
  /** Renders a member's descendants, flattened parent-first, under the member's row. */
  readonly renderDescendants?: (rows: ReadonlyArray<ThreadSubagentOverviewRow>) => ReactNode;
}

/** apps/mobile's ThreadWorkflowGroup: collapsible workflow card with horizontal phase rail and member rows. */
export function ThreadWorkflowGroup(props: ThreadWorkflowGroupProps) {
  if (props.providerLookup !== undefined && props.subagent.remoteChild === undefined) {
    return (
      <ThreadWorkflowGroupBody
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
  return <ThreadWorkflowGroupBody {...props} provider={provider} />;
}

function ThreadWorkflowGroupBody(
  props: ThreadWorkflowGroupProps & { readonly provider: SubagentProvider },
) {
  const { group, provider } = props;
  const theme = useTheme();
  const m = useMessages();
  const [localSelected, setLocalSelected] = useState<string | null>(null);
  const controlled = props.onSelectPhase !== undefined;
  const selected = controlled ? (props.selectedPhase ?? null) : localSelected;
  const setSelected = controlled ? props.onSelectPhase! : setLocalSelected;
  const rail = workflowRail(group, m);
  const open = rail.find((item) => item.key === selected);
  const label = group.workflow.workflowName ?? group.workflow.title;
  const { statusLabel, tone } = resolveSubagentRowPresentation(props.subagent, false, m);
  const stop = useSubagentStop({ environmentId: props.environmentId, subagent: props.subagent });

  return (
    <TreeCard>
      <TreeRow
        level={0}
        leading={<Icon name="point.3.connected.trianglepath.dotted" size={16} color={theme.icon} />}
        title={label}
        meta={
          <>
            <MetaText medium color={toneColor(theme, tone)}>
              {statusLabel}
            </MetaText>
            <MetaElapsed timing={group.workflow} />
          </>
        }
        onPress={
          rail.length === 0 ? undefined : () => setSelected(nextWorkflowSelection(rail, selected))
        }
        disclosure={open ? "chevron.up" : "chevron.down"}
        stop={stop}
      />

      {rail.length > 0 ? (
        <ScrollView layout={{ flex: undefined, flexDirection: "row", height: 42 }}>
          <ScrollViewContent
            layout={{
              flexDirection: "row",
              gap: 8,
              paddingLeft: TREE_TEXT_INSET,
              paddingRight: 16,
              paddingBottom: 12,
            }}
          >
            {rail.map((item) => {
              const count =
                item.tone === "working" || item.tone === "failed"
                  ? `${item.completedCount}/${item.members.length}`
                  : null;
              const isSelected = item.key === selected;
              return (
                <Pressable
                  key={item.key}
                  onPress={() => setSelected(nextWorkflowSelection(rail, selected, item.key))}
                  layout={{
                    height: 30,
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 5,
                    paddingLeft: 10,
                    paddingRight: 10,
                    borderWidth: 1,
                  }}
                  style={{
                    background: isSelected ? theme.primary : theme.subtle,
                    borderColor: isSelected ? theme.primary : theme.subtle,
                    cornerRadius: 15,
                  }}
                >
                  <Icon
                    name={RAIL_ICON[item.tone]}
                    size={12}
                    color={isSelected ? theme.primaryForeground : theme.iconMuted}
                  />
                  <Text
                    fontSize={12}
                    fontWeight="medium"
                    color={isSelected ? theme.primaryForeground : theme.muted}
                    numberOfLines={1}
                    iosRenderer="label"
                  >
                    {count ? `${count} ${item.title}` : item.title}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollViewContent>
        </ScrollView>
      ) : null}

      {open === undefined ? null : open.members.length === 0 ? (
        <View>
          <View layout={{ height: 1 }} style={{ background: theme.separator }} />
          <Text
            fontSize={14}
            color={theme.muted}
            layout={{
              paddingLeft: TREE_TEXT_INSET,
              paddingRight: 16,
              paddingTop: 12,
              paddingBottom: 12,
            }}
          >
            {m(msg("No agents yet"))}
          </Text>
        </View>
      ) : (
        open.members.map((member) => {
          const memberThreadId =
            member.childThreadId === null ? null : ThreadId.make(member.childThreadId);
          const descendants =
            memberThreadId === null ? undefined : props.memberDescendants?.get(memberThreadId);
          const hasDescendants = descendants !== undefined && descendants.length > 0;
          return (
            <View key={member.id}>
              <View layout={{ height: 1 }} style={{ background: theme.separator }} />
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
    </TreeCard>
  );
}

function WorkflowMemberRow(props: {
  readonly environmentId: EnvironmentId;
  readonly member: RuntimeSubagent;
  readonly provider: SubagentProvider;
  readonly stem: TreeRowProps["stem"];
  readonly onOpen: (threadId: ThreadId, title: string) => void;
}) {
  const { member } = props;
  const theme = useTheme();
  const m = useMessages();
  const threadId = member.childThreadId === null ? null : ThreadId.make(member.childThreadId);
  const shell = useAtomValue(
    threadId === null
      ? NO_THREAD_SHELL_ATOM
      : environmentThreadShells.quietThreadShellAtom(scopeThreadRef(props.environmentId, threadId)),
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
  return (
    <TreeRow
      level={0}
      stem={props.stem}
      leading={<SubagentStatusDot tone={presentation.tone} />}
      title={presentation.title}
      meta={
        <>
          <MetaText medium color={toneColor(theme, presentation.tone)}>
            {presentation.statusLabel}
          </MetaText>
          {member.cached ? (
            <>
              <MetaSeparator />
              <MetaText>{workflowMemberCachedLabel(m)}</MetaText>
            </>
          ) : (
            <MetaElapsed timing={member} />
          )}
          {providerName !== null || labels.length > 0 ? (
            <>
              <MetaSeparator />
              <SubagentProviderSegment provider={props.provider} labels={labels} />
            </>
          ) : null}
          {metadata.speed === null ? null : (
            <>
              <MetaSeparator />
              <MetaText color={metadata.fast ? theme.warning : theme.muted}>
                {metadata.speed}
              </MetaText>
            </>
          )}
        </>
      }
      footer={
        detail || error ? (
          <View layout={{ gap: 4 }}>
            {detail ? (
              <Text fontSize={13} color={theme.muted} numberOfLines={1} iosRenderer="label">
                {detail}
              </Text>
            ) : null}
            {error ? (
              <Text fontSize={13} color={theme.closed} numberOfLines={1} iosRenderer="label">
                {error}
              </Text>
            ) : null}
          </View>
        ) : null
      }
      onPress={
        threadId !== null && shell !== null
          ? () => props.onOpen(threadId, presentation.title)
          : undefined
      }
    />
  );
}
