import { serverEnvironment } from "../../state/server";
import {
  deriveThreadLoadedTools,
  threadToolSections,
} from "@t3tools/client-runtime/state/thread-loaded-tools";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import { useAtomMount, useAtomValue } from "@effect/atom-react";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { LegendList } from "@legendapp/list/react-native";
import { scopeThreadShell, type EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  deriveThreadSubagentsOverview,
  partitionProjectionSubagents,
  deriveThreadTurnSubagents,
  hasAnyThreadSubagents,
  subagentThreadTarget,
  type SubagentThreadTarget,
  type ThreadSubagentOverviewRow,
  type ThreadTurnSubagents,
} from "@t3tools/client-runtime/state/thread-subagents";
import type { SubagentWorkflowGroup } from "@t3tools/client-runtime/state/subagentRuntime";
import { threadFamilyRead } from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { deriveSubagentElapsedMs } from "@t3tools/shared/orchestrationTiming";
import { formatDuration, formatLiveDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as Haptics from "expo-haptics";
import { part, plural, T, useGT, useMessages, Var } from "gt-react-native";
import { use, useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppBar } from "../../components/ui/AppBar";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { SheetPane } from "../../components/ui/SheetPane";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { TreeBranch, TreeRow } from "../../components/ui/TreeRow";
import type { TreeRowProps, TreeRowStop } from "../../components/ui/TreeRow.types";
import { cn } from "../../lib/cn";
import { LIST_SECTION_RADIUS } from "../../components/ui/ListSection";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { useEnvironmentServerConfig, useProjects, useQuietThreadShell } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import {
  environmentThreadDetails,
  environmentThreadShells,
  threadFamilies,
} from "../../state/threads";
import { useThreadListActions } from "../home/useThreadListActions";
import { InspectorSheetContext } from "../layout/workspace-inspector-sheet";
import {
  buildSubagentProviderLookup,
  SubagentMetadataSegments,
  type SubagentProviderLookup,
} from "./SubagentRow";
import { SUBAGENT_TONE_TEXT_CLASS, SubagentStatusDot } from "./SubagentStatusDot";
import { resolveSubagentRowPresentation } from "./threadAgentsPresentation";
import { useVisibleElapsedClock } from "./use-visible-second-clock";
import { useSubagentStop } from "./useSubagentStop";
import { MetaSeparator, ThreadWorkflowGroup } from "./ThreadWorkflowGroup";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { useLinkedThreadReach } from "../../state/linkedThread";

import { useOpenThreadInspector } from "./thread-inspector-navigation";
import { useOpenLinkedThreadRead } from "./useOpenLinkedThread";

const CARD_RADIUS = LIST_SECTION_RADIUS;

type AgentNode = {
  readonly row: ThreadSubagentOverviewRow;
  readonly children: AgentNode[];
};

type TrunkLine = { readonly level: number; readonly active: boolean };

type AgentsListItem =
  | {
      readonly kind: "agent";
      readonly key: string;
      readonly row: ThreadSubagentOverviewRow;
      readonly level: number;
      readonly branch: TreeRowProps["branch"];
      readonly stem: TreeRowProps["stem"];
      readonly trunkLines: ReadonlyArray<TrunkLine>;
      readonly firstInCard: boolean;
      readonly lastInCard: boolean;
      readonly topDivider: boolean;
      readonly gapBefore: boolean;
    }
  | {
      readonly kind: "workflow";
      readonly key: string;
      readonly row: ThreadSubagentOverviewRow;
      readonly group: SubagentWorkflowGroup;
      readonly subagent: OrchestrationV2Subagent;
      readonly gapBefore: boolean;
    };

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

/**
 * Flattens agent trees and workflow cards into virtualizable rows while preserving grouped card
 * corners, hairline dividers, and ancestor vertical trunk rails.
 */
function flattenOverviewToListItems(
  rows: ReadonlyArray<ThreadSubagentOverviewRow>,
  startWithGap: boolean,
): AgentsListItem[] {
  const items: AgentsListItem[] = [];
  let pendingCardRows: Array<{
    readonly row: ThreadSubagentOverviewRow;
    readonly level: number;
    readonly branch: TreeRowProps["branch"];
    readonly stem: TreeRowProps["stem"];
    readonly trunkLines: ReadonlyArray<TrunkLine>;
    readonly topDivider: boolean;
  }> = [];

  const flushCard = () => {
    if (pendingCardRows.length === 0) return;
    const gapBefore = items.length > 0 || startWithGap;
    const lastIndex = pendingCardRows.length - 1;
    for (let i = 0; i < pendingCardRows.length; i += 1) {
      const entry = pendingCardRows[i]!;
      items.push({
        kind: "agent",
        key: entry.row.key,
        row: entry.row,
        level: entry.level,
        branch: entry.branch,
        stem: entry.stem,
        trunkLines: entry.trunkLines,
        firstInCard: i === 0,
        lastInCard: i === lastIndex,
        topDivider: entry.topDivider,
        gapBefore: i === 0 && gapBefore,
      });
    }
    pendingCardRows = [];
  };

  const pushSubtree = (
    node: AgentNode,
    level: number,
    branch: TreeRowProps["branch"],
    trunkLines: ReadonlyArray<TrunkLine>,
    isRootSiblingAfterFirst: boolean,
  ) => {
    const stem =
      node.children.length === 0
        ? null
        : { active: node.children.some((child) => child.row.subtreeActive) };
    pendingCardRows.push({
      row: node.row,
      level,
      branch,
      stem,
      trunkLines,
      topDivider: isRootSiblingAfterFirst,
    });
    for (let i = 0; i < node.children.length; i += 1) {
      const child = node.children[i]!;
      const next = node.children[i + 1];
      const childLevel = level + 1;
      const childTrunks =
        next !== undefined
          ? [...trunkLines, { level: childLevel, active: next.row.subtreeActive }]
          : trunkLines;
      pushSubtree(
        child,
        childLevel,
        { last: next === undefined, active: child.row.subtreeActive },
        childTrunks,
        false,
      );
    }
  };

  const roots = nestAgentRows(rows);
  for (const node of roots) {
    const { workflowGroup, subagent, rawSubagent } = node.row;
    if (workflowGroup === null || subagent === null) {
      pushSubtree(node, 0, null, [], pendingCardRows.length > 0);
      continue;
    }
    flushCard();
    items.push({
      kind: "workflow",
      key: node.row.key,
      row: node.row,
      group: workflowGroup,
      subagent: rawSubagent ?? subagent,
      gapBefore: items.length > 0 || startWithGap,
    });
    for (const child of node.children) {
      pushSubtree(child, 0, null, [], pendingCardRows.length > 0);
    }
  }
  flushCard();
  return items;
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
const NO_FAMILY_READ_ATOM = Atom.make(AsyncResult.initial());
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

/** This turn's agents, without the archived children the agents sheet leaves out. */
export function useThreadTurnSubagents(target: AgentsTarget | null): ThreadTurnSubagents | null {
  const familySettled = useAtomValue(
    target === null
      ? NO_FAMILY_READ_ATOM
      : threadFamilies.familyAtom(target.environmentId, target.threadId),
    (result) => threadFamilyRead(result) === "settled",
  );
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
  if (subagentsSource === null) return null;
  return deriveThreadTurnSubagents(subagentsSource, {
    shells: descendantShells,
    childShellsComplete: familySettled,
  });
}

export function useThreadHasSubagents(target: AgentsTarget | null): boolean {
  useMountThreadFamily(target, "badge");
  const familySettled = useAtomValue(
    target === null
      ? NO_FAMILY_READ_ATOM
      : threadFamilies.familyAtom(target.environmentId, target.threadId),
    (result) => threadFamilyRead(result) === "settled",
  );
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
    childShellsComplete: familySettled,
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
  const { confirmDeleteThread } = useThreadListActions();

  useMountThreadFamily(target, "sheet");
  const familyReadState = threadFamilyRead(
    useAtomValue(threadFamilies.familyAtom(target.environmentId, target.threadId)),
  );

  const subagentsSource = useAtomValue(environmentThreadDetails.subagentsSourceAtom(target));
  const descendantShells = useAtomValue(environmentThreadShells.descendantSubagentsAtom(target));
  const parentShell = useQuietThreadShell(target)?.source ?? null;
  const serverConfig = useEnvironmentServerConfig(target.environmentId);
  const allProjects = useProjects();

  const providerLookup = buildSubagentProviderLookup(serverConfig);
  const toolsQuery = useEnvironmentQuery(
    serverEnvironment.toolsList({
      environmentId: target.environmentId,
      input: { threadId: target.threadId },
    }),
  );
  const toolsLoading = toolsQuery.data === null && toolsQuery.error === null;
  const tools = deriveThreadLoadedTools(
    toolsQuery.data,
    parentShell?.providerInstanceId ?? null,
    partitionProjectionSubagents(subagentsSource).eligible,
  );
  const toolSections = threadToolSections(
    tools,
    (id) => {
      const provider = providerLookup.byInstanceId.get(id)?.provider;
      return provider ? resolveProviderInstanceDisplayName(provider) : id;
    },
    { skills: gt`Skills`, mcp: gt`MCP servers` },
  );
  const [expandedTool, setExpandedTool] = useState<string | null>(null);
  const projectsById = new Map<ProjectId, OrchestrationProjectShell>();
  for (const project of allProjects) {
    if (project.environmentId === target.environmentId) {
      projectsById.set(project.id, project);
    }
  }
  const shellsById = new Map<ThreadId, OrchestrationV2ThreadShell>();
  if (parentShell !== null) shellsById.set(parentShell.id, parentShell);
  for (const shell of descendantShells) {
    shellsById.set(shell.id, shell);
  }

  const overview = deriveThreadSubagentsOverview({
    currentThreadId: target.threadId,
    projection: subagentsSource,
    shells: descendantShells,
    childShellsComplete: familyReadState === "settled",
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

  const [selectedPhaseByWorkflow, setSelectedPhaseByWorkflow] = useState<
    Readonly<Record<string, string | null>>
  >({});

  const tree: AgentTreeContext = {
    environmentId: target.environmentId,
    reach,
    tickSeconds: hasLiveAgent,
    providerLookup,
    parentShell,
    shellsById,
    projectsById,
    onOpen: openChildThread,
    onDelete: (child) => confirmDeleteThread(scopeThreadShell(target.environmentId, child)),
  };

  const listItems: AgentsListItem[] = flattenOverviewToListItems(overview.rows, false);

  const content = (
    <LegendList
      renderScrollComponent={NativeScrollView}
      nestedScrollEnabled
      data={listItems}
      ListFooterComponent={
        <View>
          {toolsLoading ? (
            <Text className="pt-6 text-center text-sm text-foreground-muted">
              <T>Loading…</T>
            </Text>
          ) : null}
          {toolsQuery.error !== null ? (
            <View className="mt-4 flex-row items-center gap-3">
              <Text accessibilityRole="alert" className="flex-1 text-sm text-foreground-muted">
                {toolsQuery.error}
              </Text>
              <Button
                label={gt`Retry`}
                size="compact"
                disabled={toolsQuery.isPending}
                onPress={toolsQuery.refresh}
              />
            </View>
          ) : null}
          {toolSections.map(({ key, title, rows }) => (
            <View
              key={key}
              className="mt-4 overflow-hidden bg-grouped-card"
              style={{ borderRadius: CARD_RADIUS }}
            >
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ expanded: expandedTool === key }}
                className="flex-row items-center gap-2 px-4 py-3"
                onPress={() => setExpandedTool(expandedTool === key ? null : key)}
              >
                <Text className="flex-1 font-medium">{title}</Text>
                <Text className="text-foreground-muted">
                  {rows.length} {expandedTool === key ? "⌃" : "⌄"}
                </Text>
              </Pressable>
              {expandedTool === key
                ? rows.map(({ name, detail }) => (
                    <View key={name} className="border-t border-border px-4 py-2">
                      <Text>{name}</Text>
                      {detail ? (
                        <Text className="text-sm text-foreground-muted">{detail}</Text>
                      ) : null}
                    </View>
                  ))
                : null}
            </View>
          ))}
        </View>
      }
      ListEmptyComponent={
        toolsLoading || toolSections.length || toolsQuery.error !== null ? null : (
          <Text className="pt-6 text-center text-sm text-foreground-muted">
            <T>No agents yet</T>
          </Text>
        )
      }
      extraData={{ tree, selectedPhaseByWorkflow }}
      keyExtractor={(item) => item.key}
      estimatedItemSize={76}
      recycleItems
      // UIKit must inset content beneath the floating translucent iOS header.
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={{
        paddingHorizontal: 20,
        paddingTop: 8,
        paddingBottom: Math.max(insets.bottom, 16) + 8,
      }}
      renderItem={({ item }) => {
        if (item.kind === "workflow") {
          return (
            <View style={item.gapBefore ? { marginTop: 16 } : undefined}>
              <ThreadWorkflowGroup
                key={item.key}
                environmentId={target.environmentId}
                subagent={item.subagent}
                group={item.group}
                selectedPhase={selectedPhaseByWorkflow[item.key] ?? null}
                onSelectPhase={(phase) =>
                  setSelectedPhaseByWorkflow((current) => ({ ...current, [item.key]: phase }))
                }
                memberDescendants={overview.workflowMemberDescendants}
                renderDescendants={(rows) => (
                  <AgentBranches nodes={nestAgentRows(rows)} level={1} tree={tree} />
                )}
                onOpen={(threadId) =>
                  openChildThread({ environmentId: target.environmentId, threadId })
                }
              />
            </View>
          );
        }
        return (
          <View
            className="overflow-hidden border-continuous border-border bg-grouped-card"
            style={{
              marginTop: item.gapBefore ? 16 : 0,
              borderTopLeftRadius: item.firstInCard ? CARD_RADIUS : 0,
              borderTopRightRadius: item.firstInCard ? CARD_RADIUS : 0,
              borderBottomLeftRadius: item.lastInCard ? CARD_RADIUS : 0,
              borderBottomRightRadius: item.lastInCard ? CARD_RADIUS : 0,
              borderTopWidth: item.topDivider ? StyleSheet.hairlineWidth : 0,
            }}
          >
            <AgentRow
              row={item.row}
              level={item.level}
              branch={item.branch}
              stem={item.stem}
              trunkLines={item.trunkLines}
              tree={tree}
            />
          </View>
        );
      }}
    />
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
      <SheetHeader title={gt`Agents`} subtitle={subtitle} onClose={() => navigation.goBack()} />
      <ScreenContent>{content}</ScreenContent>
    </View>
  );
}

type AgentTreeContext = {
  readonly environmentId: EnvironmentId;
  readonly reach: ReturnType<typeof useLinkedThreadReach>;
  readonly tickSeconds: boolean;
  readonly providerLookup: SubagentProviderLookup;
  readonly parentShell: OrchestrationV2ThreadShell | null;
  readonly shellsById: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>;
  readonly projectsById: ReadonlyMap<ProjectId, OrchestrationProjectShell>;
  readonly onOpen: (child: SubagentThreadTarget, title: string | null) => void;
  readonly onDelete: (child: OrchestrationV2ThreadShell) => void;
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
        tree={tree}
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
  readonly row: ThreadSubagentOverviewRow;
  readonly level: number;
  readonly branch: TreeRowProps["branch"];
  readonly stem: TreeRowProps["stem"];
  readonly trunkLines?: ReadonlyArray<TrunkLine>;
  readonly tree: AgentTreeContext;
}) {
  if (props.row.stopTarget !== null) {
    return <StoppableAgentRow key={props.row.key} {...props} />;
  }
  return <AgentRowBody {...props} stop={null} />;
}

function StoppableAgentRow(props: {
  readonly row: ThreadSubagentOverviewRow;
  readonly level: number;
  readonly branch: TreeRowProps["branch"];
  readonly stem: TreeRowProps["stem"];
  readonly trunkLines?: ReadonlyArray<TrunkLine>;
  readonly tree: AgentTreeContext;
}) {
  const { row, tree } = props;
  const stop = useSubagentStop({
    environmentId: tree.environmentId,
    subagent: row.rawSubagent ?? row.subagent,
    childThreadId: row.childThreadId,
    childShell: row.childShell,
    active: row.active,
    stopTarget: row.stopTarget,
  });
  return <AgentRowBody {...props} stop={stop} />;
}

function AgentRowBody(props: {
  readonly row: ThreadSubagentOverviewRow;
  readonly level: number;
  readonly branch: TreeRowProps["branch"];
  readonly stem: TreeRowProps["stem"];
  readonly trunkLines?: ReadonlyArray<TrunkLine>;
  readonly tree: AgentTreeContext;
  readonly stop: TreeRowStop | null;
}) {
  const { row, tree } = props;
  const gt = useGT();
  const messages = useMessages();
  const { childShell } = row;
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
      ? subagentThreadTarget(
          row.subagent,
          tree.environmentId,
          tree.reach.ownConnection,
          tree.reach.isLinked,
        )
      : row.childThreadId !== null
        ? { environmentId: tree.environmentId, threadId: row.childThreadId }
        : null;
  const presentation = resolveSubagentRowPresentation(displaySubagent, target !== null, messages);

  return (
    <TreeRow
      level={props.level}
      branch={props.branch}
      stem={props.stem}
      trunkLines={props.trunkLines}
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
          <AgentElapsed
            environmentId={tree.environmentId}
            row={row}
            tickSeconds={tree.tickSeconds}
          />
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
            environmentId={tree.environmentId}
            subagent={displaySubagent}
            hoisted={{
              providerLookup: tree.providerLookup,
              parentShell: tree.shellsById.get(row.parentThreadId) ?? tree.parentShell,
              childShell: row.childShell,
              projectsById: tree.projectsById,
            }}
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
      onPress={target === null ? undefined : () => tree.onOpen(target, displaySubagent.title)}
      accessibilityHint={
        target === null
          ? gt`Provider-managed agent. Its work appears in the transcript.`
          : target.linked === undefined
            ? gt`Opens this agent's thread`
            : gt`Opens a read-only view of this agent's thread on ${{ label: target.linked.label }}`
      }
      stop={props.stop}
      onDelete={
        childShell === null || row.subtreeActive
          ? null
          : {
              label: gt({ context: "verb, thread action" })`Delete`,
              onPress: () => tree.onDelete(childShell),
            }
      }
    />
  );
}

function AgentElapsed(props: {
  readonly environmentId: EnvironmentId;
  readonly row: Pick<ThreadSubagentOverviewRow, "status" | "startedAt" | "completedAt">;
  readonly tickSeconds: boolean;
}) {
  if (isOrchestrationV2WorkActive(props.row.status)) {
    return (
      <LiveAgentElapsed
        environmentId={props.environmentId}
        row={props.row}
        tickSeconds={props.tickSeconds}
      />
    );
  }
  return <SettledAgentElapsed row={props.row} />;
}

function SettledAgentElapsed(props: {
  readonly row: Pick<ThreadSubagentOverviewRow, "status" | "startedAt" | "completedAt">;
}) {
  const messages = useMessages();
  const elapsedMs = deriveSubagentElapsedMs(
    {
      status: props.row.status,
      startedAt: props.row.startedAt === null ? null : DateTime.formatIso(props.row.startedAt),
      completedAt:
        props.row.completedAt === null ? null : DateTime.formatIso(props.row.completedAt),
    },
    0,
  );
  if (elapsedMs === null || elapsedMs === 0) return null;
  return (
    <>
      <MetaSeparator />
      <Text textRole="label" className="shrink-0 tabular-nums text-foreground-muted">
        {formatDuration(elapsedMs, messages)}
      </Text>
    </>
  );
}

function LiveAgentElapsed(props: {
  readonly environmentId: EnvironmentId;
  readonly row: Pick<ThreadSubagentOverviewRow, "status" | "startedAt" | "completedAt">;
  readonly tickSeconds: boolean;
}) {
  const elapsed = useSubagentElapsed(props.environmentId, props.row, props.tickSeconds);
  return elapsed === null ? null : (
    <>
      <MetaSeparator />
      <Text textRole="label" className="shrink-0 tabular-nums text-foreground-muted">
        {elapsed}
      </Text>
    </>
  );
}

export function useSubagentElapsed(
  environmentId: EnvironmentId,
  timing: Pick<ThreadSubagentOverviewRow, "status" | "startedAt" | "completedAt">,
  tickSeconds: boolean,
): string | null {
  const running = isOrchestrationV2WorkActive(timing.status);
  const nowMs = useVisibleElapsedClock(
    environmentId,
    tickSeconds && running && timing.startedAt ? DateTime.toEpochMillis(timing.startedAt) : null,
  );
  const messages = useMessages();
  const locale = useFormattingLocale();
  const elapsedMs = deriveSubagentElapsedMs(
    {
      status: timing.status,
      startedAt: timing.startedAt === null ? null : DateTime.formatIso(timing.startedAt),
      completedAt: timing.completedAt === null ? null : DateTime.formatIso(timing.completedAt),
    },
    nowMs,
  );
  if (elapsedMs === null || (!running && elapsedMs === 0)) return null;
  return running
    ? formatLiveDuration(elapsedMs, messages, locale)
    : formatDuration(elapsedMs, messages);
}
