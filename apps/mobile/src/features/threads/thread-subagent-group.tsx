import { useAtomValue } from "@effect/atom-react";
import { useGT, useMessages } from "gt-react-native";
import { StackActions, useNavigation } from "@react-navigation/native";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { isActiveSubagentStatus } from "@t3tools/client-runtime/state/subagentRuntime";
import { subagentThreadTarget } from "@t3tools/client-runtime/state/thread-subagents";
import type { ThreadFeedActivity } from "@t3tools/client-runtime/work-log/thread-feed";
import type { EnvironmentId, OrchestrationV2Subagent } from "@t3tools/contracts";
import type { ColorValue } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { useLinkedThreadReach } from "../../state/linkedThread";
import { environmentThreadDetails } from "../../state/threads";
import { subagentCardElapsed } from "./subagent-card-presentation";
import { SubagentTimelineRow } from "./SubagentRow";
import { useOpenThreadInspector } from "./thread-inspector-navigation";
import { useVisibleSecondClock } from "./use-visible-second-clock";
import { useOpenLinkedThreadRead } from "./useOpenLinkedThread";
import { WorkLogBlock, WorkLogPressable, WorkLogRows } from "./work-log-layout";

type AgentTiming = Pick<OrchestrationV2Subagent, "status" | "startedAt" | "completedAt">;

function SubagentElapsed({ agents }: { readonly agents: ReadonlyArray<AgentTiming> }) {
  const live = agents.some((agent) => isActiveSubagentStatus(agent.status));
  const nowMs = useVisibleSecondClock(live);
  const messages = useMessages();
  const elapsed = subagentCardElapsed(agents, nowMs, messages);
  return elapsed ? (
    <Text className="shrink-0 text-xs tabular-nums text-foreground-muted">{elapsed}</Text>
  ) : null;
}

export function ThreadSubagentGroup(props: {
  readonly activities: ReadonlyArray<ThreadFeedActivity>;
  readonly environmentId: EnvironmentId;
  readonly anchorKey: string;
  readonly expandedRows: Readonly<Record<string, boolean>>;
  readonly iconSubtleColor: ColorValue;
  readonly onToggleRow: (rowId: string, anchorKey: string) => void;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const openInspector = useOpenThreadInspector();
  const openLinkedRead = useOpenLinkedThreadRead();
  const members = props.activities.flatMap(({ projectedItem }) =>
    projectedItem.item.type === "subagent" ? [projectedItem.item] : [],
  );
  const liveAgents = useAtomValue(
    environmentThreadDetails.threadAtom(scopeThreadRef(props.environmentId, members[0]!.threadId)),
    (thread) => thread?.projection.subagents,
  );
  const agents = members.map((item) => {
    const live = liveAgents?.find((agent) => agent.id === item.subagentId);
    return {
      ...item,
      item,
      status: live?.status ?? item.status,
      startedAt: live?.startedAt ?? item.startedAt,
      completedAt: live?.completedAt ?? item.completedAt,
      result: live?.result ?? item.result,
      progress: live?.progress ?? item.progress,
      model: live?.model ?? null,
      modelSelection: live?.modelSelection,
    };
  });
  const reach = useLinkedThreadReach(props.environmentId, agents);
  return (
    <WorkLogBlock>
      <WorkLogRows>
        {agents.map((agent) => {
          // A task in a linked environment opens there, if this app is connected to it.
          const target = subagentThreadTarget(
            agent,
            props.environmentId,
            reach.ownConnection,
            reach.isLinked,
          );
          return (
            <WorkLogPressable
              key={agent.item.id}
              accessible
              accessibilityRole={target === null ? undefined : "link"}
              accessibilityHint={
                target === null
                  ? gt`Provider-managed agent`
                  : target.linked === undefined
                    ? gt`Opens this agent's thread`
                    : gt`Opens a read-only view of this agent's thread on ${{ label: target.linked.label }}`
              }
              disabled={target === null}
              onPress={() => {
                if (target === null) return;
                if (target.linked !== undefined) {
                  openLinkedRead(target, target.linked, agent.title, {
                    source: {
                      environmentId: props.environmentId,
                      threadId: members[0]!.threadId,
                    },
                  });
                  return;
                }
                if (
                  openInspector(
                    { environmentId: props.environmentId, threadId: members[0]!.threadId },
                    {
                      type: "thread",
                      environmentId: target.environmentId,
                      threadId: target.threadId,
                    },
                  )
                )
                  return;
                navigation.dispatch(
                  StackActions.push("Thread", {
                    environmentId: String(target.environmentId),
                    threadId: String(target.threadId),
                  }),
                );
              }}
            >
              <SubagentTimelineRow
                environmentId={props.environmentId}
                subagent={agent}
                canOpenRemote={target !== null}
                elapsed={<SubagentElapsed agents={[agent]} />}
              />
            </WorkLogPressable>
          );
        })}
      </WorkLogRows>
    </WorkLogBlock>
  );
}
