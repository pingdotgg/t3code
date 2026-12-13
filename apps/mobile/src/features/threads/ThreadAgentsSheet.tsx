import { useAtomMount, useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  deriveThreadSubagentsOverview,
  hasAnyThreadSubagents,
  subagentThreadTarget,
  type SubagentThreadTarget,
  type ThreadSubagentOverviewRow,
  type ThreadTurnSubagents,
} from "@t3tools/client-runtime/state/thread-subagents";
import type { SubagentWorkflowGroup } from "@t3tools/client-runtime/state/subagentRuntime";
import {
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
import { use } from "react";
import { ScrollView, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppBar } from "../../components/ui/AppBar";
import { ListSection } from "../../components/ui/ListSection";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { SheetPane } from "../../components/ui/SheetPane";
import { AppText as Text } from "../../components/ui/AppText";
import { TreeBranch, TreeRow } from "../../components/ui/TreeRow";
import type { TreeRowProps } from "../../components/ui/TreeRow.types";
import { cn } from "../../lib/cn";
import {
  environmentThreadDetails,
  environmentThreadShells,
  threadFamilies,
} from "../../state/threads";
import { InspectorSheetContext } from "../layout/workspace-inspector-sheet";
import { useUiTranslation } from "../../lib/useUiTranslation";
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

type AgentsTarget = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };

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

type ThreadAgentsSheetProps = StaticScreenProps<AgentsTarget> & {
  readonly presentation?: "sheet" | "inspector";
};

const EMPTY_TURN_SUBAGENTS_ATOM = Atom.make<ThreadTurnSubagents | null>(null).pipe(
  Atom.withLabel("mobile-thread-turn-subagents:empty"),
);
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

export function useThreadTurnSubagents(target: AgentsTarget | null): ThreadTurnSubagents | null {
  return useAtomValue(
    target === null
      ? EMPTY_TURN_SUBAGENTS_ATOM
      : environmentThreadDetails.turnSubagentsAtom(target),
  );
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
  const t = useUiTranslation();
  const gt = useGT();
  const target = props.route.params;
  const isInspector = props.presentation === "inspector";
  const navigation = useNavigation();
  const openInspector = useOpenThreadInspector();
  const openLinkedRead = useOpenLinkedThreadRead();
  const closeInspectorSheet = use(InspectorSheetContext);
  const insets = useSafeAreaInsets();

  const messages = useMessages();

  useMountThreadFamily(target, "sheet");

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
      {sections.length === 0 ? (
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
    </ScrollView>
  );

  const count = overview.liveCount;
  const subtitle = hasLiveAgent
    ? gt`${plural({ count }, { one: part`${{ count }} running`, other: part`${{ count }} running` })}`
    : undefined;

  if (isInspector) {
    return (
      <SheetPane surface="screen">
        <AppBar title={t("Agents")} subtitle={subtitle} />
        <ScreenContent insetHorizontal>{content}</ScreenContent>
      </SheetPane>
    );
  }

  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <SheetHeader title={t("Agents")} subtitle={subtitle} onClose={() => navigation.goBack()} />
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
  const t = useUiTranslation();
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
          delegationProfileName: undefined,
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
          {displaySubagent.delegationProfileName ? (
            <>
              <MetaSeparator />
              <Text textRole="label" numberOfLines={1} className="shrink text-foreground-muted">
                {displaySubagent.delegationProfileName}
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
            ? t("Opens this agent's thread")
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
