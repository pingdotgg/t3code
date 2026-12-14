import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isActiveSubagentStatus,
  type RuntimeSubagent,
  type SubagentWorkflowGroup,
} from "@t3tools/client-runtime/state/subagentRuntime";
import type { ThreadSubagentOverviewRow } from "@t3tools/client-runtime/state/thread-subagents";
import {
  ThreadId,
  type EnvironmentId,
  type OrchestrationV2Subagent,
  type ServerProvider,
} from "@t3tools/contracts";
import { deriveSubagentElapsedMs } from "@t3tools/shared/orchestrationTiming";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { msg } from "gt-i18n";
import { Fragment, useState, type ReactNode } from "react";
import { ScrollView, ScrollViewContent, Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useSecondClock } from "../../lib/useSecondClock.ts";
import { serverEnvironment } from "../../state/server.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { type Theme, useTheme } from "../../ui/theme.ts";
import {
  nextWorkflowSelection,
  resolveSubagentRowPresentation,
  workflowMemberDetail,
  workflowMemberMetadata,
  workflowRail,
  type SubagentRowTone,
  type WorkflowRailTone,
} from "./threadAgentsPresentation.ts";

const RAIL_ICON: Record<WorkflowRailTone, string> = {
  working: "circle.inset.filled",
  completed: "checkmark.circle.fill",
  failed: "xmark.circle.fill",
  stopped: "circle",
  queued: "circle.dashed",
};

function toneColor(theme: Theme, tone: SubagentRowTone): string {
  switch (tone) {
    case "working":
      return theme.working;
    case "completed":
      return theme.done;
    case "failed":
      return theme.danger;
    case "stopped":
      return theme.muted;
  }
}

type ElapsedTiming = Parameters<typeof deriveSubagentElapsedMs>[0];

function useElapsedLabel(timing: ElapsedTiming): string | null {
  const nowMs = useSecondClock(isActiveSubagentStatus(timing.status));
  const m = useMessages();
  const elapsedMs = deriveSubagentElapsedMs(timing, nowMs);
  return elapsedMs === null || elapsedMs === 0 ? null : formatDuration(elapsedMs, m);
}

/** apps/mobile's ThreadWorkflowGroup: collapsible workflow card with horizontal phase rail and member rows. */
export function ThreadWorkflowGroup(props: {
  readonly environmentId: EnvironmentId;
  readonly subagent: OrchestrationV2Subagent;
  readonly group: SubagentWorkflowGroup;
  readonly onOpen: (threadId: ThreadId, title: string) => void;
  readonly stopButton?: ReactNode;
  readonly memberDescendants?: ReadonlyMap<ThreadId, ReadonlyArray<ThreadSubagentOverviewRow>>;
  readonly renderDescendant?: (row: ThreadSubagentOverviewRow) => ReactNode;
}) {
  const { group } = props;
  const theme = useTheme();
  const m = useMessages();
  const config = useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
  const provider = config?.providers.find(
    (candidate) => candidate.instanceId === props.subagent.providerInstanceId,
  );
  const [selected, setSelected] = useState<string | null>(null);
  const rail = workflowRail(group, m);
  const open = rail.find((item) => item.key === selected);
  const label = group.workflow.workflowName ?? group.workflow.title;
  const presentation = resolveSubagentRowPresentation(props.subagent, false, m);
  const elapsed = useElapsedLabel(group.workflow);

  return (
    <View
      layout={{ marginTop: 6, marginBottom: 6, borderWidth: 1, overflow: "hidden" }}
      style={{ background: theme.groupedCardGradient, borderColor: theme.border, cornerRadius: 10 }}
    >
      <View layout={{ flexDirection: "row", alignItems: "center" }}>
        <Pressable
          onPress={() => {
            if (rail.length > 0) setSelected(nextWorkflowSelection(rail, selected));
          }}
          layout={{
            flex: 1,
            flexDirection: "row",
            alignItems: "center",
            gap: 10,
            paddingLeft: 14,
            paddingRight: 14,
            paddingTop: 12,
            paddingBottom: 12,
          }}
        >
          <Icon name="point.3.connected.trianglepath.dotted" size={16} color={theme.iconMuted} />
          <View layout={{ flex: 1, gap: 2 }}>
            <Text
              fontSize={14}
              fontWeight="medium"
              color={theme.foreground}
              numberOfLines={1}
              iosRenderer="label"
            >
              {label}
            </Text>
            <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <Text fontSize={12} fontWeight="medium" color={toneColor(theme, presentation.tone)}>
                {presentation.statusLabel}
              </Text>
              {elapsed === null ? null : (
                <Text fontSize={12} color={theme.muted}>
                  {`· ${elapsed}`}
                </Text>
              )}
            </View>
          </View>
          {rail.length > 0 ? (
            <Icon name={open ? "chevron.up" : "chevron.down"} size={12} color={theme.iconSubtle} />
          ) : null}
        </Pressable>
        {props.stopButton ?? null}
      </View>

      {rail.length > 0 ? (
        <ScrollView layout={{ flex: undefined, flexDirection: "row", height: 42 }}>
          <ScrollViewContent
            layout={{
              flexDirection: "row",
              gap: 8,
              paddingLeft: 14,
              paddingRight: 14,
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
                    borderColor: isSelected ? theme.primary : theme.border,
                    cornerRadius: 10,
                  }}
                >
                  <Icon
                    name={RAIL_ICON[item.tone]}
                    size={12}
                    color={
                      isSelected
                        ? theme.primaryForeground
                        : item.tone === "queued"
                          ? theme.muted
                          : toneColor(theme, item.tone)
                    }
                  />
                  <Text
                    fontSize={12}
                    fontWeight="medium"
                    color={isSelected ? theme.primaryForeground : theme.foreground}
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
          <View layout={{ height: 1 }} style={{ background: theme.borderSubtle }} />
          <Text
            fontSize={12}
            color={theme.muted}
            layout={{ paddingLeft: 14, paddingRight: 14, paddingTop: 10, paddingBottom: 10 }}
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
          return (
            <Fragment key={member.id}>
              <WorkflowMemberRow
                environmentId={props.environmentId}
                member={member}
                provider={provider}
                onOpen={props.onOpen}
              />
              {descendants && props.renderDescendant
                ? descendants.map((descendant) => props.renderDescendant!(descendant))
                : null}
            </Fragment>
          );
        })
      )}
    </View>
  );
}

function WorkflowMemberRow(props: {
  readonly environmentId: EnvironmentId;
  readonly member: RuntimeSubagent;
  readonly provider: ServerProvider | undefined;
  readonly onOpen: (threadId: ThreadId, title: string) => void;
}) {
  const { member } = props;
  const theme = useTheme();
  const m = useMessages();
  const threadId = member.childThreadId === null ? null : ThreadId.make(member.childThreadId);
  const shell = useAtomValue(
    environmentThreadShells.threadShellAtom(
      threadId === null
        ? scopeThreadRef(props.environmentId, ThreadId.make(""))
        : scopeThreadRef(props.environmentId, threadId),
    ),
  );
  const canOpen = threadId !== null && shell !== null;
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
  const metadata = workflowMemberMetadata(member, props.provider, m);
  const labels = [metadata.model, metadata.effort].filter(
    (value): value is string => value !== null,
  );
  const elapsed = useElapsedLabel(member);

  const row = (
    <View
      layout={{
        flexDirection: "row",
        gap: 10,
        paddingLeft: 14,
        paddingRight: 14,
        paddingTop: 10,
        paddingBottom: 10,
      }}
    >
      <View
        layout={{ width: 8, height: 8, marginTop: 5 }}
        style={{ background: toneColor(theme, presentation.tone), cornerRadius: 4 }}
      />
      <View layout={{ flex: 1, gap: 3 }}>
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Text
            fontSize={13}
            fontWeight="medium"
            color={theme.foreground}
            numberOfLines={1}
            iosRenderer="label"
            layout={{ flexShrink: 1 }}
          >
            {presentation.title}
          </Text>
          <Text fontSize={12} color={theme.muted}>
            ·
          </Text>
          <Text fontSize={12} fontWeight="medium" color={toneColor(theme, presentation.tone)}>
            {presentation.statusLabel}
          </Text>
          <View layout={{ flex: 1 }} />
          {elapsed === null ? null : (
            <Text fontSize={12} color={theme.muted}>
              {elapsed}
            </Text>
          )}
          {canOpen ? <Icon name="chevron.right" size={11} color={theme.iconSubtle} /> : null}
        </View>
        {labels.length > 0 || metadata.speed !== null ? (
          <View layout={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
            <Text
              fontSize={11}
              color={theme.muted}
              numberOfLines={1}
              iosRenderer="label"
              layout={{ flexShrink: 1 }}
            >
              {[...labels, ...(metadata.speed !== null ? [metadata.speed] : [])].join(" · ")}
            </Text>
          </View>
        ) : null}
        {detail ? (
          <Text fontSize={11} color={theme.muted} numberOfLines={1} iosRenderer="label">
            {detail}
          </Text>
        ) : null}
        {error ? (
          <Text fontSize={11} color={theme.danger} numberOfLines={1} iosRenderer="label">
            {error}
          </Text>
        ) : null}
      </View>
    </View>
  );

  return (
    <View>
      <View layout={{ height: 1 }} style={{ background: theme.borderSubtle }} />
      {canOpen && threadId !== null ? (
        <Pressable onPress={() => props.onOpen(threadId, presentation.title)}>{row}</Pressable>
      ) : (
        row
      )}
    </View>
  );
}
