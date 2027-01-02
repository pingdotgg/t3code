import { useAtomMount, useAtomValue } from "@effect/atom-react";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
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
import {
  groupThreadAgents,
  threadAgentCounts,
  threadAgentStatus,
} from "@t3tools/client-runtime/thread-subagents-summary";
import {
  deriveThreadSubagentsOverview,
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
import { msg } from "gt-i18n";
import { useMemo, useRef, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, TextInput, type TextInputRef, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { useInspectorPane } from "../../navigation/splitView.ts";
import type { DetailRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { peerLinkEnvironment } from "../../state/peerLinks.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { continueSubagentOnNextProvider } from "../../state/threadRun.ts";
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
import { showAlert } from "../../ui/uikit.ts";
import { TREE_TEXT_INSET, TreeCard, TreeRow, type TreeRowStop } from "../../ui/TreeRow.tsx";
import { prColor } from "../home/ThreadListRow.tsx";
import { threadPrBadge } from "../home/threadPrBadge.ts";
import { moveThreadToCaptain } from "./threadCaptainActions.ts";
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
const NO_REQUEST_THREADS_ATOM = Atom.make<ReadonlyArray<EnvironmentThreadShell>>([]);
const NO_CAPTAIN_REQUESTS_ATOM = Atom.make<ReadonlyArray<CaptainRequest>>([]);
const NO_EXCLUDED_CHILDREN = Atom.make(null);
const NO_FAMILY_MOUNT_ATOM = Atom.make(null);
const NO_PRESENTATIONS_ATOM: typeof environmentPresentations.presentationsAtom = Atom.make(
  new Map(),
);

function selectRunningCount(shell: EnvironmentThreadShell | null) {
  return shell?.runningSubagentCount ?? 0;
}

function useMountThreadFamily(threadRef: ScopedThreadRef | null, scope: "badge" | "sheet"): void {
  useAtomMount(
    threadRef === null
      ? NO_FAMILY_MOUNT_ATOM
      : threadFamilies.mountAtom(threadRef.environmentId, threadRef.threadId, scope),
  );
}

export function useThreadAgentCounts(threadRef: ScopedThreadRef | null) {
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
  const runningCount = useAtomValue(
    threadRef === null
      ? EMPTY_THREAD_SHELL_ATOM
      : environmentThreadShells.quietThreadShellAtom(threadRef),
    selectRunningCount,
  );
  return useMemo(
    () =>
      threadRef === null
        ? null
        : threadAgentCounts(
            {
              currentThreadId: threadRef.threadId,
              projection: subagentsSource,
              shells: descendantShells,
              excludedChildIds,
            },
            runningCount,
          ),
    [descendantShells, excludedChildIds, runningCount, subagentsSource, threadRef],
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

type AgentTreeContext = {
  readonly environmentId: EnvironmentId;
  readonly canOperate: boolean;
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

function AgentRow(props: {
  readonly row: ThreadSubagentOverviewRow;
  readonly tree: AgentTreeContext;
}) {
  if (props.row.stopTarget !== null) {
    return <StoppableAgentRow {...props} />;
  }
  return <AgentRowBody {...props} stop={null} />;
}

function StoppableAgentRow(props: {
  readonly row: ThreadSubagentOverviewRow;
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
  const own = resolveSubagentRowPresentation(
    { ...displaySubagent, status: row.displayStatus },
    target !== null,
    m,
  );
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
  const continuableRunId =
    tree.canOperate && target !== null && target.linked === undefined && !row.active
      ? continuableT3SubagentRunId(childShell)
      : null;

  return (
    <View>
      <TreeRow
        level={0}
        branch={null}
        stem={null}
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
  const excludedChildIds = useAtomValue(environmentThreadShells.excludedSubagentIdsAtom(threadRef));

  const subagentsSource = useAtomValue(environmentThreadDetails.subagentsSourceAtom(threadRef));
  const descendantShells = useAtomValue(environmentThreadShells.descendantSubagentsAtom(threadRef));
  const parent = useAtomValue(environmentThreadShells.quietThreadShellAtom(threadRef));
  const parentShell = parent?.source ?? null;
  const isCaptain = parent?.captain != null;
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
        excludedChildIds,
        resolve: m,
      }),
    [descendantShells, excludedChildIds, m, subagentsSource, threadRef.threadId],
  );
  const [query, setQuery] = useState("");
  const searchRef = useRef<TextInputRef>(null);
  const requests = useAtomValue(
    isCaptain ? captainRequestsAtom(threadRef) : NO_CAPTAIN_REQUESTS_ATOM,
  );
  const requestThreads = useAtomValue(
    isCaptain ? captainRequestThreadsAtom(threadRef) : NO_REQUEST_THREADS_ATOM,
  );
  const requestByThread = useMemo(() => captainRequestsByThread(requests), [requests]);
  const grouped = useMemo(
    () =>
      groupThreadAgents(
        isCaptain
          ? {
              ...overview,
              rows: orderCaptainRows(overview.rows, requestThreads, threadRef.environmentId),
            }
          : overview,
        query,
      ),
    [isCaptain, overview, query, requestThreads, threadRef.environmentId],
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
    canOperate,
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
  const subtitle =
    parent?.captain != null
      ? [captainCountsText(captainCounts(parent, requestThreads), m), sharedModel?.label]
          .filter((text) => text != null)
          .join(" · ") || null
      : threadAgentStatus(grouped, m) || null;

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        actions={{
          items: [{ id: "inspector-close", title: m(msg("Close")), systemImage: "xmark" }],
          onSelect: () => navigation.goBack(),
        }}
        title={{
          text: isCaptain ? m(msg("Threads")) : m(msg("Agents")),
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
        {grouped.items.length === 0 ? (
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
                : isCaptain
                  ? m(msg("No threads yet"))
                  : m(msg("No agents yet"))}
          </Text>
        ) : (
          grouped.items.map((item) => {
            if (item.kind === "heading")
              return (
                <Text
                  key={item.key}
                  fontSize={14}
                  fontWeight="medium"
                  color={theme.muted}
                  layout={{ paddingTop: 12, paddingBottom: 8, paddingLeft: 4 }}
                >
                  {`${m(item.title)} · ${item.count}`}
                </Text>
              );
            const { workflowGroup, subagent, rawSubagent } = item.row;
            const paddingTop = item.gapBefore ? SECTION_GAP : 0;
            if (workflowGroup !== null && subagent !== null) {
              const workflowKey = item.key;
              const selected = selectedPhaseByWorkflow[workflowKey];
              return (
                <View key={workflowKey} layout={{ paddingTop }}>
                  <ThreadWorkflowGroup
                    environmentId={threadRef.environmentId}
                    subagent={rawSubagent ?? subagent}
                    group={workflowGroup}
                    selectedPhase={
                      selected?.query === query ? selected.phase : (item.matchingPhase ?? null)
                    }
                    onSelectPhase={(phase) =>
                      setSelectedPhaseByWorkflow((current) => ({
                        ...current,
                        [workflowKey]: { query, phase },
                      }))
                    }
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
            return (
              <View key={item.key} layout={{ paddingTop }}>
                <TreeCard joinsAbove={!item.firstInCard} joinsBelow={!item.lastInCard}>
                  {item.firstInCard ? null : (
                    <View layout={{ height: 1 }} style={{ background: theme.separator }} />
                  )}
                  <AgentRow row={item.row} tree={tree} />
                </TreeCard>
              </View>
            );
          })
        )}
      </ScrollPage>
    </View>
  );
}
