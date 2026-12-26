import { useAtomMount, useAtomValue } from "@effect/atom-react";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import { scopeThreadShell, type EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  type AgentNode,
  nestAgentRows,
  searchThreadAgents,
  summarizeSubagentStatuses,
} from "@t3tools/client-runtime/state/subagent-display";
import type { SubagentWorkflowGroup } from "@t3tools/client-runtime/state/subagentRuntime";
import {
  deriveThreadSubagentsOverview,
  hasAnyThreadSubagents,
  type SubagentThreadTarget,
  subagentThreadTarget,
  type ThreadSubagentOverviewRow,
} from "@t3tools/client-runtime/state/thread-subagents";
import { threadFamilyRead } from "@t3tools/client-runtime/state/threads";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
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
import { useMemo, useRef, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, TextInput, type TextInputRef, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { useInspectorPane } from "../../navigation/splitView.ts";
import type { DetailRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { peerLinkEnvironment } from "../../state/peerLinks.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { continueSubagentOnNextProvider } from "../../state/threadRun.ts";
import {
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
import { showAlert } from "../../ui/uikit.ts";
import {
  TREE_TEXT_INSET,
  TreeBranch,
  TreeCard,
  TreeRow,
  type TreeRowProps,
  type TreeRowStop,
} from "../../ui/TreeRow.tsx";
import { confirmDeleteThread } from "../home/threadListActions.ts";
import { continuableT3SubagentRunId } from "../settings/providerFallback.logic.ts";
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

type AgentSection =
  | {
      readonly kind: "workflow";
      readonly node: AgentNode;
      readonly group: SubagentWorkflowGroup;
      readonly subagent: Subagent;
    }
  | { readonly kind: "agents"; readonly nodes: AgentNode[] };

/** Consecutive standalone agents share a card; each workflow is a card of its own. */
function agentSections(roots: ReadonlyArray<AgentNode>): AgentSection[] {
  const sections: AgentSection[] = [];
  const addAgent = (node: AgentNode) => {
    const last = sections.at(-1);
    if (last?.kind === "agents") last.nodes.push(node);
    else sections.push({ kind: "agents", nodes: [node] });
  };
  for (const node of roots) {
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
  readonly canOperate: boolean;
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
  const presentation = resolveSubagentRowPresentation(displaySubagent, target !== null, m);
  const continuableRunId =
    tree.canOperate && target !== null && target.linked === undefined && !row.active
      ? continuableT3SubagentRunId(childShell)
      : null;

  return (
    <View>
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
        onDelete={
          childShell === null || row.subtreeActive
            ? null
            : {
                label: m(msg({ context: "verb, thread action" })`Delete`),
                onPress: () =>
                  void confirmDeleteThread(scopeThreadShell(environmentId, childShell)),
              }
        }
      />
      {continuableRunId !== null && childShell !== null ? (
        <ContinueSubagentAction
          environmentId={environmentId}
          shell={childShell}
          runId={continuableRunId}
        />
      ) : null}
    </View>
  );
}

function ContinueSubagentAction(props: {
  readonly environmentId: EnvironmentId;
  readonly shell: OrchestrationV2ThreadShell;
  readonly runId: RunId;
}) {
  const m = useMessages();
  const [pending, setPending] = useState(false);

  const handleContinue = async () => {
    if (pending) return;
    setPending(true);
    const result = await continueSubagentOnNextProvider({
      environmentId: props.environmentId,
      threadId: props.shell.id,
      runId: props.runId,
      runtimeMode: props.shell.runtimeMode,
      interactionMode: props.shell.interactionMode,
    });
    setPending(false);
    if (result._tag === "Failure") {
      const cause = squashAtomCommandFailure(result);
      void showAlert(
        mNow(msg("Could not continue subagent")),
        errorDisplayMessage(cause, mNow) ?? mNow(msg("Try again.")),
      );
    }
  };

  return (
    <View layout={{ paddingLeft: TREE_TEXT_INSET, paddingRight: 16, paddingBottom: 12 }}>
      <Button
        icon="arrow.left.arrow.right"
        label={pending ? m(msg("Continuing…")) : m(msg("Continue on next provider"))}
        tone="secondary"
        compact
        disabled={pending}
        onPress={() => void handleContinue()}
      />
    </View>
  );
}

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
  const parentShell =
    useAtomValue(environmentThreadShells.quietThreadShellAtom(threadRef))?.source ?? null;
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(threadRef.environmentId));
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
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
  const [query, setQuery] = useState("");
  const searchRef = useRef<TextInputRef>(null);
  const sections = useMemo(
    () => agentSections(searchThreadAgents(overview, query)),
    [overview, query],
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
    Readonly<Record<string, { query: string; phase: string | null }>>
  >({});

  const open = (target: SubagentThreadTarget, title: string) => {
    searchRef.current?.blur();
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
    navigation.push("Thread", threadParams);
  };

  const tree: AgentTreeContext = {
    environmentId: threadRef.environmentId,
    canOperate,
    reach,
    providerLookup,
    parentShell,
    shellsById,
    projectsById,
    onOpen: open,
  };
  const running = overview.liveCount;
  const subtitle =
    running > 0
      ? m(
          msg`${plural({ count: running }, { one: part`${{ count: running }} running`, other: part`${{ count: running }} running` })}`,
        )
      : summarizeSubagentStatuses(overview.statuses, m);

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        title={{
          text: m(msg("Agents")),
          ...(subtitle ? { subtitle } : {}),
        }}
      />
      {/* A thread keeps every agent it ever started. Each top-level agent is a List cell of its
        own, so only the ones on screen are mounted; a card's cells join into one card. */}
      <ScrollPage lazy paddingHorizontal={20} paddingTop={8} paddingBottom={24}>
        {/* The system clears a toolbar search when another screen is pushed. */}
        <View key="search" layout={{ paddingBottom: 16 }}>
          <View
            layout={{
              flexDirection: "row",
              alignItems: "center",
              gap: 8,
              paddingLeft: 14,
              paddingRight: 8,
              borderWidth: 1,
            }}
            style={{
              background: theme.inputBackground,
              borderColor: theme.inputBorder,
              cornerRadius: 25,
            }}
          >
            <Icon name="magnifyingglass" size={16} color={theme.muted} />
            <TextInput
              ref={searchRef}
              defaultValue={query}
              placeholder={m(msg("Search agents…"))}
              verbatim
              onTextChanged={({ text }) => setQuery(text)}
              layout={{ flex: 1, height: 48 }}
            />
            {query.length > 0 ? (
              <Pressable
                accessibilityTitle={m(msg("Clear search"))}
                layout={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
                onPress={() => {
                  searchRef.current?.setText("");
                  setQuery("");
                }}
              >
                <Icon name="xmark.circle.fill" size={18} color={theme.muted} />
              </Pressable>
            ) : null}
          </View>
        </View>
        {sections.length === 0 ? (
          <Text
            key="empty"
            fontSize={14}
            color={theme.muted}
            textAlign="center"
            layout={{ paddingTop: 24 }}
          >
            {query.trim()
              ? m(msg("No results"))
              : familyReadState === "pending"
                ? m(msg("Loading…"))
                : m(msg("No agents yet"))}
          </Text>
        ) : (
          sections.flatMap((section, sectionIndex) => {
            const sectionGap = sectionIndex === sections.length - 1 ? 0 : SECTION_GAP;
            if (section.kind === "workflow") {
              const workflowKey = section.node.row.key;
              const selected = selectedPhaseByWorkflow[workflowKey];
              return (
                <View key={workflowKey} layout={{ paddingBottom: sectionGap }}>
                  <ThreadWorkflowGroup
                    environmentId={threadRef.environmentId}
                    subagent={section.subagent}
                    group={section.group}
                    selectedPhase={
                      selected?.query === query
                        ? selected.phase
                        : (section.node.matchingPhase ?? null)
                    }
                    onSelectPhase={(phase) =>
                      setSelectedPhaseByWorkflow((current) => ({
                        ...current,
                        [workflowKey]: { query, phase },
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
