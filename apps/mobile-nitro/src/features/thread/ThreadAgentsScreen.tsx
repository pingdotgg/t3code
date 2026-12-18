import { useAtomMount, useAtomValue } from "@effect/atom-react";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  deriveWorkflowGroups,
  projectedSubagentsToRuntime,
  type SubagentWorkflowGroup,
} from "@t3tools/client-runtime/state/subagentRuntime";
import {
  deriveThreadSubagentsOverviewCached,
  hasAnyThreadSubagents,
  resolveOverviewSubagentStopTarget,
  resolveThreadSubagentsPillSegment,
  type OverviewSubagentStopTarget,
  type SubagentThreadTarget,
  subagentThreadTarget,
  type ThreadSubagentOverviewRow,
} from "@t3tools/client-runtime/state/thread-subagents";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type OrchestrationProjectShell,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type ProjectId,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg, part, plural } from "gt-i18n";
import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import {
  type Corner,
  List,
  ListDataSource,
  type ListItem,
  type ListRenderers,
  Text,
  View,
} from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { useInspectorPane } from "../../navigation/splitView.ts";
import type { DetailRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { orchestrationEnvironment } from "../../state/orchestration.ts";
import { peerLinkEnvironment } from "../../state/peerLinks.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import {
  environmentProjects,
  environmentThreadDetails,
  environmentThreadShells,
  threadEnvironment,
  threadFamilies,
} from "../../state/threads.ts";
import { GlassSurface } from "../../ui/GlassSurface.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme } from "../../ui/theme.ts";
import { TreeBranch, TreeRow, type TreeRowProps, type TreeRowStop } from "../../ui/TreeRow.tsx";
import { confirmAction, showAlert } from "../../ui/uikit.ts";
import { QueuedPill } from "./QueueSheet.tsx";
import {
  buildSubagentProviderLookup,
  MetaElapsed,
  MetaSeparator,
  MetaText,
  SubagentMetadataSegments,
  type SubagentProviderLookup,
  SubagentStatusDot,
  toneColor,
} from "./SubagentMeta.tsx";
import {
  resolveSubagentRowPresentation,
  resolveSubagentRowTitle,
} from "./threadAgentsPresentation.ts";
import { useThreadInspectorPreviewOpener } from "./threadInspectorContext.ts";
import { ThreadWorkflowGroup } from "./ThreadWorkflowGroup.tsx";

type Subagent = OrchestrationV2Subagent;

const NO_LINK_NAMES = Atom.make(AsyncResult.initial<{ readonly links: [] }>());
const EMPTY_SUBAGENTS_SOURCE_ATOM = Atom.make<Pick<
  OrchestrationV2ThreadProjection,
  "runs" | "subagents"
> | null>(null);
const EMPTY_DESCENDANT_SUBAGENTS_ATOM = Atom.make<ReadonlyArray<OrchestrationV2ThreadShell>>([]);
const EMPTY_THREAD_SHELL_ATOM = Atom.make<EnvironmentThreadShell | null>(null);
const NO_FAMILY_MOUNT_ATOM = Atom.make(null);
const NO_PRESENTATIONS_ATOM: typeof environmentPresentations.presentationsAtom = Atom.make(
  new Map(),
);

const EARLIER_AGENTS_PAGE_SIZE = 20;

// Mirrors TreeRow.tsx geometry so ancestor trunk lines stay aligned inside flattened list cells.
const TREE_PAD_X = 16;
const TREE_MARK = 16;
const TREE_INDENT = 20;
const TREE_WIDE_LEVELS = 4;
const TREE_DEEP_INDENT = 14;
const TREE_STROKE = 1;
const TREE_LINE_X = TREE_MARK / 2 - TREE_STROKE / 2;
const treeIndentOf = (level: number) =>
  TREE_PAD_X +
  Math.min(level, TREE_WIDE_LEVELS) * TREE_INDENT +
  Math.max(level - TREE_WIDE_LEVELS, 0) * TREE_DEEP_INDENT;

const TOP_CORNERS: Corner[] = ["topLeft", "topRight"];
const BOTTOM_CORNERS: Corner[] = ["bottomLeft", "bottomRight"];
const ALL_CORNERS: Corner[] = ["topLeft", "topRight", "bottomLeft", "bottomRight"];
const NO_CORNERS: Corner[] = [];

function cardCorners(first: boolean, last: boolean): Corner[] {
  if (first && last) return ALL_CORNERS;
  if (first) return TOP_CORNERS;
  if (last) return BOTTOM_CORNERS;
  return NO_CORNERS;
}

function selectHasRunningSubagents(shell: EnvironmentThreadShell | null): boolean {
  return (shell?.runningSubagentCount ?? 0) > 0;
}

function selectRunningSubagentCount(shell: EnvironmentThreadShell | null): number {
  return shell?.runningSubagentCount ?? 0;
}

function useMountThreadFamily(threadRef: ScopedThreadRef | null, scope: "badge" | "sheet"): void {
  useAtomMount(
    threadRef === null
      ? NO_FAMILY_MOUNT_ATOM
      : threadFamilies.mountAtom(threadRef.environmentId, threadRef.threadId, scope),
  );
}

export function useThreadActiveAgentCount(threadRef: ScopedThreadRef): number {
  const m = useMessages();
  const subagentsSource = useAtomValue(environmentThreadDetails.subagentsSourceAtom(threadRef));
  const descendantShells = useAtomValue(environmentThreadShells.descendantSubagentsAtom(threadRef));
  const runningSubagentCount = useAtomValue(
    environmentThreadShells.quietThreadShellAtom(threadRef),
    selectRunningSubagentCount,
  );
  return useMemo(() => {
    const overview = deriveThreadSubagentsOverviewCached({
      currentThreadId: threadRef.threadId,
      projection: subagentsSource,
      shells: descendantShells,
      includeEarlier: false,
      resolve: m,
    });
    return Math.max(overview.liveCount, runningSubagentCount);
  }, [descendantShells, m, runningSubagentCount, subagentsSource, threadRef.threadId]);
}

export function useThreadHasSubagents(threadRef: ScopedThreadRef | null): boolean {
  useMountThreadFamily(threadRef, "badge");
  const subagentsSource = useAtomValue(
    threadRef === null
      ? EMPTY_SUBAGENTS_SOURCE_ATOM
      : environmentThreadDetails.subagentsSourceAtom(threadRef),
  );
  const descendantShells = useAtomValue(
    threadRef === null
      ? EMPTY_DESCENDANT_SUBAGENTS_ATOM
      : environmentThreadShells.descendantSubagentsAtom(threadRef),
  );
  const hasRunningSubagent = useAtomValue(
    threadRef === null
      ? EMPTY_THREAD_SHELL_ATOM
      : environmentThreadShells.quietThreadShellAtom(threadRef),
    selectHasRunningSubagents,
  );
  return useMemo(() => {
    if (threadRef === null) return false;
    if (hasRunningSubagent) return true;
    return hasAnyThreadSubagents({
      currentThreadId: threadRef.threadId,
      projection: subagentsSource,
      shells: descendantShells,
    });
  }, [descendantShells, hasRunningSubagent, subagentsSource, threadRef]);
}

/**
 * apps/mobile's useLinkedThreadReach: this app's own connections, and the links `environmentId`
 * holds, read only while a task runs somewhere this app is not connected to.
 */
export function useLinkedThreadReach(
  environmentId: EnvironmentId,
  subagents: ReadonlyArray<Pick<Subagent, "childThreadId" | "remoteChild">>,
) {
  // Only a task without a local child thread is placed by this app's connections; without one,
  // host churn elsewhere must not re-render the timeline rows that call this.
  const remote = subagents.some(
    (subagent) => subagent.childThreadId === null && subagent.remoteChild !== undefined,
  );
  const presentations = useAtomValue(
    remote ? environmentPresentations.presentationsAtom : NO_PRESENTATIONS_ATOM,
  );
  const ownConnection = (id: EnvironmentId) => {
    const own = presentations.get(id);
    return own && { connected: own.connection.phase === "connected" };
  };
  const needsLinks = subagents.some(
    (subagent) =>
      subagent.childThreadId === null &&
      subagent.remoteChild !== undefined &&
      ownConnection(subagent.remoteChild.environmentId)?.connected !== true,
  );
  const offered = offersLinkedEnvironments(presentations.get(environmentId)?.serverConfig);
  const names = useAtomValue(
    needsLinks && offered ? peerLinkEnvironment.names({ environmentId, input: {} }) : NO_LINK_NAMES,
  );
  const linked = new Set(
    (AsyncResult.getOrElse(names, () => null)?.links ?? []).map((link) => link.environmentId),
  );
  return { ownConnection, isLinked: (id: EnvironmentId) => linked.has(id) };
}

type AgentNode = {
  readonly row: ThreadSubagentOverviewRow;
  readonly children: AgentNode[];
};

type TrunkLine = { readonly level: number; readonly active: boolean };

type AgentListItemData = {
  readonly row: ThreadSubagentOverviewRow;
  readonly level: number;
  readonly branch: TreeRowProps["branch"];
  readonly stem: TreeRowProps["stem"];
  readonly trunkLines: ReadonlyArray<TrunkLine>;
  readonly firstInCard: boolean;
  readonly lastInCard: boolean;
  readonly topDivider: boolean;
  readonly gapBefore: boolean;
};

type WorkflowListItemData = {
  readonly key: string;
  readonly row: ThreadSubagentOverviewRow;
  readonly group: SubagentWorkflowGroup;
  readonly subagent: Subagent;
  readonly gapBefore: boolean;
};

type ShowEarlierListItemData = {
  readonly count: number;
  readonly gapBefore: boolean;
};

type EmptyListItemData = {
  readonly message: string;
};

type AgentsListRows = {
  agent: AgentListItemData;
  workflow: WorkflowListItemData;
  showEarlier: ShowEarlierListItemData;
  empty: EmptyListItemData;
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
 * Flattens agent trees and workflow cards into virtualizable list items while preserving
 * grouped card corners, top dividers, and ancestor vertical trunk lines.
 */
function flattenOverviewToListItems(
  rows: ReadonlyArray<ThreadSubagentOverviewRow>,
  remainingEarlierCount: number,
  emptyMessage: string,
): Array<ListItem<AgentsListRows>> {
  const items: Array<ListItem<AgentsListRows>> = [];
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
    const gapBefore = items.length > 0;
    const lastIndex = pendingCardRows.length - 1;
    for (let i = 0; i < pendingCardRows.length; i += 1) {
      const entry = pendingCardRows[i]!;
      items.push({
        type: "agent",
        key: entry.row.key,
        data: {
          row: entry.row,
          level: entry.level,
          branch: entry.branch,
          stem: entry.stem,
          trunkLines: entry.trunkLines,
          firstInCard: i === 0,
          lastInCard: i === lastIndex,
          topDivider: entry.topDivider,
          gapBefore: i === 0 && gapBefore,
        },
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
      type: "workflow",
      key: node.row.key,
      data: {
        key: node.row.key,
        row: node.row,
        group: workflowGroup,
        subagent: rawSubagent ?? subagent,
        gapBefore: items.length > 0,
      },
    });
    for (const child of node.children) {
      pushSubtree(child, 0, null, [], pendingCardRows.length > 0);
    }
  }
  flushCard();
  if (remainingEarlierCount > 0) {
    items.push({
      type: "showEarlier",
      key: "show-earlier",
      data: {
        count: remainingEarlierCount,
        gapBefore: items.length > 0,
      },
    });
  } else if (items.length === 0) {
    items.push({
      type: "empty",
      key: "empty",
      data: { message: emptyMessage },
    });
  }
  return items;
}

const sameTrunkLines = (left: ReadonlyArray<TrunkLine>, right: ReadonlyArray<TrunkLine>) =>
  left === right ||
  (left.length === right.length &&
    left.every(
      (line, index) => line.level === right[index]!.level && line.active === right[index]!.active,
    ));

const sameAgentRow = (
  left: { readonly data: AgentListItemData },
  right: { readonly data: AgentListItemData },
) =>
  left.data.row === right.data.row &&
  left.data.level === right.data.level &&
  (left.data.branch === null) === (right.data.branch === null) &&
  left.data.branch?.last === right.data.branch?.last &&
  left.data.branch?.active === right.data.branch?.active &&
  (left.data.stem === null) === (right.data.stem === null) &&
  left.data.stem?.active === right.data.stem?.active &&
  left.data.firstInCard === right.data.firstInCard &&
  left.data.lastInCard === right.data.lastInCard &&
  left.data.topDivider === right.data.topDivider &&
  left.data.gapBefore === right.data.gapBefore &&
  sameTrunkLines(left.data.trunkLines, right.data.trunkLines);

const sameWorkflowRow = (
  left: { readonly data: WorkflowListItemData },
  right: { readonly data: WorkflowListItemData },
) =>
  left.data.key === right.data.key &&
  left.data.row === right.data.row &&
  left.data.group === right.data.group &&
  left.data.subagent === right.data.subagent &&
  left.data.gapBefore === right.data.gapBefore;

const sameShowEarlierRow = (
  left: { readonly data: ShowEarlierListItemData },
  right: { readonly data: ShowEarlierListItemData },
) => left.data.count === right.data.count && left.data.gapBefore === right.data.gapBefore;

const sameEmptyRow = (
  left: { readonly data: EmptyListItemData },
  right: { readonly data: EmptyListItemData },
) => left.data.message === right.data.message;

function stopTargetKey(
  environmentId: EnvironmentId,
  target: OverviewSubagentStopTarget | null,
): string | null {
  if (target === null) return null;
  return target.kind === "thread"
    ? `${environmentId}:thread:${target.input.threadId}`
    : `${environmentId}:${target.kind}:${target.input.threadId}:${target.input.subagentId}`;
}

/**
 * Target-keyed Stop hook for virtualized rows so recycled cells never leak busy state onto
 * another agent without forcing row remounts.
 */
function useTargetKeyedSubagentStop(props: {
  readonly environmentId: EnvironmentId;
  readonly subagent: OrchestrationV2Subagent | null;
  readonly childThreadId?: ThreadId | null;
  readonly childShell?: OrchestrationV2ThreadShell | null;
  readonly active?: boolean;
  readonly stopTarget?: OverviewSubagentStopTarget | null;
}): TreeRowStop | null {
  const m = useMessages();
  const target =
    props.stopTarget !== undefined
      ? props.stopTarget
      : resolveOverviewSubagentStopTarget({
          subagent: props.subagent,
          childThreadId: props.childThreadId ?? props.subagent?.childThreadId ?? null,
          childShell: props.childShell ?? null,
          active: props.active ?? false,
        });
  const canStopWorkflow = useAtomValue(
    orchestrationEnvironment.stopWorkflow.permissionAtom(props.environmentId),
  );
  const canInterrupt = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  const [pendingStop, setPendingStop] = useState<{
    readonly targetKey: string;
    readonly phase: "confirming" | "stopping";
  } | null>(null);
  const targetKey = stopTargetKey(props.environmentId, target);
  const busy = targetKey !== null && pendingStop?.targetKey === targetKey;
  const workflow = target?.kind === "workflow";
  if (target === null || targetKey === null || !(workflow ? canStopWorkflow : canInterrupt)) {
    return null;
  }

  const stop = async () => {
    setPendingStop({ targetKey, phase: "confirming" });
    try {
      const label =
        props.subagent?.workflow?.name ??
        (props.subagent !== null
          ? resolveSubagentRowTitle(props.subagent, m)
          : props.childShell?.title?.trim() || m(msg("Subagent")));
      const confirmed = await confirmAction({
        title: workflow ? m(msg("Stop workflow?")) : m(msg("Stop agent?")),
        message: workflow
          ? m(msg`Every running agent in ${{ label }} stops.`)
          : m(msg`Stop ${{ label }}?`),
        actionTitle: m(msg({ context: "verb, confirm button" })`Stop`),
        destructive: true,
      });
      if (!confirmed) return;
      setPendingStop({ targetKey, phase: "stopping" });
      const result =
        target.kind === "workflow"
          ? await runAtomCommand(appAtomRegistry, orchestrationEnvironment.stopWorkflow, {
              environmentId: props.environmentId,
              input: target.input,
            })
          : await runAtomCommand(appAtomRegistry, threadEnvironment.interruptTurn, {
              environmentId: props.environmentId,
              input: target.input,
            });
      if (result._tag === "Failure") {
        void showAlert(
          workflow ? mNow(msg("Could not stop workflow")) : mNow(msg("Could not stop agent")),
          "",
        );
      }
    } finally {
      setPendingStop((current) => (current?.targetKey === targetKey ? null : current));
    }
  };

  return {
    disabled: busy,
    onPress: () => {
      if (!busy) void stop();
    },
  };
}

type AgentTreeContext = {
  readonly environmentId: EnvironmentId;
  readonly reach: ReturnType<typeof useLinkedThreadReach>;
  readonly providerLookup: SubagentProviderLookup;
  readonly parentShell: OrchestrationV2ThreadShell | null;
  readonly shellsById: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>;
  readonly projectsById: ReadonlyMap<ProjectId, OrchestrationProjectShell>;
  readonly onOpen: (target: SubagentThreadTarget, title: string) => void;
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
  readonly tree: AgentTreeContext;
}) {
  if (props.row.stopTarget !== null) {
    return <StoppableAgentRow {...props} />;
  }
  return <AgentRowBody {...props} stop={null} />;
}

interface AgentsListContextValue {
  readonly tree: AgentTreeContext;
  readonly workflowMemberDescendants: ReadonlyMap<
    ThreadId,
    ReadonlyArray<ThreadSubagentOverviewRow>
  >;
  readonly selectedPhaseByWorkflow: Readonly<Record<string, string | null>>;
  readonly onSelectPhase: (workflowKey: string, phase: string | null) => void;
  readonly onShowEarlier: () => void;
}

const AgentsListContext = createContext<AgentsListContextValue | null>(null);

function useAgentsListContext(): AgentsListContextValue {
  const ctx = useContext(AgentsListContext);
  if (ctx === null) throw new Error("Agents list cells render inside AgentsListContext");
  return ctx;
}

function AgentListRowCell(props: { readonly data: AgentListItemData }) {
  const theme = useTheme();
  const { tree } = useAgentsListContext();
  const { data } = props;
  return (
    <View layout={data.gapBefore ? { marginTop: 16 } : undefined}>
      <View
        layout={{ overflow: "hidden" }}
        style={{
          background: theme.groupedCard,
          cornerRadius: data.firstInCard || data.lastInCard ? 24 : 0,
          maskedCorners: cardCorners(data.firstInCard, data.lastInCard),
        }}
      >
        {data.topDivider ? (
          <View layout={{ height: 1 }} style={{ background: theme.separator }} />
        ) : null}
        <View>
          {data.trunkLines.map((trunk) => (
            <View
              key={trunk.level}
              layout={{
                position: "absolute",
                top: 0,
                bottom: 0,
                left: treeIndentOf(trunk.level - 1) + TREE_LINE_X,
                width: TREE_STROKE,
              }}
              style={{ background: trunk.active ? theme.workingHalo : theme.dotSeparator }}
            />
          ))}
          <AgentRow
            row={data.row}
            level={data.level}
            branch={data.branch}
            stem={data.stem}
            tree={tree}
          />
        </View>
      </View>
    </View>
  );
}

function WorkflowListRowCell(props: { readonly data: WorkflowListItemData }) {
  const ctx = useAgentsListContext();
  const { data } = props;
  return (
    <View layout={data.gapBefore ? { marginTop: 16 } : undefined}>
      <ThreadWorkflowGroup
        key={data.key}
        environmentId={ctx.tree.environmentId}
        subagent={data.subagent}
        group={data.group}
        providerLookup={ctx.tree.providerLookup}
        selectedPhase={ctx.selectedPhaseByWorkflow[data.key] ?? null}
        onSelectPhase={(phase) => ctx.onSelectPhase(data.key, phase)}
        memberDescendants={ctx.workflowMemberDescendants}
        renderDescendants={(rows) => (
          <AgentBranches nodes={nestAgentRows(rows)} level={1} tree={ctx.tree} />
        )}
        onOpen={(childThreadId: ThreadId, title: string) =>
          ctx.tree.onOpen({ environmentId: ctx.tree.environmentId, threadId: childThreadId }, title)
        }
      />
    </View>
  );
}

function ShowEarlierListRowCell(props: { readonly data: ShowEarlierListItemData }) {
  const theme = useTheme();
  const m = useMessages();
  const { onShowEarlier } = useAgentsListContext();
  const { count } = props.data;
  const label = m(
    msg`${plural(
      { count },
      {
        one: part`Show ${{ count }} earlier agent`,
        other: part`Show ${{ count }} earlier agents`,
      },
    )}`,
  );
  return (
    <View layout={props.data.gapBefore ? { marginTop: 16 } : undefined}>
      <Pressable
        onPress={onShowEarlier}
        layout={{
          minHeight: 44,
          alignItems: "center",
          justifyContent: "center",
          paddingLeft: 16,
          paddingRight: 16,
        }}
        style={{ background: theme.groupedCard, cornerRadius: 24 }}
      >
        <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
          {label}
        </Text>
      </Pressable>
    </View>
  );
}

function EmptyListRowCell(props: { readonly data: EmptyListItemData }) {
  const theme = useTheme();
  return (
    <Text fontSize={14} color={theme.muted} textAlign="center" layout={{ paddingTop: 24 }}>
      {props.data.message}
    </Text>
  );
}

const agentsListRenderers: ListRenderers<AgentsListRows> = {
  agent: ({ item }) => <AgentListRowCell data={item.data} />,
  workflow: ({ item }) => <WorkflowListRowCell data={item.data} />,
  showEarlier: ({ item }) => <ShowEarlierListRowCell data={item.data} />,
  empty: ({ item }) => <EmptyListRowCell data={item.data} />,
};

function StoppableAgentRow(props: {
  readonly row: ThreadSubagentOverviewRow;
  readonly level: number;
  readonly branch: TreeRowProps["branch"];
  readonly stem: TreeRowProps["stem"];
  readonly tree: AgentTreeContext;
}) {
  const { row, tree } = props;
  const stop = useTargetKeyedSubagentStop({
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
  readonly tree: AgentTreeContext;
  readonly stop: TreeRowStop | null;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { row, tree } = props;
  const { environmentId, reach } = tree;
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
      ? subagentThreadTarget(row.subagent, environmentId, reach.ownConnection, reach.isLinked)
      : row.childThreadId !== null
        ? { environmentId, threadId: row.childThreadId }
        : null;
  const presentation = resolveSubagentRowPresentation(displaySubagent, target !== null, m);

  return (
    <TreeRow
      level={props.level}
      branch={props.branch}
      stem={props.stem}
      leading={<SubagentStatusDot tone={presentation.tone} />}
      title={presentation.title}
      meta={
        <>
          <MetaText medium color={toneColor(theme, presentation.tone)}>
            {presentation.statusLabel}
          </MetaText>
          <MetaElapsed
            timing={{
              status: row.status,
              startedAt: row.startedAt === null ? null : DateTime.formatIso(row.startedAt),
              completedAt: row.completedAt === null ? null : DateTime.formatIso(row.completedAt),
            }}
          />
          {presentation.runsOn === null ? null : (
            <>
              <MetaSeparator />
              <MetaText shrink>{m(msg`on ${{ label: presentation.runsOn }}`)}</MetaText>
            </>
          )}
          <MetaSeparator />
          <SubagentMetadataSegments
            environmentId={environmentId}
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
            fontSize={13}
            color={presentation.tone === "failed" ? theme.closed : theme.muted}
            numberOfLines={3}
          >
            {presentation.detail}
          </Text>
        ) : null
      }
      onPress={target === null ? undefined : () => tree.onOpen(target, presentation.title)}
      stop={props.stop}
    />
  );
}

/** apps/mobile's ThreadAgentsSheet: all subagents across turns as a connected tree, with Stop. */
export interface ThreadAgentsInspectorProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}

export function ThreadAgentsScreen(props?: { readonly inspector?: ThreadAgentsInspectorProps }) {
  const theme = useTheme();
  const m = useMessages();
  const safeInsets = useSafeArea("left", "right");
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const routeParams = useRoute().params as DetailRoutes["ThreadAgents"];
  const inspector = props?.inspector;
  const inspectorPane = useInspectorPane();
  const openInspectorPreview = useThreadInspectorPreviewOpener();
  const environmentId = inspector?.environmentId ?? routeParams.environmentId;
  const threadId = inspector?.threadId ?? routeParams.threadId;
  const [threadRef] = useState<ScopedThreadRef>(() => ({
    environmentId,
    threadId,
  }));
  const [earlierLimit, setEarlierLimit] = useState(0);
  const [selectedPhaseByWorkflow, setSelectedPhaseByWorkflow] = useState<
    Readonly<Record<string, string | null>>
  >({});

  useMountThreadFamily(threadRef, "sheet");

  const subagentsSource = useAtomValue(environmentThreadDetails.subagentsSourceAtom(threadRef));
  const descendantShells = useAtomValue(environmentThreadShells.descendantSubagentsAtom(threadRef));
  const parentShell =
    useAtomValue(environmentThreadShells.quietThreadShellAtom(threadRef))?.source ?? null;
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(threadRef.environmentId));
  const envProjects = useAtomValue(
    environmentProjects.environmentProjectsAtom(threadRef.environmentId),
  );

  const providerLookup = useMemo(() => buildSubagentProviderLookup(serverConfig), [serverConfig]);
  const projectsById = useMemo(() => {
    const map = new Map<ProjectId, OrchestrationProjectShell>();
    for (const project of envProjects) {
      map.set(project.id, project);
    }
    return map;
  }, [envProjects]);
  const shellsById = useMemo(() => {
    const map = new Map<ThreadId, OrchestrationV2ThreadShell>();
    if (parentShell !== null) map.set(parentShell.id, parentShell);
    for (const shell of descendantShells) {
      map.set(shell.id, shell);
    }
    return map;
  }, [descendantShells, parentShell]);

  const overview = useMemo(
    () =>
      deriveThreadSubagentsOverviewCached({
        currentThreadId: threadRef.threadId,
        projection: subagentsSource,
        shells: descendantShells,
        includeEarlier: earlierLimit > 0,
        ...(earlierLimit > 0 ? { earlierLimit } : {}),
        resolve: m,
      }),
    [descendantShells, earlierLimit, m, subagentsSource, threadRef.threadId],
  );
  const reachSubagents = useMemo(
    () => [
      ...overview.rows.flatMap((row) => (row.subagent === null ? [] : [row.subagent])),
      ...[...overview.workflowMemberDescendants.values()].flatMap((descendants) =>
        descendants.flatMap((row) => (row.subagent === null ? [] : [row.subagent])),
      ),
    ],
    [overview.rows, overview.workflowMemberDescendants],
  );
  const reach = useLinkedThreadReach(threadRef.environmentId, reachSubagents);

  const open = useCallback(
    (target: SubagentThreadTarget, title: string) => {
      if (target.linked !== undefined) {
        if (openInspectorPreview !== null) {
          openInspectorPreview({
            type: "linkedThread",
            viaEnvironmentId: target.linked.viaEnvironmentId,
            environmentId: target.environmentId,
            threadId: target.threadId,
            label: target.linked.label,
            title,
            fromAgents: true,
          });
          return;
        }
        const linkedParams = {
          viaEnvironmentId: target.linked.viaEnvironmentId,
          environmentId: target.environmentId,
          threadId: target.threadId,
          label: target.linked.label,
          title,
        };
        if (inspector !== undefined && inspectorPane?.presentedInSheet) {
          inspectorPane.closeAndRun(() => navigation.push("LinkedThread", linkedParams));
          return;
        }
        navigation.push("LinkedThread", linkedParams);
        return;
      }
      if (openInspectorPreview !== null) {
        openInspectorPreview({
          type: "thread",
          environmentId: target.environmentId,
          threadId: target.threadId,
          title,
          fromAgents: true,
        });
        return;
      }
      const threadParams = {
        environmentId: target.environmentId,
        threadId: target.threadId,
        title,
        subtitle: "",
      };
      if (inspector !== undefined && inspectorPane?.presentedInSheet) {
        inspectorPane.closeAndRun(() => navigation.push("Thread", threadParams));
        return;
      }
      if (inspector === undefined) {
        // Replace the ThreadAgents formSheet so the child thread opens on the main stack, not inside the sheet.
        navigation.replace("Thread", threadParams);
        return;
      }
      navigation.push("Thread", threadParams);
    },
    [inspector, inspectorPane, navigation, openInspectorPreview],
  );

  const onSelectPhase = useCallback((workflowKey: string, phase: string | null) => {
    setSelectedPhaseByWorkflow((current) => ({ ...current, [workflowKey]: phase }));
  }, []);

  const onShowEarlier = useCallback(() => {
    setEarlierLimit((current) => current + EARLIER_AGENTS_PAGE_SIZE);
  }, []);

  const tree: AgentTreeContext = {
    environmentId: threadRef.environmentId,
    reach,
    providerLookup,
    parentShell,
    shellsById,
    projectsById,
    onOpen: open,
  };
  const listContext: AgentsListContextValue = {
    tree,
    workflowMemberDescendants: overview.workflowMemberDescendants,
    selectedPhaseByWorkflow,
    onSelectPhase,
    onShowEarlier,
  };
  const [dataSource] = useState(
    () =>
      new ListDataSource<AgentsListRows>({
        isContentEqualByType: {
          agent: sameAgentRow,
          workflow: sameWorkflowRow,
          showEarlier: sameShowEarlierRow,
          empty: sameEmptyRow,
        },
      }),
  );
  const emptyMessage = m(msg("No agents yet"));
  const listItems = useMemo(
    () => flattenOverviewToListItems(overview.rows, overview.remainingEarlierCount, emptyMessage),
    [emptyMessage, overview.remainingEarlierCount, overview.rows],
  );
  // The native List owns its rows outside React, so push each flattened snapshot into it.
  useEffect(() => {
    dataSource.replaceData(listItems);
  }, [dataSource, listItems]);
  const running = Math.max(overview.liveCount, parentShell?.runningSubagentCount ?? 0);

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        title={{
          text: m(msg("Agents")),
          ...(running > 0
            ? {
                subtitle: m(
                  msg`${plural({ count: running }, { one: part`${{ count: running }} running`, other: part`${{ count: running }} running` })}`,
                ),
              }
            : {}),
        }}
      />
      <AgentsListContext.Provider value={listContext}>
        <List
          dataSource={dataSource}
          renderers={agentsListRenderers}
          estimatedItemSize={76}
          contentPadding={{
            left: safeInsets.left + 20,
            right: safeInsets.right + 20,
            top: 8,
            bottom: 24,
          }}
          layout={{ flex: 1 }}
        />
      </AgentsListContext.Provider>
    </View>
  );
}

/**
 * apps/mobile's floating status pills above the composer: active thread-wide agents (or settled
 * turn ratio "2/3", opening the agents screen) beside the queue.
 */
export function ThreadStatusPills(props: {
  readonly threadRef: ScopedThreadRef;
  readonly queuedCount: number;
  readonly onOpenAgents?: (() => void) | undefined;
}) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const subagentsSource = useAtomValue(
    environmentThreadDetails.subagentsSourceAtom(props.threadRef),
  );
  const descendantShells = useAtomValue(
    environmentThreadShells.descendantSubagentsAtom(props.threadRef),
  );
  const runningSubagentCount = useAtomValue(
    environmentThreadShells.quietThreadShellAtom(props.threadRef),
    selectRunningSubagentCount,
  );
  const turn = useAtomValue(environmentThreadDetails.turnSubagentsAtom(props.threadRef));
  const overview = useMemo(
    () =>
      deriveThreadSubagentsOverviewCached({
        currentThreadId: props.threadRef.threadId,
        projection: subagentsSource,
        shells: descendantShells,
        includeEarlier: false,
        resolve: m,
      }),
    [descendantShells, m, props.threadRef.threadId, subagentsSource],
  );
  const agents = resolveThreadSubagentsPillSegment(
    {
      overview,
      turn,
      runningSubagentCount,
      compact: props.queuedCount > 0,
    },
    m,
  );
  if (agents === null) return <QueuedPill target={props.threadRef} count={props.queuedCount} />;
  return (
    <View layout={{ flexDirection: "row", justifyContent: "center", gap: 8 }}>
      <Pressable
        onPress={() =>
          props.onOpenAgents !== undefined
            ? props.onOpenAgents()
            : navigation.push("ThreadAgents", props.threadRef)
        }
      >
        <GlassSurface
          cornerRadius={22}
          interactive
          layout={{
            height: 44,
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            paddingLeft: 12,
            paddingRight: 12,
          }}
        >
          {agents.active ? (
            <SubagentStatusDot tone="working" />
          ) : (
            <Icon name="person.2" size={13} color={theme.foreground} />
          )}
          <Text fontSize={12} fontWeight="medium" color={theme.foreground}>
            {agents.label}
          </Text>
        </GlassSurface>
      </Pressable>
      <QueuedPill target={props.threadRef} count={props.queuedCount} />
    </View>
  );
}

/** Inline workflow cards rendered in the thread above the composer when workflows are active in the turn. */
export function ThreadInlineWorkflowCards(props: { readonly threadRef: ScopedThreadRef }) {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const openInspectorPreview = useThreadInspectorPreviewOpener();
  const turn = useAtomValue(environmentThreadDetails.turnSubagentsAtom(props.threadRef));
  const subagents = turn?.subagents ?? [];
  const workflowEntries = useMemo(() => {
    const groups = new Map(
      deriveWorkflowGroups(projectedSubagentsToRuntime(subagents), m).map((group) => [
        group.workflow.id,
        group,
      ]),
    );
    return subagents.flatMap((subagent) => {
      const group = groups.get(subagent.id);
      return group === undefined ? [] : [{ subagent, group }];
    });
  }, [m, subagents]);

  if (workflowEntries.length === 0) return null;
  return (
    <View layout={{ paddingLeft: 12, paddingRight: 12 }}>
      {workflowEntries.map(({ subagent, group }) => (
        <ThreadWorkflowGroup
          key={subagent.id}
          environmentId={props.threadRef.environmentId}
          subagent={subagent}
          group={group}
          onOpen={(childThreadId: ThreadId, title: string) => {
            if (openInspectorPreview !== null) {
              openInspectorPreview({
                type: "thread",
                environmentId: props.threadRef.environmentId,
                threadId: childThreadId,
                title,
              });
              return;
            }
            navigation.push("Thread", {
              environmentId: props.threadRef.environmentId,
              threadId: childThreadId,
              title,
              subtitle: "",
            });
          }}
        />
      ))}
    </View>
  );
}
