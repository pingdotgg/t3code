import { useAtomMount, useAtomValue } from "@effect/atom-react";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import {
  captainRequestsByThread,
  captainRequestText,
  captainRowThreadKey,
  canRemoveFromCaptain,
  captainCounts,
  captainCountsText,
  captainThreadModel,
  orderCaptainRows,
  pickCaptainRequest,
  sharedCaptainModel,
  type CaptainRequest,
} from "@t3tools/client-runtime/state/captain";
import { scopeThreadShell, type EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  deriveWorkflowGroups,
  isActiveSubagentStatus,
  projectedSubagentsToRuntime,
  type SubagentWorkflowGroup,
} from "@t3tools/client-runtime/state/subagentRuntime";
import {
  deriveThreadSubagentsOverview,
  deriveThreadTurnSubagents,
  hasAnyThreadSubagents,
  resolveSubagentPillSegment,
  type SubagentThreadTarget,
  subagentThreadTarget,
  type ThreadSubagentOverviewRow,
  type ThreadTurnSubagents,
} from "@t3tools/client-runtime/state/thread-subagents";
import { threadFamilyRead } from "@t3tools/client-runtime/state/threads";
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
import { GlassSurface } from "../../ui/GlassSurface.tsx";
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
const NO_FAMILY_READ_ATOM = Atom.make(AsyncResult.initial());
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
  const familySettled = useAtomValue(
    threadRef === null
      ? NO_FAMILY_READ_ATOM
      : threadFamilies.familyAtom(threadRef.environmentId, threadRef.threadId),
    (result) => threadFamilyRead(result) === "settled",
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
      childShellsComplete: familySettled,
    });
  }, [descendantShells, familySettled, hasRunningSubagent, subagentsSource, threadRef]);
}

/** This turn's agents, without the archived children the agents screen leaves out. */
function useThreadTurnSubagents(threadRef: ScopedThreadRef): ThreadTurnSubagents | null {
  const familySettled = useAtomValue(
    threadFamilies.familyAtom(threadRef.environmentId, threadRef.threadId),
    (result) => threadFamilyRead(result) === "settled",
  );
  const subagentsSource = useAtomValue(environmentThreadDetails.subagentsSourceAtom(threadRef));
  const descendantShells = useAtomValue(environmentThreadShells.descendantSubagentsAtom(threadRef));
  return useMemo(
    () =>
      subagentsSource === null
        ? null
        : deriveThreadTurnSubagents(subagentsSource, {
            shells: descendantShells,
            childShellsComplete: familySettled,
          }),
    [descendantShells, familySettled, subagentsSource],
  );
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
  const removable =
    tree.canMoveThreads &&
    captain !== null &&
    row.childShell !== null &&
    canRemoveFromCaptain(row.childShell, captain.id)
      ? { threadRef: { environmentId, threadId: row.childShell.id }, captainThreadId: captain.id }
      : null;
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
                onPress: () =>
                  void moveThreadToCaptain(removable.threadRef, {
                    from: removable.captainThreadId,
                  }),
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
  const familyReadState = threadFamilyRead(
    useAtomValue(threadFamilies.familyAtom(threadRef.environmentId, threadRef.threadId)),
  );

  const subagentsSource = useAtomValue(environmentThreadDetails.subagentsSourceAtom(threadRef));
  const descendantShells = useAtomValue(environmentThreadShells.descendantSubagentsAtom(threadRef));
  const parent = useAtomValue(environmentThreadShells.quietThreadShellAtom(threadRef));
  const parentShell = parent?.source ?? null;
  const isCaptain = parent?.captain != null;
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(threadRef.environmentId));
  const allProjects = useAtomValue(environmentProjects.projectsAtom);

  const providerLookup = useMemo(() => buildSubagentProviderLookup(serverConfig), [serverConfig]);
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
        childShellsComplete: familyReadState === "settled",
        resolve: m,
      }),
    [descendantShells, familyReadState, m, subagentsSource, threadRef.threadId],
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
            (remote) =>
              remote === undefined
                ? [...providerLookup.byInstanceId.values()].map(({ provider }) => provider)
                : undefined,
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
        title={{
          text: m(msg("Agents")),
          ...(subtitle === null ? {} : { subtitle }),
        }}
      />
      {/* A thread keeps every agent it ever started. Each top-level agent is a List cell of its
        own, so only the ones on screen are mounted; a card's cells join into one card. */}
      <ScrollPage lazy paddingHorizontal={20} paddingTop={8} paddingBottom={24}>
        {sections.length === 0 ? (
          <Text
            key="empty"
            fontSize={14}
            color={theme.muted}
            textAlign="center"
            layout={{ paddingTop: 24 }}
          >
            {m(msg("No agents yet"))}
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
      </ScrollPage>
    </View>
  );
}

/**
 * apps/mobile's floating status pills above the composer: this turn's agents ("2/3", opening the
 * agents screen) beside the queue.
 */
export function ThreadStatusPills(props: {
  readonly threadRef: ScopedThreadRef;
  readonly queuedCount: number;
  readonly hasSubagents: boolean;
  readonly onOpenAgents?: (() => void) | undefined;
}) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const turn = useThreadTurnSubagents(props.threadRef);
  const agents = props.hasSubagents ? resolveSubagentPillSegment(turn, m) : null;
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
          <Icon name="person.2" size={13} color={theme.foreground} />
          <Text fontSize={12} fontWeight="medium" color={theme.foreground}>
            {agents.label}
          </Text>
        </GlassSurface>
      </Pressable>
      <QueuedPill target={props.threadRef} count={props.queuedCount} />
    </View>
  );
}

/** Cards above the composer for running workflows. The turn also lists finished ones, which would pile up over the chat. */
export function ThreadInlineWorkflowCards(props: { readonly threadRef: ScopedThreadRef }) {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const openInspectorPreview = useThreadInspectorPreviewOpener();
  const turn = useAtomValue(environmentThreadDetails.turnSubagentsAtom(props.threadRef));
  const workflowEntries = useMemo(() => {
    const subagents = (turn?.subagents ?? []).filter(
      (subagent) => subagent.workflow !== undefined && isActiveSubagentStatus(subagent.status),
    );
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
  }, [m, turn]);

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
