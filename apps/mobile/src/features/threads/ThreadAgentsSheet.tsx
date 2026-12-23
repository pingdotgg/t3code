import { useAtomMount, useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  deriveThreadSubagentsOverview,
  hasAnyThreadSubagents,
  subagentThreadTarget,
  type SubagentThreadTarget,
  type ThreadSubagentOverviewRow,
} from "@t3tools/client-runtime/state/thread-subagents";
import type { SubagentWorkflowGroup } from "@t3tools/client-runtime/state/subagentRuntime";
import {
  AuthOrchestrationOperateScope,
  isOrchestrationV2WorkActive,
  type EnvironmentId,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type ThreadId,
} from "@t3tools/contracts";
import { deriveSubagentElapsedMs } from "@t3tools/shared/orchestrationTiming";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import * as DateTime from "effect/DateTime";
import { Atom } from "effect/reactivity";
import * as Haptics from "expo-haptics";
import { part, plural, T, useGT, useMessages, Var } from "gt-react-native";
import { use, useMemo } from "react";
import { Keyboard, ScrollView, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppBar } from "../../components/ui/AppBar";
import { ListSection } from "../../components/ui/ListSection";
import { SheetHeader } from "../../components/ui/SheetHeader";
import type { AppBarAction } from "../../components/ui/AppBar.types";
import { Button } from "../../components/ui/Button";
import { SheetPane } from "../../components/ui/SheetPane";
import { BrowserPreviewButton } from "../browser/browser-preview-button";
import { DevicePreviewButton } from "../devices/device-preview-button";
import { AppText as Text } from "../../components/ui/AppText";
import { TreeBranch, TreeRow } from "../../components/ui/TreeRow";
import type { TreeRowProps } from "../../components/ui/TreeRow.types";
import { cn } from "../../lib/cn";
import {
  environmentThreadDetails,
  environmentThreadShells,
  threadFamilies,
} from "../../state/threads";
import { useThreadDevicePreviewCount } from "../../state/device";
import { useChildThreadInputs, useSideChats } from "../../state/entities";
import { useThreadServerBrowserTabCount } from "../../state/preview";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { InspectorSheetContext } from "../layout/workspace-inspector-sheet";
import { SubagentMetadataSegments } from "./SubagentRow";
import { SUBAGENT_TONE_TEXT_CLASS, SubagentStatusDot } from "./SubagentStatusDot";
import { resolveSubagentRowPresentation } from "./threadAgentsPresentation";
import { useVisibleSecondClock } from "./use-visible-second-clock";
import { useSubagentStop } from "./useSubagentStop";
import { MetaSeparator, ThreadWorkflowGroup } from "./ThreadWorkflowGroup";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { useLinkedThreadReach } from "../../state/linkedThread";

import { useOpenThreadInspector } from "./thread-inspector-navigation";
import { useOpenLinkedThreadRead } from "./useOpenLinkedThread";
import { ThreadGuestShareBar, useThreadGuestShare } from "./ThreadGuestShareBar";
import { ThreadSideChatsSection } from "./ThreadSideChatsRow";

type AgentNode = {
  readonly row: ThreadSubagentOverviewRow;
  readonly children: AgentNode[];
};

type AgentSection =
  | {
      readonly kind: "workflow";
      readonly node: AgentNode;
      readonly group: SubagentWorkflowGroup;
      readonly subagent: OrchestrationV2Subagent;
    }
  | { readonly kind: "agents"; readonly nodes: AgentNode[] };

/** Rebuilds the tree from rows flattened parent-first with their depth. */
function nestAgentRows(rows: ReadonlyArray<ThreadSubagentOverviewRow>): AgentNode[] {
  const roots: AgentNode[] = [];
  const path: AgentNode[] = [];
  for (const row of rows) {
    const node: AgentNode = { row, children: [] };
    while (path.length > 0 && path.at(-1)!.row.depth >= row.depth) path.pop();
    (path.at(-1)?.children ?? roots).push(node);
    path.push(node);
  }
  return roots;
}

type AgentsTarget = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };

type ThreadAgentsSheetProps = StaticScreenProps<AgentsTarget> & {
  readonly presentation?: "sheet" | "inspector";
};

const EMPTY_SUBAGENTS_SOURCE_ATOM = Atom.make<Pick<
  OrchestrationV2ThreadProjection,
  "runs" | "subagents"
> | null>(null).pipe(Atom.withLabel("mobile-thread-subagents-source:empty"));
const EMPTY_DESCENDANT_SUBAGENTS_ATOM = Atom.make<ReadonlyArray<OrchestrationV2ThreadShell>>(
  [],
).pipe(Atom.withLabel("mobile-thread-descendant-subagents:empty"));
const EMPTY_THREAD_SHELL_ATOM = Atom.make<EnvironmentThreadShell | null>(null).pipe(
  Atom.withLabel("mobile-thread-running-subagents:empty"),
);
const NO_FAMILY_MOUNT_ATOM = Atom.make(null).pipe(
  Atom.withLabel("mobile-thread-family-mount:empty"),
);

function useMountThreadFamily(target: AgentsTarget | null, scope: "badge" | "sheet"): void {
  useAtomMount(
    target === null
      ? NO_FAMILY_MOUNT_ATOM
      : threadFamilies.mountAtom(target.environmentId, target.threadId, scope),
  );
}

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

export function useThreadHasSubagents(target: AgentsTarget | null): boolean {
  useMountThreadFamily(target, "badge");
  const subagentsSource = useAtomValue(
    target === null
      ? EMPTY_SUBAGENTS_SOURCE_ATOM
      : environmentThreadDetails.subagentsSourceAtom(target),
  );
  const descendantShells = useAtomValue(
    target === null
      ? EMPTY_DESCENDANT_SUBAGENTS_ATOM
      : environmentThreadShells.descendantSubagentsAtom(target),
  );
  const hasRunningSubagent = useAtomValue(
    target === null
      ? EMPTY_THREAD_SHELL_ATOM
      : environmentThreadShells.quietThreadShellAtom(target),
    (shell) => (shell?.runningSubagentCount ?? 0) > 0,
  );
  if (target === null) return false;
  if (hasRunningSubagent) return true;
  return hasAnyThreadSubagents({
    currentThreadId: target.threadId,
    projection: subagentsSource,
    shells: descendantShells,
  });
}

export function ThreadAgentsSheet(props: ThreadAgentsSheetProps) {
  const target = props.route.params;
  const isInspector = props.presentation === "inspector";
  const navigation = useNavigation();
  const openInspector = useOpenThreadInspector();
  const openLinkedRead = useOpenLinkedThreadRead();
  const closeInspectorSheet = use(InspectorSheetContext);
  const insets = useSafeAreaInsets();
  const gt = useGT();
  const messages = useMessages();
  useMountThreadFamily(target, "sheet");

  const { sideChats, childRequests, guestShare, deviceCount, browserCount } =
    useThreadActivity(target);
  const canOperate = useEnvironmentScope(target.environmentId, AuthOrchestrationOperateScope);
  const hasPreviews = deviceCount > 0 || browserCount > 0;
  const subagentsSource = useAtomValue(environmentThreadDetails.subagentsSourceAtom(target));
  const descendantShells = useAtomValue(environmentThreadShells.descendantSubagentsAtom(target));
  const overview = deriveThreadSubagentsOverview({
    currentThreadId: target.threadId,
    projection: subagentsSource,
    shells: descendantShells,
    resolve: messages,
  });
  const reachSubagents = [
    ...overview.rows.flatMap((row) => (row.subagent === null ? [] : [row.subagent])),
    ...[...overview.workflowMemberDescendants.values()].flatMap((descendants) =>
      descendants.flatMap((row) => (row.subagent === null ? [] : [row.subagent])),
    ),
  ];
  const reach = useLinkedThreadReach(target.environmentId, reachSubagents);
  const hasLiveAgent = overview.liveCount > 0;
  const unlistedRequests = childRequests.filter(
    (child) =>
      !sideChats.some(
        (chat) => chat.environmentId === child.environmentId && chat.id === child.id,
      ) &&
      !overview.rows.some(
        (row) =>
          (target.environmentId === child.environmentId && row.childThreadId === child.id) ||
          (row.subagent?.remoteChild?.environmentId === child.environmentId &&
            row.subagent.remoteChild.threadId === child.id),
      ),
  );

  const openChildThread = (child: SubagentThreadTarget, title: string | null = null) => {
    void Haptics.selectionAsync();
    if (child.linked !== undefined) {
      if (closeInspectorSheet !== null) {
        closeInspectorSheet(() =>
          openLinkedRead(child, child.linked!, title, {
            source: target,
            replace: false,
            fromAgents: true,
          }),
        );
        return;
      }
      openLinkedRead(child, child.linked, title, {
        source: target,
        replace: !isInspector,
        fromAgents: true,
      });
      return;
    }
    if (
      closeInspectorSheet === null &&
      openInspector(target, {
        type: "thread",
        environmentId: child.environmentId,
        threadId: child.threadId,
        fromAgents: true,
      })
    ) {
      return;
    }
    if (closeInspectorSheet !== null) {
      closeInspectorSheet(() =>
        navigation.dispatch(
          StackActions.push("Thread", {
            environmentId: child.environmentId,
            threadId: child.threadId,
          }),
        ),
      );
      return;
    }
    // Replace a standalone leaf sheet so the child enters the stack cleanly; push if an inspector fell back mid-resize.
    navigation.dispatch(
      (isInspector ? StackActions.push : StackActions.replace)("Thread", {
        environmentId: child.environmentId,
        threadId: child.threadId,
      }),
    );
  };

  const tree: AgentTreeContext = {
    environmentId: target.environmentId,
    reach,
    tickSeconds: hasLiveAgent,
    onOpen: openChildThread,
  };

  // Consecutive standalone agents share a card; each workflow is a card of its own.
  const sections: AgentSection[] = [];
  const addAgent = (node: AgentNode) => {
    const last = sections.at(-1);
    if (last?.kind === "agents") last.nodes.push(node);
    else sections.push({ kind: "agents", nodes: [node] });
  };
  for (const node of nestAgentRows(overview.rows)) {
    const { workflowGroup, subagent, rawSubagent } = node.row;
    if (workflowGroup === null || subagent === null) {
      addAgent(node);
      continue;
    }
    sections.push({
      kind: "workflow",
      node,
      group: workflowGroup,
      subagent: rawSubagent ?? subagent,
    });
    node.children.forEach((child) => addAgent(child));
  }

  const content = (
    <ScrollView
      nestedScrollEnabled
      className="flex-1"
      // UIKit must inset content beneath the floating translucent iOS header.
      contentInsetAdjustmentBehavior="automatic"
      contentContainerClassName="gap-4 px-5 pt-2 pb-6"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 8 }}
    >
      {sections.length > 0 ? (
        <Text accessibilityRole="header" className="pt-4 text-xs text-foreground-muted">
          {gt`Agents`}
        </Text>
      ) : null}
      {sections.length === 0 &&
      sideChats.length === 0 &&
      childRequests.length === 0 &&
      !hasPreviews &&
      !guestShare ? (
        <Text className="pt-6 text-center text-sm text-foreground-muted">
          <T>No agents yet</T>
        </Text>
      ) : (
        sections.map((section) => {
          if (section.kind === "workflow") {
            return (
              <ThreadWorkflowGroup
                key={section.node.row.key}
                environmentId={target.environmentId}
                subagent={section.subagent}
                group={section.group}
                memberDescendants={overview.workflowMemberDescendants}
                renderDescendants={(rows) => (
                  <AgentBranches nodes={nestAgentRows(rows)} level={1} tree={tree} />
                )}
                onOpen={(threadId) =>
                  openChildThread({ environmentId: target.environmentId, threadId })
                }
              />
            );
          }
          return (
            <ListSection key={section.nodes[0]!.row.key}>
              {section.nodes.map((node, index) => (
                <View
                  key={node.row.key}
                  className="border-border"
                  style={index === 0 ? undefined : { borderTopWidth: StyleSheet.hairlineWidth }}
                >
                  <AgentSubtree node={node} level={0} branch={null} tree={tree} />
                </View>
              ))}
            </ListSection>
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

  const count = overview.liveCount;
  const subtitle = hasLiveAgent
    ? gt`${plural({ count }, { one: part`${{ count }} running`, other: part`${{ count }} running` })}`
    : undefined;

  if (isInspector) {
    return (
      <SheetPane surface="screen">
        <AppBar title={gt`Agents`} subtitle={subtitle} />
        <ScreenContent insetHorizontal>{content}</ScreenContent>
      </SheetPane>
    );
  }

  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <SheetHeader
        title={gt`Thread activity`}
        subtitle={subtitle}
        onClose={() => navigation.goBack()}
      />
      <ScreenContent>{content}</ScreenContent>
    </View>
  );
}

type AgentTreeContext = {
  readonly environmentId: EnvironmentId;
  readonly reach: ReturnType<typeof useLinkedThreadReach>;
  readonly tickSeconds: boolean;
  readonly onOpen: (child: SubagentThreadTarget, title: string | null) => void;
};

function AgentSubtree(props: {
  readonly node: AgentNode;
  readonly level: number;
  readonly branch: TreeRowProps["branch"];
  readonly tree: AgentTreeContext;
}) {
  const { node, tree } = props;
  return (
    <>
      <AgentRow
        row={node.row}
        level={props.level}
        branch={props.branch}
        stem={
          node.children.length === 0
            ? null
            : { active: node.children.some((child) => child.row.subtreeActive) }
        }
        environmentId={tree.environmentId}
        reach={tree.reach}
        tickSeconds={tree.tickSeconds}
        onOpen={tree.onOpen}
      />
      <AgentBranches nodes={node.children} level={props.level + 1} tree={tree} />
    </>
  );
}

function AgentBranches(props: {
  readonly nodes: ReadonlyArray<AgentNode>;
  readonly level: number;
  readonly tree: AgentTreeContext;
}) {
  return props.nodes.map((child, index) => {
    const next = props.nodes[index + 1];
    return (
      <TreeBranch
        key={child.row.key}
        level={props.level}
        continues={next !== undefined}
        active={next?.row.subtreeActive ?? false}
      >
        <AgentSubtree
          node={child}
          level={props.level}
          branch={{ last: next === undefined, active: child.row.subtreeActive }}
          tree={props.tree}
        />
      </TreeBranch>
    );
  });
}

function AgentRow(props: {
  readonly environmentId: EnvironmentId;
  readonly row: ThreadSubagentOverviewRow;
  readonly level: number;
  readonly branch: TreeRowProps["branch"];
  readonly stem: TreeRowProps["stem"];
  readonly reach: ReturnType<typeof useLinkedThreadReach>;
  readonly tickSeconds: boolean;
  readonly onOpen: (child: SubagentThreadTarget, title: string | null) => void;
}) {
  const { row, reach } = props;
  const gt = useGT();
  const messages = useMessages();
  const stop = useSubagentStop({
    environmentId: props.environmentId,
    subagent: row.rawSubagent ?? row.subagent,
    childThreadId: row.childThreadId,
    childShell: row.childShell,
    active: row.active,
    stopTarget: row.stopTarget,
  });
  const displaySubagent =
    row.subagent ??
    (row.childShell !== null
      ? {
          threadId: row.parentThreadId,
          childThreadId: row.childThreadId,
          model: row.childShell.modelSelection.model,
          modelSelection: row.childShell.modelSelection,
          providerInstanceId: row.childShell.providerInstanceId,
          title: row.childShell.title || null,
          prompt: "",
          status: row.status,
          result: null,
        }
      : null);
  if (displaySubagent === null) return null;

  const target: SubagentThreadTarget | null =
    row.subagent !== null
      ? subagentThreadTarget(row.subagent, props.environmentId, reach.ownConnection, reach.isLinked)
      : row.childThreadId !== null
        ? { environmentId: props.environmentId, threadId: row.childThreadId }
        : null;
  const presentation = resolveSubagentRowPresentation(displaySubagent, target !== null, messages);

  return (
    <TreeRow
      level={props.level}
      branch={props.branch}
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
          <AgentElapsed row={row} tickSeconds={props.tickSeconds} />
          {presentation.runsOn !== null ? (
            <>
              <MetaSeparator />
              <Text textRole="label" numberOfLines={1} className="shrink text-foreground-muted">
                <T>
                  on <Var>{presentation.runsOn}</Var>
                </T>
              </Text>
            </>
          ) : null}
          <MetaSeparator />
          <SubagentMetadataSegments
            environmentId={props.environmentId}
            subagent={displaySubagent}
          />
        </>
      }
      footer={
        presentation.detail ? (
          <Text
            textRole="label"
            numberOfLines={3}
            className={cn(
              "text-foreground-muted",
              presentation.tone === "failed" && SUBAGENT_TONE_TEXT_CLASS.failed,
            )}
          >
            {presentation.detail}
          </Text>
        ) : null
      }
      onPress={target === null ? undefined : () => props.onOpen(target, displaySubagent.title)}
      accessibilityHint={
        target === null
          ? gt`Provider-managed agent. Its work appears in the transcript.`
          : target.linked === undefined
            ? gt`Opens this agent's thread`
            : gt`Opens a read-only view of this agent's thread on ${{ label: target.linked.label }}`
      }
      stop={stop}
    />
  );
}

function AgentElapsed(props: {
  readonly row: Pick<ThreadSubagentOverviewRow, "status" | "startedAt" | "completedAt">;
  readonly tickSeconds: boolean;
}) {
  const elapsed = useSubagentElapsed(props.row, props.tickSeconds);
  return elapsed === null ? null : (
    <>
      <MetaSeparator />
      <Text textRole="label" className="shrink-0 tabular-nums text-foreground-muted">
        {elapsed}
      </Text>
    </>
  );
}

function useSubagentElapsed(
  timing: Pick<ThreadSubagentOverviewRow, "status" | "startedAt" | "completedAt">,
  tickSeconds: boolean,
): string | null {
  const running = isOrchestrationV2WorkActive(timing.status);
  const nowMs = useVisibleSecondClock(tickSeconds && running);
  const messages = useMessages();
  const elapsedMs = deriveSubagentElapsedMs(
    {
      status: timing.status,
      startedAt: timing.startedAt === null ? null : DateTime.formatIso(timing.startedAt),
      completedAt: timing.completedAt === null ? null : DateTime.formatIso(timing.completedAt),
    },
    nowMs,
  );
  return elapsedMs === null || elapsedMs === 0 ? null : formatDuration(elapsedMs, messages);
}
