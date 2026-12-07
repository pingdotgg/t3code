import { useAtomValue } from "@effect/atom-react";
import {
  deriveWorkflowGroups,
  projectedSubagentsToRuntime,
} from "@t3tools/client-runtime/state/subagentRuntime";
import {
  subagentThreadTarget,
  type SubagentThreadTarget,
} from "@t3tools/client-runtime/state/thread-subagents";
import {
  AuthOrchestrationOperateScope,
  isOrchestrationV2WorkActive,
  type EnvironmentId,
  type OrchestrationV2Subagent,
  type ThreadId,
} from "@t3tools/contracts";
import { deriveSubagentElapsedMs } from "@t3tools/shared/orchestrationTiming";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import * as DateTime from "effect/DateTime";
import * as Haptics from "expo-haptics";
import { part, plural, T, useGT, useMessages } from "gt-react-native";
import { useMemo } from "react";
import { Keyboard, Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SheetHeader } from "../../components/ui/SheetHeader";
import type { AppBarAction } from "../../components/ui/AppBar.types";
import { Button } from "../../components/ui/Button";
import { BrowserPreviewButton } from "../browser/browser-preview-button";
import { DevicePreviewButton } from "../devices/device-preview-button";
import { AppText as Text } from "../../components/ui/AppText";
import { environmentThreadDetails } from "../../state/threads";
import { useThreadDevicePreviewCount } from "../../state/device";
import { useChildThreadInputs, useSideChats } from "../../state/entities";
import { useThreadServerBrowserTabCount } from "../../state/preview";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { SubagentRow } from "./SubagentRow";
import { useVisibleSecondClock } from "./use-visible-second-clock";
import { SubagentStopButton } from "./SubagentStopButton";
import { ThreadWorkflowGroup } from "./ThreadWorkflowGroup";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { orderAgentsSheetRows } from "./threadAgentsPresentation";
import { useLinkedThreadReach } from "../../state/linkedThread";

import { useOpenThreadInspector } from "./thread-inspector-navigation";
import { useOpenLinkedThreadRead } from "./useOpenLinkedThread";
import { ThreadGuestShareBar, useThreadGuestShare } from "./ThreadGuestShareBar";
import { ThreadSideChatsSection } from "./ThreadSideChatsRow";

type AgentsTarget = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };

function useThreadActivity(target: AgentsTarget) {
  const { environmentId, threadId } = target;
  const ref = useMemo(() => ({ environmentId, threadId }), [environmentId, threadId]);
  const config = useAtomValue(serverEnvironment.configValueAtom(target.environmentId));
  const deviceCount = useThreadDevicePreviewCount({
    ...target,
    enabled: config?.settings.enableDeviceSupport === true,
  });
  const browserCount = useThreadServerBrowserTabCount({
    ...target,
    enabled: config?.environment.capabilities.serverBrowser === true,
  });
  return {
    turn: useAtomValue(environmentThreadDetails.turnSubagentsAtom(target)),
    sideChats: useSideChats(target),
    childRequests: useChildThreadInputs(target),
    guestShare: useThreadGuestShare(ref),
    deviceCount,
    browserCount,
  };
}

export function useThreadActivityAction(target: AgentsTarget): AppBarAction | null {
  const gt = useGT();
  const navigation = useNavigation();
  const activity = useThreadActivity(target);
  const needsAttention = activity.childRequests.length > 0;
  const subagentCount = activity.turn?.subagents.length ?? 0;
  const liveCount = activity.turn?.liveCount ?? 0;
  const sideChatCount = activity.sideChats.length;
  const previewCount = activity.deviceCount + activity.browserCount;
  if (
    !needsAttention &&
    subagentCount === 0 &&
    sideChatCount === 0 &&
    !activity.guestShare &&
    previewCount === 0
  ) {
    return null;
  }
  const summaryParts: string[] = [];
  if (needsAttention) {
    summaryParts.push(gt`Needs attention`);
  } else if (liveCount > 0) {
    summaryParts.push(gt`${{ count: liveCount }} working`);
  } else if (subagentCount > 0) {
    summaryParts.push(
      gt`${plural(
        { count: subagentCount },
        {
          one: part`${{ count: subagentCount }} subagent`,
          other: part`${{ count: subagentCount }} subagents`,
        },
      )}`,
    );
  }
  if (sideChatCount > 0 && summaryParts.length < 2) {
    summaryParts.push(
      gt`${plural(
        { count: sideChatCount },
        {
          one: part`${{ count: sideChatCount }} side chat`,
          other: part`${{ count: sideChatCount }} side chats`,
        },
      )}`,
    );
  }
  if (previewCount > 0 && summaryParts.length < 2) {
    summaryParts.push(
      gt`${plural(
        { count: previewCount },
        {
          one: part`${{ count: previewCount }} preview`,
          other: part`${{ count: previewCount }} previews`,
        },
      )}`,
    );
  }
  return {
    accessibilityLabel: needsAttention ? gt`Thread activity, needs attention` : gt`Thread activity`,
    icon: needsAttention ? "bell.badge" : "person.2",
    subtitle: summaryParts.length > 0 ? summaryParts.join(" · ") : undefined,
    separateBackground: false,
    onPress: () => {
      Keyboard.dismiss();
      navigation.navigate("ThreadAgents", target);
    },
  };
}

export function ThreadAgentsSheet({ route }: StaticScreenProps<AgentsTarget>) {
  const target = route.params;
  const navigation = useNavigation();
  const openInspector = useOpenThreadInspector();
  const openLinkedRead = useOpenLinkedThreadRead();
  const insets = useSafeAreaInsets();
  const gt = useGT();
  const messages = useMessages();
  const { turn, sideChats, childRequests, guestShare, deviceCount, browserCount } =
    useThreadActivity(target);
  const canOperate = useEnvironmentScope(target.environmentId, AuthOrchestrationOperateScope);
  const subagents = turn?.subagents ?? [];
  const hasLiveAgent = (turn?.liveCount ?? 0) > 0;
  const hasPreviews = deviceCount > 0 || browserCount > 0;
  const unlistedRequests = childRequests.filter(
    (child) =>
      !sideChats.some(
        (chat) => chat.environmentId === child.environmentId && chat.id === child.id,
      ) &&
      !subagents.some(
        (agent) =>
          (target.environmentId === child.environmentId && agent.childThreadId === child.id) ||
          (agent.remoteChild?.environmentId === child.environmentId &&
            agent.remoteChild.threadId === child.id),
      ),
  );
  const workflowGroups = useMemo(
    () =>
      new Map(
        deriveWorkflowGroups(projectedSubagentsToRuntime(subagents), messages).map((group) => [
          group.workflow.id,
          group,
        ]),
      ),
    [messages, subagents],
  );

  const openChildThread = (child: SubagentThreadTarget, title: string | null = null) => {
    void Haptics.selectionAsync();
    if (child.linked !== undefined) {
      openLinkedRead(child, child.linked, title, { source: target, replace: true });
      return;
    }
    if (
      openInspector(target, {
        type: "thread",
        environmentId: child.environmentId,
        threadId: child.threadId,
      })
    )
      return;
    // Replace this leaf sheet so the child enters the workspace stack expected by Home's Back button.
    navigation.dispatch(
      StackActions.replace("Thread", {
        environmentId: child.environmentId,
        threadId: child.threadId,
      }),
    );
  };

  const content = (
    <ScrollView
      nestedScrollEnabled
      className="flex-1"
      // UIKit must inset content beneath the floating translucent iOS header.
      contentInsetAdjustmentBehavior="automatic"
      contentContainerClassName="px-5 pb-6"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 8 }}
    >
      {subagents.length > 0 ? (
        <Text accessibilityRole="header" className="pt-4 text-xs text-foreground-muted">
          {gt`Agents`}
        </Text>
      ) : null}
      {subagents.length === 0 &&
      sideChats.length === 0 &&
      childRequests.length === 0 &&
      !hasPreviews &&
      !guestShare ? (
        <Text className="pt-6 text-center text-sm text-foreground-muted">
          <T>No agents in this turn.</T>
        </Text>
      ) : (
        orderAgentsSheetRows(subagents).map((subagent) => {
          const group = workflowGroups.get(subagent.id);
          return group === undefined ? (
            <View key={subagent.id} className="border-b border-border">
              <AgentRow
                subagent={subagent}
                environmentId={target.environmentId}
                tickSeconds={hasLiveAgent}
                onOpen={openChildThread}
              />
            </View>
          ) : (
            <ThreadWorkflowGroup
              key={subagent.id}
              environmentId={target.environmentId}
              subagent={subagent}
              group={group}
              onOpen={(threadId) =>
                openChildThread({ environmentId: target.environmentId, threadId })
              }
            />
          );
        })
      )}
      {unlistedRequests.map((child) => (
        <Button
          key={`${child.environmentId}:${child.id}`}
          label={
            child.hasPendingApprovals
              ? gt`Open approval from ${{ title: child.title }}`
              : gt`Open question from ${{ title: child.title }}`
          }
          tone="text"
          onPress={() =>
            openChildThread({ environmentId: child.environmentId, threadId: child.id })
          }
        />
      ))}
      <ThreadSideChatsSection
        sideChats={sideChats}
        onOpen={(threadId, title) =>
          openChildThread({ environmentId: target.environmentId, threadId }, title)
        }
      />
      {hasPreviews ? (
        <View className="items-start pt-4">
          <Text accessibilityRole="header" className="text-xs text-foreground-muted">
            {gt`Previews`}
          </Text>
          {browserCount > 0 ? (
            <BrowserPreviewButton
              count={browserCount}
              compact={false}
              onPress={() => navigation.navigate("ThreadBrowserPreview", target)}
            />
          ) : null}
          {deviceCount > 0 ? (
            <DevicePreviewButton
              count={deviceCount}
              compact={false}
              onPress={() => {
                if (!openInspector(target, { ...target, type: "device" })) {
                  navigation.navigate("ThreadDevicePreview", target);
                }
              }}
            />
          ) : null}
        </View>
      ) : null}
      <ThreadGuestShareBar threadRef={target} canOperateThread={canOperate} />
    </ScrollView>
  );

  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <SheetHeader title={gt`Thread activity`} onClose={() => navigation.goBack()} />
      <ScreenContent>{content}</ScreenContent>
    </View>
  );
}

function AgentRow(props: {
  readonly environmentId: EnvironmentId;
  readonly subagent: OrchestrationV2Subagent;
  readonly tickSeconds: boolean;
  readonly onOpen: (child: SubagentThreadTarget, title: string | null) => void;
}) {
  const { subagent } = props;
  const gt = useGT();
  const reach = useLinkedThreadReach(props.environmentId, [subagent]);
  const target = subagentThreadTarget(
    subagent,
    props.environmentId,
    reach.ownConnection,
    reach.isLinked,
  );

  const row = (
    <View className="py-3.5">
      <SubagentRow
        environmentId={props.environmentId}
        subagent={subagent}
        canOpenRemote={target !== null}
        elapsed={<AgentElapsed subagent={subagent} tickSeconds={props.tickSeconds} />}
      />
    </View>
  );

  const content =
    target === null ? (
      <View
        accessible
        className="min-w-0 flex-1"
        accessibilityHint={gt`Provider-managed agent. Its work appears in the transcript.`}
      >
        {row}
      </View>
    ) : (
      <Pressable
        accessibilityRole="link"
        accessibilityHint={
          target.linked === undefined
            ? gt`Opens this agent's thread`
            : gt`Opens a read-only view of this agent's thread on ${{ label: target.linked.label }}`
        }
        onPress={() => props.onOpen(target, subagent.title)}
        className="min-w-0 flex-1 active:opacity-70"
      >
        {row}
      </Pressable>
    );

  return (
    <View className="flex-row items-center">
      {content}
      <SubagentStopButton environmentId={props.environmentId} subagent={subagent} />
    </View>
  );
}

function AgentElapsed(props: {
  readonly subagent: OrchestrationV2Subagent;
  readonly tickSeconds: boolean;
}) {
  const elapsed = useSubagentElapsed(props.subagent, props.tickSeconds);
  return elapsed === null ? null : (
    <Text className="shrink-0 text-xs tabular-nums text-foreground-muted">{elapsed}</Text>
  );
}

function useSubagentElapsed(
  subagent: Pick<OrchestrationV2Subagent, "status" | "startedAt" | "completedAt">,
  tickSeconds: boolean,
): string | null {
  const running = isOrchestrationV2WorkActive(subagent.status);
  const nowMs = useVisibleSecondClock(tickSeconds && running);
  const messages = useMessages();
  const elapsedMs = deriveSubagentElapsedMs(
    {
      status: subagent.status,
      startedAt: subagent.startedAt === null ? null : DateTime.formatIso(subagent.startedAt),
      completedAt: subagent.completedAt === null ? null : DateTime.formatIso(subagent.completedAt),
    },
    nowMs,
  );
  return elapsedMs === null || elapsedMs === 0 ? null : formatDuration(elapsedMs, messages);
}
