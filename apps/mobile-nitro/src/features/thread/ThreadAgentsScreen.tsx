import {
  deriveThreadLoadedTools,
  threadToolSections,
} from "@t3tools/client-runtime/state/thread-loaded-tools";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import { useAtomMount, useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import { atomCommandFailureMessage } from "@t3tools/client-runtime/state/runtime";
import {
  captainRequestsByThread,
  captainRequestText,
  captainRowThreadKey,
  captainRowRemoval,
  captainCounts,
  captainCountsText,
  captainThreadModel,
  orderCaptainRows,
  pickCaptainRequest,
  sharedCaptainModel,
  type CaptainRequest,
} from "@t3tools/client-runtime/state/captain";
import { scopeThreadShell, type EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { SubagentWorkflowGroup } from "@t3tools/client-runtime/state/subagentRuntime";
import {
  deriveThreadSubagentsOverview,
  partitionProjectionSubagents,
  hasAnyThreadSubagents,
  type SubagentThreadTarget,
  subagentThreadTarget,
  type ThreadSubagentOverviewRow,
} from "@t3tools/client-runtime/state/thread-subagents";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import type {
  OrchestrationV2Subagent,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg, part, plural } from "gt-i18n";
import { useMemo, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useInspectorPane } from "../../navigation/splitView.ts";
import type { DetailRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { peerLinkEnvironment } from "../../state/peerLinks.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import {
  captainRequestsAtom,
  captainRequestThreadsAtom,
  environmentProjects,
  environmentThreadDetails,
  environmentThreadShells,
  threadFamilies,
} from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import {
  TreeBranch,
  TreeCard,
  TreeRow,
  type TreeRowProps,
  type TreeRowStop,
} from "../../ui/TreeRow.tsx";
import { prColor } from "../home/ThreadListRow.tsx";
import { threadPrBadge } from "../home/threadPrBadge.ts";
import { moveThreadToCaptain } from "./threadCaptainActions.ts";
import { confirmDeleteThread } from "../home/threadListActions.ts";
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
import { resolveSubagentRowPresentation } from "./threadAgentsPresentation.ts";
import { useThreadInspectorPreviewOpener } from "./threadInspectorContext.ts";
import { ThreadWorkflowGroup } from "./ThreadWorkflowGroup.tsx";
import { useSubagentStop } from "./useSubagentStop.ts";

type Subagent = OrchestrationV2Subagent;

const NO_LINK_NAMES = Atom.make(AsyncResult.initial<{ readonly links: [] }>());
const EMPTY_SUBAGENTS_SOURCE_ATOM = Atom.make<Pick<
  OrchestrationV2ThreadProjection,
  "runs" | "subagents"
> | null>(null);
const EMPTY_DESCENDANT_SUBAGENTS_ATOM = Atom.make<ReadonlyArray<OrchestrationV2ThreadShell>>([]);
const EMPTY_THREAD_SHELL_ATOM = Atom.make<EnvironmentThreadShell | null>(null);
const NO_REQUEST_THREADS_ATOM = Atom.make<ReadonlyArray<EnvironmentThreadShell>>([]);
const NO_CAPTAIN_REQUESTS_ATOM = Atom.make<ReadonlyArray<CaptainRequest>>([]);
const NO_EXCLUDED_CHILDREN = Atom.make(null);
const NO_FAMILY_MOUNT_ATOM = Atom.make(null);
const NO_PRESENTATIONS_ATOM: typeof environmentPresentations.presentationsAtom = Atom.make(
  new Map(),
);

function selectHasRunningSubagents(shell: EnvironmentThreadShell | null): boolean {
  return (shell?.runningSubagentCount ?? 0) > 0;
}

function useMountThreadFamily(threadRef: ScopedThreadRef | null, scope: "badge" | "sheet"): void {
  useAtomMount(
    threadRef === null
      ? NO_FAMILY_MOUNT_ATOM
      : threadFamilies.mountAtom(threadRef.environmentId, threadRef.threadId, scope),
  );
}

export function useThreadHasSubagents(threadRef: ScopedThreadRef | null): boolean {
  useMountThreadFamily(threadRef, "badge");
  const excludedChildIds = useAtomValue(
    threadRef === null
      ? NO_EXCLUDED_CHILDREN
      : environmentThreadShells.excludedSubagentIdsAtom(threadRef),
  );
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
      excludedChildIds,
    });
  }, [descendantShells, excludedChildIds, hasRunningSubagent, subagentsSource, threadRef]);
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

const SECTION_GAP = 16;

type AgentNode = {
  readonly row: ThreadSubagentOverviewRow;
  readonly children: AgentNode[];
};

type AgentSection =
  | {
      readonly kind: "workflow";
      readonly node: AgentNode;
      readonly group: SubagentWorkflowGroup;
      readonly subagent: Subagent;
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

/** Consecutive standalone agents share a card; each workflow is a card of its own. */
function agentSections(rows: ReadonlyArray<ThreadSubagentOverviewRow>): AgentSection[] {
  const sections: AgentSection[] = [];
  const addAgent = (node: AgentNode) => {
    const last = sections.at(-1);
    if (last?.kind === "agents") last.nodes.push(node);
    else sections.push({ kind: "agents", nodes: [node] });
  };
  for (const node of nestAgentRows(rows)) {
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
    node.children.forEach(addAgent);
  }
  return sections;
}

type AgentTreeContext = {
  readonly environmentId: EnvironmentId;
  readonly reach: ReturnType<typeof useLinkedThreadReach>;
  readonly providerLookup: SubagentProviderLookup;
  readonly parentShell: OrchestrationV2ThreadShell | null;
  readonly shellsById: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>;
  readonly projectsById: ReadonlyMap<ProjectId, OrchestrationProjectShell>;
  /** What a captain's threads need from the user. */
  readonly requestByThread: ReadonlyMap<string, CaptainRequest>;
  readonly canMoveThreads: boolean;
  readonly modelNamedOnce: boolean;
  readonly onOpen: (target: SubagentThreadTarget, title: string) => void;
  readonly onShowRequest: (request: CaptainRequest) => void;
  readonly onOpenPullRequest: (
    pr: NonNullable<ReturnType<typeof threadPrBadge>>,
    projectId: ProjectId,
  ) => void;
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

function StoppableAgentRow(props: {
  readonly row: ThreadSubagentOverviewRow;
  readonly level: number;
  readonly branch: TreeRowProps["branch"];
  readonly stem: TreeRowProps["stem"];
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
  readonly tree: AgentTreeContext;
  readonly stop: TreeRowStop | null;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { row, tree } = props;
  const { environmentId, reach } = tree;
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
      ? subagentThreadTarget(row.subagent, environmentId, reach.ownConnection, reach.isLinked)
      : row.childThreadId !== null
        ? { environmentId, threadId: row.childThreadId }
        : null;
  const captain = tree.parentShell?.captain ? tree.parentShell : null;
  const captainRef = captain === null ? null : { environmentId, threadId: captain.id };
  const removable =
    tree.canMoveThreads && captainRef !== null ? captainRowRemoval(row, captainRef) : null;
  const request = tree.requestByThread.get(captainRowThreadKey(row, environmentId) ?? "");
  const pr =
    tree.parentShell?.captain && row.childShell !== null
      ? threadPrBadge({ environmentId, pullRequests: row.childShell.pullRequests ?? [] })
      : null;
  const own = resolveSubagentRowPresentation(displaySubagent, target !== null, m);
  const presentation =
    request === undefined
      ? tree.parentShell?.captain && own.tone !== "failed"
        ? // The user follows a captain's threads by their state; the captain reads their words.
          { ...own, detail: null }
        : own
      : {
          ...own,
          tone: "needsYou" as const,
          statusLabel: m(msg({ context: "agent status" })`Needs you`),
          detail: captainRequestText(request, m),
        };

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
            environmentId={environmentId}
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
          {tree.modelNamedOnce ? null : <MetaSeparator />}
          <SubagentMetadataSegments
            environmentId={environmentId}
            subagent={displaySubagent}
            hoisted={{
              providerLookup: tree.providerLookup,
              parentShell: tree.shellsById.get(row.parentThreadId) ?? tree.parentShell,
              childShell: row.childShell,
              projectsById: tree.projectsById,
              modelNamedOnce: tree.modelNamedOnce,
            }}
          />
        </>
      }
      footer={
        presentation.detail || pr !== null ? (
          <View layout={{ gap: 4 }}>
            {presentation.detail ? (
              <Text
                fontSize={13}
                color={presentation.tone === "failed" ? theme.closed : theme.muted}
                numberOfLines={3}
              >
                {presentation.detail}
              </Text>
            ) : null}
            {pr === null || row.childShell === null ? null : (
              <Pressable
                onPress={() => tree.onOpenPullRequest(pr, row.childShell!.projectId)}
                layout={{
                  alignSelf: "flex-start",
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 4,
                }}
              >
                <Icon name={pr.icon} size={12} color={prColor(theme, pr)} />
                <Text fontSize={13} color={prColor(theme, pr)}>
                  {`#${pr.number}`}
                </Text>
              </Pressable>
            )}
          </View>
        ) : null
      }
      onPress={
        request !== undefined
          ? () => tree.onShowRequest(request)
          : target === null
            ? undefined
            : () => tree.onOpen(target, presentation.title)
      }
      stop={props.stop}
      menuActions={[
        ...(removable === null
          ? []
          : [
              {
                id: "remove-from-captain",
                title: m(msg("Remove from captain")),
                systemImage: "square.stack.3d.up",
                onPress: () => void moveThreadToCaptain(removable, { from: captainRef! }),
              },
            ]),
        ...(childShell === null || row.subtreeActive
          ? []
          : [
              {
                id: "delete",
                title: m(msg({ context: "verb, thread action" })`Delete`),
                systemImage: "trash",
                destructive: true,
                onPress: () =>
                  void confirmDeleteThread(scopeThreadShell(environmentId, childShell)),
              },
            ]),
      ]}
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

  useMountThreadFamily(threadRef, "sheet");
  const excludedChildIds = useAtomValue(environmentThreadShells.excludedSubagentIdsAtom(threadRef));

  const subagentsSource = useAtomValue(environmentThreadDetails.subagentsSourceAtom(threadRef));
  const descendantShells = useAtomValue(environmentThreadShells.descendantSubagentsAtom(threadRef));
  const parent = useAtomValue(environmentThreadShells.quietThreadShellAtom(threadRef));
  const parentShell = parent?.source ?? null;
  const isCaptain = parent?.captain != null;
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(threadRef.environmentId));
  const allProjects = useAtomValue(environmentProjects.projectsAtom);

  const providerLookup = useMemo(() => buildSubagentProviderLookup(serverConfig), [serverConfig]);
  const toolsAtom = serverEnvironment.toolsList({
    environmentId: threadRef.environmentId,
    input: { threadId: threadRef.threadId },
  });
  const toolsResult = useAtomValue(toolsAtom);
  const refreshTools = useAtomRefresh(toolsAtom);
  const toolsError =
    toolsResult._tag === "Failure" ? atomCommandFailureMessage(toolsResult, m) : null;
  const toolsLoading = AsyncResult.isInitial(toolsResult);
  const tools = deriveThreadLoadedTools(
    AsyncResult.getOrElse(toolsResult, () => null),
    parentShell?.providerInstanceId ?? null,
    partitionProjectionSubagents(subagentsSource).eligible,
  );
  const toolSections = threadToolSections(
    tools,
    (id) => {
      const provider = providerLookup.get(id);
      return provider ? resolveProviderInstanceDisplayName(provider) : id;
    },
    { skills: m(msg("Skills")), mcp: m(msg("MCP servers")) },
  );
  const [expandedTool, setExpandedTool] = useState<string | null>(null);
  const projectsById = useMemo(() => {
    const map = new Map<ProjectId, OrchestrationProjectShell>();
    for (const project of allProjects) {
      if (project.environmentId === threadRef.environmentId) {
        map.set(project.id, project);
      }
    }
    return map;
  }, [allProjects, threadRef.environmentId]);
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
      deriveThreadSubagentsOverview({
        currentThreadId: threadRef.threadId,
        projection: subagentsSource,
        shells: descendantShells,
        excludedChildIds,
        resolve: m,
      }),
    [descendantShells, excludedChildIds, m, subagentsSource, threadRef.threadId],
  );
  const requests = useAtomValue(
    isCaptain ? captainRequestsAtom(threadRef) : NO_CAPTAIN_REQUESTS_ATOM,
  );
  const requestThreads = useAtomValue(
    isCaptain ? captainRequestThreadsAtom(threadRef) : NO_REQUEST_THREADS_ATOM,
  );
  const requestByThread = useMemo(() => captainRequestsByThread(requests), [requests]);
  const sections = useMemo(
    () =>
      agentSections(
        isCaptain
          ? orderCaptainRows(overview.rows, requestThreads, threadRef.environmentId)
          : overview.rows,
      ),
    [isCaptain, overview.rows, requestThreads, threadRef.environmentId],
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
  const [selectedPhaseByWorkflow, setSelectedPhaseByWorkflow] = useState<
    Readonly<Record<string, string | null>>
  >({});

  const open = (target: SubagentThreadTarget, title: string) => {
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
  };

  const canMoveThreads = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const sharedModel = isCaptain
    ? sharedCaptainModel(
        overview.rows.map((row) =>
          captainThreadModel(
            row,
            (remote) => (remote === undefined ? [...providerLookup.values()] : undefined),
            m,
          ),
        ),
      )
    : null;
  const tree: AgentTreeContext = {
    environmentId: threadRef.environmentId,
    reach,
    providerLookup,
    parentShell,
    shellsById,
    projectsById,
    requestByThread,
    canMoveThreads,
    modelNamedOnce: sharedModel !== null,
    onOpen: open,
    onOpenPullRequest: (pr, projectId) => {
      const target = {
        environmentId,
        projectId,
        host: pr.host,
        repository: pr.repository,
        number: pr.number,
        title: pr.title,
      };
      if (inspector === undefined) navigation.replace("PullRequest", target);
      else if (inspectorPane?.presentedInSheet) {
        inspectorPane.closeAndRun(() => navigation.push("PullRequest", target));
      } else navigation.push("PullRequest", target);
    },
    onShowRequest: (request) => {
      pickCaptainRequest(appAtomRegistry, threadRef, request.key);
      if (inspector === undefined) navigation.goBack();
      else if (inspectorPane?.presentedInSheet) inspectorPane.closeAndRun(() => {});
    },
  };
  const running = overview.liveCount;
  const subtitle =
    parent?.captain != null
      ? [captainCountsText(captainCounts(parent, requestThreads), m), sharedModel?.label]
          .filter((text) => text != null)
          .join(" · ") || null
      : running > 0
        ? m(
            msg`${plural({ count: running }, { one: part`${{ count: running }} running`, other: part`${{ count: running }} running` })}`,
          )
        : null;

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        actions={{
          items: [{ id: "inspector-close", title: m(msg("Close")), systemImage: "xmark" }],
          onSelect: () => navigation.goBack(),
        }}
        title={{
          text: isCaptain ? m(msg("Threads")) : m(msg("Agents")),
          ...(subtitle === null ? {} : { subtitle }),
        }}
      />
      {/* A thread keeps every agent it ever started. Each top-level agent is a List cell of its
        own, so only the ones on screen are mounted; a card's cells join into one card. */}
      <ScrollPage lazy paddingHorizontal={20} paddingTop={8} paddingBottom={24}>
        {sections.length === 0 &&
        toolSections.length === 0 &&
        !toolsLoading &&
        toolsError === null ? (
          <Text
            key="empty"
            fontSize={14}
            color={theme.muted}
            textAlign="center"
            layout={{ paddingTop: 24 }}
          >
            {isCaptain ? m(msg("No threads yet")) : m(msg("No agents yet"))}
          </Text>
        ) : (
          sections.flatMap((section, sectionIndex) => {
            const sectionGap = sectionIndex === sections.length - 1 ? 0 : SECTION_GAP;
            if (section.kind === "workflow") {
              const workflowKey = section.node.row.key;
              return (
                <View key={workflowKey} layout={{ paddingBottom: sectionGap }}>
                  <ThreadWorkflowGroup
                    environmentId={threadRef.environmentId}
                    subagent={section.subagent}
                    group={section.group}
                    selectedPhase={selectedPhaseByWorkflow[workflowKey] ?? null}
                    onSelectPhase={(phase) =>
                      setSelectedPhaseByWorkflow((current) => ({
                        ...current,
                        [workflowKey]: phase,
                      }))
                    }
                    memberDescendants={overview.workflowMemberDescendants}
                    renderDescendants={(rows) => (
                      <AgentBranches nodes={nestAgentRows(rows)} level={1} tree={tree} />
                    )}
                    onOpen={(childThreadId: ThreadId, title: string) =>
                      open(
                        { environmentId: threadRef.environmentId, threadId: childThreadId },
                        title,
                      )
                    }
                  />
                </View>
              );
            }
            return section.nodes.map((node, index) => {
              const last = index === section.nodes.length - 1;
              return (
                <View key={node.row.key} layout={{ paddingBottom: last ? sectionGap : 0 }}>
                  <TreeCard joinsAbove={index > 0} joinsBelow={!last}>
                    {index === 0 ? null : (
                      <View layout={{ height: 1 }} style={{ background: theme.separator }} />
                    )}
                    <AgentSubtree node={node} level={0} branch={null} tree={tree} />
                  </TreeCard>
                </View>
              );
            });
          })
        )}
        {toolsLoading ? (
          <Text
            key="tools-loading"
            fontSize={14}
            color={theme.muted}
            textAlign="center"
            layout={{ paddingTop: 24 }}
          >
            {m(msg("Loading…"))}
          </Text>
        ) : null}
        {toolsError !== null ? (
          <View
            key="tools-error"
            layout={{
              flexDirection: "row",
              alignItems: "center",
              gap: 12,
              paddingTop: SECTION_GAP,
            }}
          >
            <Text layout={{ flex: 1 }} fontSize={14} color={theme.muted} numberOfLines={0}>
              {toolsError}
            </Text>
            <Button
              label={m(msg("Retry"))}
              compact
              disabled={toolsResult.waiting}
              onPress={refreshTools}
            />
          </View>
        ) : null}
        {toolSections.map(({ key, title, rows }) => (
          <View key={key} layout={{ paddingTop: SECTION_GAP }}>
            <TreeCard>
              <Pressable
                layout={{ flexDirection: "row", alignItems: "center", padding: 16, gap: 8 }}
                onPress={() => setExpandedTool(expandedTool === key ? null : key)}
              >
                <Text
                  layout={{ flex: 1 }}
                  fontSize={16}
                  fontWeight="medium"
                  color={theme.foreground}
                >
                  {title}
                </Text>
                <Text fontSize={14} color={theme.muted}>
                  {String(rows.length)}
                </Text>
                <Icon
                  name={expandedTool === key ? "chevron.up" : "chevron.down"}
                  size={14}
                  color={theme.muted}
                />
              </Pressable>
              {expandedTool === key
                ? rows.map(({ name, detail }) => (
                    <View key={name} layout={{ paddingHorizontal: 16, paddingBottom: 12, gap: 2 }}>
                      <Text fontSize={15} color={theme.foreground}>
                        {name}
                      </Text>
                      {detail ? (
                        <Text fontSize={13} color={theme.muted}>
                          {detail}
                        </Text>
                      ) : null}
                    </View>
                  ))
                : null}
            </TreeCard>
          </View>
        ))}
      </ScrollPage>
    </View>
  );
}
