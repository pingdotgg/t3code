import { useAtomMount, useAtomValue } from "@effect/atom-react";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { SubagentWorkflowGroup } from "@t3tools/client-runtime/state/subagentRuntime";
import {
  deriveThreadSubagentsOverview,
  hasAnyThreadSubagents,
  type SubagentThreadTarget,
  subagentThreadTarget,
  type ThreadSubagentOverviewRow,
} from "@t3tools/client-runtime/state/thread-subagents";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import type {
  EnvironmentId,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadShell,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useMemo, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useInspectorPane } from "../../navigation/splitView.ts";
import type { DetailRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { useDeviceSupportEnabled, useThreadDevicePreviewCount } from "../../state/device.ts";
import { useServerBrowserEnabled, useThreadServerBrowserTabCount } from "../../state/preview.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { peerLinkEnvironment } from "../../state/peerLinks.ts";
import {
  environmentThreadDetails,
  environmentThreadShells,
  threadFamilies,
} from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { TreeBranch, TreeCard, TreeRow, type TreeRowProps } from "../../ui/TreeRow.tsx";
import {
  MetaElapsed,
  MetaSeparator,
  MetaText,
  SubagentMetadataSegments,
  SubagentStatusDot,
  toneColor,
} from "./SubagentMeta.tsx";
import { resolveSubagentRowPresentation } from "./threadAgentsPresentation.ts";
import { BackgroundWorkLine } from "./ThreadBackgroundWorkScreen.tsx";
import { ThreadGuestShareBar, useThreadGuestShare } from "./ThreadGuestShareBar.tsx";
import { useThreadInspectorPreviewOpener } from "./threadInspectorContext.ts";
import { ThreadSideChatsSection } from "./ThreadSideChatsRow.tsx";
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
  const theme = useTheme();
  const m = useMessages();
  const { row } = props;
  const { environmentId, reach } = props.tree;
  const stop = useSubagentStop({
    environmentId,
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
          <SubagentMetadataSegments environmentId={environmentId} subagent={displaySubagent} />
        </>
      }
      footer={
        presentation.detail ? (
          <Text
            fontSize={13}
            color={presentation.tone === "failed" ? theme.danger : theme.muted}
            numberOfLines={3}
          >
            {presentation.detail}
          </Text>
        ) : null
      }
      onPress={target === null ? undefined : () => props.tree.onOpen(target, presentation.title)}
      stop={stop}
    />
  );
}

/** apps/mobile's ThreadAgentsSheet: all subagents across turns as a connected tree, with Stop. */
export interface ThreadAgentsInspectorProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly onOpenBrowser: () => void;
  readonly onOpenDevice: () => void;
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

  const subagentsSource = useAtomValue(environmentThreadDetails.subagentsSourceAtom(threadRef));
  const descendantShells = useAtomValue(environmentThreadShells.descendantSubagentsAtom(threadRef));
  const sideChats = useAtomValue(environmentThreadShells.sideChatsAtom(threadRef));
  const childRequests = useAtomValue(environmentThreadShells.childThreadInputsAtom(threadRef));
  const hasBackgroundWork = useAtomValue(
    environmentThreadShells.threadShellAtom(threadRef),
    (shell) => (shell?.pendingBackgroundTasks?.length ?? 0) > 0,
  );
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const guestShare = useThreadGuestShare(threadRef);
  const browserEnabled = useServerBrowserEnabled(environmentId);
  const browserCount = useThreadServerBrowserTabCount({ ...threadRef, enabled: browserEnabled });
  const deviceEnabled = useDeviceSupportEnabled(environmentId);
  const deviceCount = useThreadDevicePreviewCount({ ...threadRef, enabled: deviceEnabled });
  const hasPreviews = browserCount > 0 || deviceCount > 0;
  const overview = useMemo(
    () =>
      deriveThreadSubagentsOverview({
        currentThreadId: threadRef.threadId,
        projection: subagentsSource,
        shells: descendantShells,
        resolve: m,
      }),
    [descendantShells, m, subagentsSource, threadRef.threadId],
  );
  const unlistedRequests = childRequests.filter(
    (child) =>
      !sideChats.some(
        (chat) => chat.environmentId === child.environmentId && chat.id === child.id,
      ) &&
      !overview.rows.some(
        (row) =>
          (environmentId === child.environmentId && row.childThreadId === child.id) ||
          (row.subagent?.remoteChild?.environmentId === child.environmentId &&
            row.subagent.remoteChild.threadId === child.id),
      ),
  );
  const sections = useMemo(() => agentSections(overview.rows), [overview.rows]);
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

  const tree: AgentTreeContext = { environmentId: threadRef.environmentId, reach, onOpen: open };

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      {inspector === undefined ? null : (
        <NavigationBar title={{ text: m(msg("Thread activity")) }} />
      )}
      <ScrollPage paddingHorizontal={20} paddingBottom={24}>
        {overview.rows.length > 0 ? (
          <Text fontSize={12} color={theme.muted} layout={{ paddingTop: 16 }}>
            {m(msg("Agents"))}
          </Text>
        ) : null}
        {overview.rows.length === 0 &&
        sideChats.length === 0 &&
        childRequests.length === 0 &&
        !hasPreviews &&
        !guestShare &&
        !hasBackgroundWork ? (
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
          sections.map((section) =>
            section.kind === "workflow" ? (
              <ThreadWorkflowGroup
                key={section.node.row.key}
                environmentId={threadRef.environmentId}
                subagent={section.subagent}
                group={section.group}
                memberDescendants={overview.workflowMemberDescendants}
                renderDescendants={(rows) => (
                  <AgentBranches nodes={nestAgentRows(rows)} level={1} tree={tree} />
                )}
                onOpen={(childThreadId: ThreadId, title: string) =>
                  open({ environmentId: threadRef.environmentId, threadId: childThreadId }, title)
                }
              />
            ) : (
              <TreeCard key={section.nodes[0]!.row.key}>
                {section.nodes.map((node, index) => (
                  <View key={node.row.key}>
                    {index === 0 ? null : (
                      <View layout={{ height: 1 }} style={{ background: theme.separator }} />
                    )}
                    <AgentSubtree node={node} level={0} branch={null} tree={tree} />
                  </View>
                ))}
              </TreeCard>
            ),
          )
        )}
        {unlistedRequests.map((child) => (
          <Button
            key={`${child.environmentId}:${child.id}`}
            label={
              child.hasPendingApprovals
                ? m(msg`Open approval from ${{ title: child.title }}`)
                : m(msg`Open question from ${{ title: child.title }}`)
            }
            tone="text"
            onPress={() =>
              open({ environmentId: child.environmentId, threadId: child.id }, child.title)
            }
          />
        ))}
        <ThreadSideChatsSection
          sideChats={sideChats}
          onOpen={(threadId, title) => open({ environmentId, threadId }, title)}
        />
        {hasPreviews ? (
          <View layout={{ alignItems: "flex-start", paddingTop: 16 }}>
            <Text fontSize={12} color={theme.muted}>
              {m(msg("Previews"))}
            </Text>
            {browserCount > 0 ? (
              <Button
                label={m(msg("View browser"))}
                icon="globe"
                tone="text"
                onPress={
                  inspector?.onOpenBrowser ??
                  (() => navigation.push("ThreadBrowserPreview", threadRef))
                }
              />
            ) : null}
            {deviceCount > 0 ? (
              <Button
                label={m(msg("View device"))}
                icon="iphone"
                tone="text"
                onPress={
                  inspector?.onOpenDevice ??
                  (() => navigation.push("ThreadDevicePreview", threadRef))
                }
              />
            ) : null}
          </View>
        ) : null}
        <ThreadGuestShareBar threadRef={threadRef} canOperateThread={canOperate} />
        <BackgroundWorkLine threadRef={threadRef} canOperate={canOperate} />
      </ScrollPage>
    </View>
  );
}
