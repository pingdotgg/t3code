import { useAtomMount, useAtomValue } from "@effect/atom-react";
import {
  scopedProjectKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import type { BotTarget, PairedBotPeer } from "@t3tools/client-runtime/state/bot";
import {
  deriveBotWorkAgents,
  type BotWorkAgent as Agent,
  type BotWorkTaskLookup as TaskRunLookup,
} from "@t3tools/client-runtime/state/bot-agents";
import {
  BOT_TODO_MAX_REVIEW_GROUP_DEPTH,
  BOT_TODO_SUMMARY_ORDER,
  botQuestionKey,
  botThreadAgent,
  botTodoRunsFile,
  canCloseBotTodo,
  canDeleteBotTodo,
  countBotTodos,
  countBotTodoSummary,
  countClosedBotTodosInTrees,
  countReviewBotTodosInTrees,
  groupBotAgentsByRepository,
  isBotTodoClosed,
  isBotTodoCollapsed,
  isBotTodoCollapsedByDefault,
  isKnownBotTodoStatus,
  BotWorkTab,
  openBotTodoCount,
  parseBotTodoRuns,
  partitionBotSettledAgents,
  partitionBotTodoChildren,
  resolveBotTodoRowPresentation,
  resolveClosedTodoGroupRowPresentation,
  reviewBotTodoCount,
  reviewGroupItemCount,
  toggleCollapsedBotCodingRepo,
  toggleCollapsedBotTodo,
  totalBotTodoCount,
  type BotAgentGroup,
  type BotCodingRepoGroup,
  type BotTodo,
  type BotTodoCounts,
  type BotTodoReviewGroupLevel,
  type BotTodoStatus,
  type KnownBotTodoStatus,
} from "@t3tools/client-runtime/state/bot-work";
import {
  resolveThreadWorkingStartedAt,
  type EnvironmentProject,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { revisionedQuery } from "@t3tools/client-runtime/state/revisionedQuery";
import { hasUnseenCompletion } from "@t3tools/client-runtime/state/thread-status";
import type { ThreadSubagentOverviewRow } from "@t3tools/client-runtime/state/thread-subagents";
import { subagentRequest } from "@t3tools/client-runtime/state/threads";
import { resolveThreadCurrentPullRequestLink } from "@t3tools/client-runtime/thread-pull-requests";
import {
  AuthOrchestrationOperateScope,
  type BotSyncedCodingAgent,
  type ContextMenuSource,
  type EnvironmentId,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import { formatModelSlugName } from "@t3tools/shared/model";
import { useNavigate } from "@tanstack/react-router";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { T, part, plural, useGT, useMessages } from "gt-react";
import {
  CheckIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  CircleDotIcon,
  CircleIcon,
  CirclePauseIcon,
  ChartNoAxesColumnIcon,
  ChevronRightIcon,
  CircleXIcon,
  CornerDownRightIcon,
  EyeIcon,
  FolderCodeIcon,
  ListTreeIcon,
  PanelRightIcon,
  RefreshCwIcon,
  SendIcon,
  Undo2Icon,
} from "lucide-react";
import { useState, type ComponentProps, type ReactNode } from "react";
import { create } from "zustand";

import { closeBotPane, useBotPaneStore } from "../botPane";
import { contextMenuSourceOf, openContextMenuFromKeyboard } from "../contextMenuSource";
import { isElectron } from "../env";
import { useLocalStorage, writeLocalStorageValue } from "../hooks/useLocalStorage";
import { useNowMinute } from "../hooks/useNowMinute";
import { useRightPanelSheetLayout } from "../hooks/useRightPanelSheetLayout";
import { useClientSettings } from "../hooks/useSettings";
import { cn } from "../lib/utils";
import {
  botWorkspaceRootAtom,
  pairedBotTokensSupportedAtom,
  pairedBotWorkSourcesAtom,
} from "../state/bot";
import {
  useDescendantSubagentShells,
  useProjects,
  useQuietThreadProjection,
  useQuietThreadShell,
  useQuietThreadShells,
  useReopenedRemoteTasks,
} from "../state/entities";
import { useEnvironmentIdentities } from "../state/environments";
import { useLinkedThreadOpener } from "../state/linkedThreadView";
import { projectEnvironment } from "../state/projects";
import { useEnvironmentQueryData } from "../state/query";
import { useEnvironmentScope } from "../state/session";
import { threadFamilies } from "../state/threads";
import { buildThreadRouteParams } from "../threadRoutes";
import { formatDateTimeTimestamp } from "../timestampFormat";
import { ProjectFavicon } from "./ProjectFavicon";
import { ChangeRequestStatusIcon } from "./ThreadStatusIndicators";
import {
  ClosedQuestionRow,
  PendingQuestionRow,
  SendAnswersButton,
  useBotFileRevision,
  useBotQuestionAnswers,
  useBotQuestionMessageLinks,
  useBotQuestions,
} from "./botWork/BotQuestions";
import { BotTokenUsageTab } from "./botWork/BotTokenUsageTab";
import {
  sendWebBotTodoCloseDrafts,
  useBotTodos,
  useWebBotTodoCloseDrafts,
} from "./botWork/BotTodoClose";
import { openBotTodoContextMenu } from "./botWork/BotTodoDelete";
import {
  formatBotMessageTimestamp,
  is24HourFromTimestampFormat,
} from "./floatingBot/botMessageTimestamp";
import {
  RelativeTimeLabel,
  resolveThreadStatusPresentation,
  TopStatusIcon,
  WorkingDuration,
} from "./sidebar/SidebarThreadRow";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { CollapsibleSectionHeader } from "./ui/collapsible-section-header";
import { ScrollArea } from "./ui/scroll-area";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";
import { Spinner } from "./ui/spinner";
import { Toggle } from "./ui/toggle";
import { ToggleGroup, ToggleGroupItem } from "./ui/toggle-group";

const OPEN_STORAGE_KEY = "t3code:bot-work-sidebar:open";
const TAB_STORAGE_KEY = "t3code:bot-work-sidebar:last-tab";
const COLLAPSED_TODOS_STORAGE_KEY = "t3code:bot-work-sidebar:collapsed-todos";
const COLLAPSED_CODING_REPOS_STORAGE_KEY = "t3code:bot-work-sidebar:collapsed-coding-repos";
const StringIds = Schema.Array(Schema.String);
const CLOSED_LIST_LIMIT = 20;
// Deeper to-dos keep the indent of this level, so a deep tree still fits the narrow sidebar.
const TODO_INDENT_LEVELS = 5;
const isBotWorkTab = Schema.is(BotWorkTab);

// A narrow window lays the sidebar over the chat, so there it opens only when asked and only
// for one opening of the pane.
const useNarrowOpenStore = create(() => ({ open: false }));
useBotPaneStore.subscribe((pane) => {
  if (!pane.open) useNarrowOpenStore.setState({ open: false });
});

function useBotWorkSidebarOpen() {
  const narrow = useRightPanelSheetLayout();
  const [wideOpen, setWideOpen] = useLocalStorage(OPEN_STORAGE_KEY, true, Schema.Boolean);
  const narrowOpen = useNarrowOpenStore((state) => state.open);
  return {
    narrow,
    open: narrow ? narrowOpen : wideOpen,
    setOpen: (open: boolean) => {
      if (narrow) useNarrowOpenStore.setState({ open });
      else setWideOpen(open);
    },
  };
}

/** Opens the sidebar on `tab`, from outside it. */
export function useShowBotWorkTab() {
  const { setOpen } = useBotWorkSidebarOpen();
  return (tab: BotWorkTab) => {
    writeLocalStorageValue(TAB_STORAGE_KEY, tab, "coding", BotWorkTab);
    setOpen(true);
  };
}

// The rail and the sidebar's own toggle replace each other. When one was pressed from the keyboard
// (a click without a pointer has detail 0), the one that appears takes the focus.
let toggleFocusPending = false;
const handOffToggleFocus = (event: Event) => {
  toggleFocusPending = event instanceof UIEvent && event.detail === 0;
};
const receiveToggleFocus = (node: HTMLElement | null) => {
  if (node === null || !toggleFocusPending) return;
  toggleFocusPending = false;
  node.focus();
};

/** The closed sidebar's tab on the chat's right edge, with how many agents wait on the user. */
export function BotWorkSidebarRail({ target }: { readonly target: BotTarget }) {
  const { open, setOpen } = useBotWorkSidebarOpen();
  if (open) return null;
  return <BotWorkRailButton target={target} onOpen={() => setOpen(true)} />;
}

function BotWorkRailButton({
  target,
  onOpen,
}: {
  readonly target: BotTarget;
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  const { agents, botRef } = useBotAgents(target);
  const questions = useBotQuestions(botRef);
  const { reviewCount } = useBotTodos(botRef);
  const waiting =
    agents.filter((agent) => agent.group === "needsYou").length + questions.waiting + reviewCount;
  return (
    <SharedTooltipTrigger
      label={gt`Agents, questions, and to-dos`}
      side="left"
      render={
        <button
          ref={receiveToggleFocus}
          type="button"
          className="absolute top-2 right-0 z-10 flex w-7 cursor-pointer flex-col items-center gap-1.5 rounded-l-lg border border-r-0 border-border bg-popover py-2 text-muted-foreground shadow-xs transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
          onClick={(event) => {
            handOffToggleFocus(event.nativeEvent);
            onOpen();
          }}
        />
      }
    >
      <PanelRightIcon aria-hidden className="size-4" />
      <span className="sr-only">{gt`Agents, questions, and to-dos`}</span>
      {waiting > 0 ? (
        <>
          <WaitingCount count={waiting} />
          <span aria-hidden className="text-2xs [writing-mode:vertical-rl]">
            {gt`Waiting on you`}
          </span>
        </>
      ) : null}
    </SharedTooltipTrigger>
  );
}

function WaitingCount({ count }: { readonly count: number }) {
  const gt = useGT();
  return (
    <span className="min-w-4 rounded-full bg-warning/16 px-1 text-center text-3xs leading-4 text-warning-foreground tabular-nums">
      <span aria-hidden>{count}</span>
      <span className="sr-only">{gt`${{ count }} waiting on you`}</span>
    </span>
  );
}

/** What the bot has started and what it tracks, beside its conversation. */
export function BotWorkSidebar({ target }: { readonly target: BotTarget }) {
  const gt = useGT();
  const { narrow, open, setOpen } = useBotWorkSidebarOpen();
  if (!open) return null;
  return (
    <aside
      aria-label={gt`Agents, questions, and to-dos`}
      className={cn(
        "flex min-h-0 w-92 max-w-full shrink-0 flex-col border-l border-border bg-background",
        narrow && "absolute inset-y-0 right-0 z-10 shadow-lg",
      )}
    >
      <BotWorkBoard key={target.environmentId} target={target} onClose={() => setOpen(false)} />
    </aside>
  );
}

const isoOf = (value: DateTime.Utc | null) => (value === null ? null : DateTime.formatIso(value));
const modelName = (slug: string | null | undefined) =>
  slug ? formatModelSlugName(slug.slice(slug.lastIndexOf("/") + 1)) : null;

/** Mounts a paired peer bot's lightweight thread-family shells so its settled local delegations load. */
function PeerBotFamilyMount({ peer }: { readonly peer: PairedBotPeer }) {
  useAtomMount(threadFamilies.mountAtom(peer.environmentId, peer.threadId, "subagents"));
  return null;
}

/** The threads and tasks any paired bot started, newest first, and the lookups to-dos link through. */
function useBotAgents(target: BotTarget) {
  const m = useMessages();
  const botRef = scopeThreadRef(target.environmentId, target.threadId);
  const botShell = useQuietThreadShell(botRef);
  const shells = useQuietThreadShells();
  const projection = useQuietThreadProjection(botRef)?.projection ?? null;
  const subagentShells = useDescendantSubagentShells(botRef);
  const reopenedRemoteTasks = useReopenedRemoteTasks(botRef);
  const pairedWork = useAtomValue(pairedBotWorkSourcesAtom(target));
  const { agents, threadsById, tasksById } = deriveBotWorkAgents({
    botRef,
    shells,
    projection,
    subagentShells,
    reopenedRemoteTasks,
    pairedWork,
    resolve: m,
  });
  return {
    botRef,
    botShell,
    botGroupIds: pairedWork.botGroupIds,
    peers: pairedWork.peers,
    agents,
    threadsById,
    tasksById,
  };
}

function BotWorkBoard({
  target,
  onClose,
}: {
  readonly target: BotTarget;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const [storedTab, setTab] = useLocalStorage(TAB_STORAGE_KEY, "coding", BotWorkTab);
  const tokensSupported = useAtomValue(pairedBotTokensSupportedAtom(target));
  const tab = storedTab === "tokens" && !tokensSupported ? "coding" : storedTab;
  const { botRef, botShell, botGroupIds, peers, agents, threadsById, tasksById } =
    useBotAgents(target);
  const projects = useProjects();
  const identities = useEnvironmentIdentities();
  const workspaceRoot = useAtomValue(botWorkspaceRootAtom(target.environmentId));
  const revision = useBotFileRevision(botShell);
  const { todoFile, file, rawTodos, todos, reviewCount } = useBotTodos(botRef);
  const questions = useBotQuestions(botRef);
  const showSettledMachine = peers.length > 1;
  const remotePeers = peers.filter(
    (peer) => peer.environmentId !== target.environmentId || peer.threadId !== target.threadId,
  );

  const projectsByKey = new Map<string, EnvironmentProject>();
  const projectsByTitle = new Map<string, EnvironmentProject>();
  for (const project of projects) {
    projectsByKey.set(
      scopedProjectKey(scopeProjectRef(project.environmentId, project.id)),
      project,
    );
    const normalizedTitle = project.title.trim().toLowerCase();
    if (!project.isScratch && normalizedTitle.length > 0 && !projectsByTitle.has(normalizedTitle)) {
      projectsByTitle.set(normalizedTitle, project);
    }
  }
  const machineOf = (environmentId: EnvironmentId) =>
    identities.find((identity) => identity.environmentId === environmentId)?.label ??
    peers.find((peer) => peer.environmentId === environmentId)?.peerLabel ??
    null;
  const describeAgent = (agent: Agent) => {
    if (agent.kind === "synced") {
      const normalizedTitle = agent.agent.projectTitle?.trim().toLowerCase() ?? "";
      const matchedProject =
        normalizedTitle.length > 0 ? (projectsByTitle.get(normalizedTitle) ?? null) : null;
      return {
        project: matchedProject,
        machine: machineOf(agent.agent.environmentId) ?? agent.machineLabel,
        fallbackRepoName: matchedProject === null ? agent.agent.projectTitle : null,
      };
    }
    return {
      project:
        agent.projectRef === null
          ? null
          : (projectsByKey.get(scopedProjectKey(agent.projectRef)) ?? null),
      machine:
        agent.kind === "thread"
          ? machineOf(agent.shell.environmentId)
          : (agent.row.subagent?.remoteChild?.label ??
            machineOf(
              agent.row.subagent?.remoteChild?.environmentId ?? agent.sourceBotRef.environmentId,
            )),
    };
  };
  const agentsIn = (group: BotAgentGroup) => agents.filter((agent) => agent.group === group);

  const canOperate = useEnvironmentScope(target.environmentId, AuthOrchestrationOperateScope);
  const canOperateTodos = canOperate && botShell !== null;
  const {
    stagedDisplayIds: stagedCloseDisplayIds,
    stagedCount: stagedCloseCount,
    allReviewStaged,
    sending: sendingTodoCloses,
    toggleDraft: toggleCloseDraft,
    toggleAllReviewDrafts: toggleAllReviewCloseDrafts,
    discardDrafts: discardCloseDrafts,
  } = useWebBotTodoCloseDrafts(target.environmentId, todos);
  const [todoCloseFailure, setTodoCloseFailure] = useState<string | null>(null);
  const handleToggleCloseTodo = (targetTodo: BotTodo) => {
    if (!canOperateTodos || todos === null || sendingTodoCloses) return;
    setTodoCloseFailure(null);
    toggleCloseDraft(todos, targetTodo);
  };
  const handleToggleAllReviewCloses = () => {
    if (!canOperateTodos || todos === null || sendingTodoCloses) return;
    setTodoCloseFailure(null);
    toggleAllReviewCloseDrafts(todos);
  };
  const handleDiscardStagedCloses = () => {
    if (sendingTodoCloses) return;
    setTodoCloseFailure(null);
    discardCloseDrafts();
  };
  const handleSendStagedCloses = () => {
    if (!canOperateTodos || todos === null || stagedCloseCount === 0 || sendingTodoCloses) return;
    setTodoCloseFailure(null);
    setExpandedReviewGroupIds((current) => {
      if (current.size === 0) return current;
      let changed = false;
      const next = new Set<string>();
      for (const id of current) {
        if (stagedCloseDisplayIds.has(id)) changed = true;
        else next.add(id);
      }
      return changed ? next : current;
    });
    void sendWebBotTodoCloseDrafts({ botRef, todos, rawTodos }).then((failure) => {
      if (failure !== null) setTodoCloseFailure(failure);
    });
  };
  const [collapsedTodoIds, setCollapsedTodoIds] = useLocalStorage(
    `${COLLAPSED_TODOS_STORAGE_KEY}:${target.environmentId}`,
    [],
    StringIds,
  );
  const collapsedTodos = new Set(collapsedTodoIds);
  const [collapsedCodingRepoKeys, setCollapsedCodingRepoKeys] = useLocalStorage(
    `${COLLAPSED_CODING_REPOS_STORAGE_KEY}:${target.environmentId}`,
    [],
    StringIds,
  );
  const collapsedCodingRepos = new Set(collapsedCodingRepoKeys);
  const [expandedClosedTodoIds, setExpandedClosedTodoIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const toggleExpandedClosedTodos = (id: string) => {
    setExpandedClosedTodoIds((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };
  const [expandedReviewGroupIds, setExpandedReviewGroupIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const toggleExpandedReviewGroup = (id: string) => {
    setExpandedReviewGroupIds((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };
  const renderTreeAgent = (agent: Agent, showMachine: boolean) =>
    agent.kind === "thread" ? (
      <ThreadAgentRow
        shell={agent.shell}
        machine={machineOf(agent.shell.environmentId)}
        showMachine={showMachine}
      />
    ) : agent.kind === "task" ? (
      <TaskAgentRow
        row={agent.row}
        botRef={agent.sourceBotRef}
        machineOf={machineOf}
        workingStartedAt={agent.workingStartedAt}
        showMachine={showMachine}
      />
    ) : (
      <SyncedAgentRow
        agent={agent.agent}
        machine={machineOf(agent.agent.environmentId) ?? agent.machineLabel}
        showMachine={showMachine}
      />
    );
  const renderSettledAgent = (agent: Agent) =>
    agent.kind === "thread" ? (
      <SettledThreadAgentRow
        key={agent.key}
        shell={agent.shell}
        machine={showSettledMachine ? machineOf(agent.shell.environmentId) : null}
        settledAt={agent.settledAtIso}
      />
    ) : agent.kind === "task" ? (
      <SettledTaskAgentRow
        key={agent.key}
        row={agent.row}
        botRef={agent.sourceBotRef}
        machine={
          showSettledMachine
            ? (agent.row.subagent?.remoteChild?.label ??
              machineOf(agent.sourceBotRef.environmentId))
            : null
        }
        remoteTitle={agent.remoteTitle}
        settledAt={agent.settledAtIso}
      />
    ) : (
      <SettledSyncedAgentRow
        key={agent.key}
        agent={agent.agent}
        machine={machineOf(agent.agent.environmentId) ?? agent.machineLabel}
        settledAt={agent.settledAtIso}
      />
    );
  const renderTodoTree = (todo: BotTodo) => (
    <TodoTree
      key={todo.id}
      todo={todo}
      parent={null}
      depth={0}
      ancestorReviewGroupDepth={0}
      collapsed={collapsedTodos}
      expandedClosed={expandedClosedTodoIds}
      expandedGroups={expandedReviewGroupIds}
      onToggle={(targetTodo, reviewGroupDepth) => {
        if (isBotTodoCollapsedByDefault(targetTodo, reviewGroupDepth)) {
          toggleExpandedReviewGroup(targetTodo.id);
        } else if (todos !== null) {
          setCollapsedTodoIds(toggleCollapsedBotTodo(collapsedTodos, targetTodo.id, todos));
        }
      }}
      onToggleClosed={toggleExpandedClosedTodos}
      onContextMenu={(targetTodo, position, source) =>
        void openBotTodoContextMenu({
          botRef,
          todo: targetTodo,
          rawTodos,
          canDelete: canOperateTodos,
          position,
          source,
        })
      }
      canClose={canOperateTodos && !sendingTodoCloses}
      stagedCloseIds={stagedCloseDisplayIds}
      onCloseTodo={handleToggleCloseTodo}
      runs={
        workspaceRoot === null
          ? null
          : { botRef, workspaceRoot, revision, threadsById, tasksById, machineOf }
      }
    />
  );

  const needsYou = agentsIn("needsYou");
  const running = agentsIn("running");
  const mergeWaiting = agentsIn("mergeWaiting");
  const finished = agentsIn("finished");
  const settled = agentsIn("settled");

  const needsYouRepos = groupBotAgentsByRepository(needsYou, describeAgent);
  const runningRepos = groupBotAgentsByRepository(running, describeAgent);
  const mergeWaitingRepos = groupBotAgentsByRepository(mergeWaiting, describeAgent);
  const allFinishedRepos = groupBotAgentsByRepository(finished, describeAgent);
  const presentCodingRepoKeys = new Set<string>([
    ...needsYouRepos.map((group) => `needsYou:${group.key}`),
    ...runningRepos.map((group) => `running:${group.key}`),
    ...mergeWaitingRepos.map((group) => `mergeWaiting:${group.key}`),
    ...allFinishedRepos.map((group) => `finished:${group.key}`),
  ]);
  const toggleCodingRepo = (nodeKey: string) => {
    setCollapsedCodingRepoKeys(
      toggleCollapsedBotCodingRepo(collapsedCodingRepos, nodeKey, presentCodingRepoKeys),
    );
  };

  return (
    <>
      {remotePeers.map((peer) => (
        <PeerBotFamilyMount key={`${peer.environmentId}:${peer.threadId}`} peer={peer} />
      ))}
      <header
        // Level with the pane header beside it, which also drags the window.
        className={cn(
          "flex h-(--workspace-topbar-height) shrink-0 items-center gap-1 border-b border-border/60 px-1.5 md:h-(--bot-tab-height) wco:max-md:pr-(--workspace-native-controls-inset)",
          isElectron && "drag-region",
        )}
      >
        <ToggleGroup
          className="mr-auto"
          size="sm"
          aria-label={
            tokensSupported
              ? gt`Agents, questions, to-dos, and token usage`
              : gt`Agents, questions, and to-dos`
          }
          value={[tab]}
          onValueChange={(next) => {
            const value = next[0];
            if (isBotWorkTab(value)) setTab(value);
          }}
        >
          <ToggleGroupItem value="coding">
            {gt({ context: "tab, the threads and tasks the bot started" })`Coding`}
            {needsYou.length > 0 ? <WaitingCount count={needsYou.length} /> : null}
          </ToggleGroupItem>
          <ToggleGroupItem value="questions">
            {gt({ context: "tab, the bot's questions for the user" })`Questions`}
            {questions.waiting > 0 ? <WaitingCount count={questions.waiting} /> : null}
          </ToggleGroupItem>
          <ToggleGroupItem value="todos">
            {gt({ context: "tab, the bot's to-do list" })`To-dos`}
            {reviewCount > 0 ? <WaitingCount count={reviewCount} /> : null}
          </ToggleGroupItem>
          {tokensSupported ? (
            <SharedTooltipTrigger
              label={gt({ context: "tab, the tokens the bot room used" })`Tokens`}
              side="bottom"
              render={
                <ToggleGroupItem
                  value="tokens"
                  aria-label={gt({ context: "tab, the tokens the bot room used" })`Tokens`}
                />
              }
            >
              <ChartNoAxesColumnIcon />
            </SharedTooltipTrigger>
          ) : null}
        </ToggleGroup>
        {tab === "questions" ? (
          <ReadAgainButton file={questions.file} label={gt`Read the questions again`} />
        ) : tab === "todos" ? (
          <ReadAgainButton file={todoFile} label={gt`Read the to-do list again`} />
        ) : null}
        <SharedTooltipTrigger
          render={<span className="flex shrink-0" />}
          label={gt`Agents, questions, and to-dos`}
          side="bottom"
        >
          <Toggle
            ref={receiveToggleFocus}
            variant="ghost"
            size="xs"
            pressed
            onPressedChange={(_pressed, details) => {
              handOffToggleFocus(details.event);
              onClose();
            }}
            aria-label={gt`Toggle agents, questions, and to-dos`}
          >
            <PanelRightIcon className="size-3.5" />
          </Toggle>
        </SharedTooltipTrigger>
      </header>
      <div className="min-h-0 flex-1 overflow-hidden">
        <div
          className={cn(
            "flex h-full w-[400%] transition-[translate] duration-300 ease-out motion-reduce:transition-none",
            tab === "questions" && "-translate-x-1/4",
            tab === "todos" && "-translate-x-1/2",
            tab === "tokens" && "-translate-x-3/4",
          )}
        >
          <BoardTab shown={tab === "coding"}>
            {needsYou.length > 0 ? (
              <Section title={gt`Waiting on you`} count={needsYou.length}>
                <CodingRepoTreeList
                  sectionKey="needsYou"
                  groups={needsYouRepos}
                  collapsed={collapsedCodingRepos}
                  onToggle={toggleCodingRepo}
                  renderAgent={renderTreeAgent}
                />
              </Section>
            ) : null}
            {running.length > 0 ? (
              <Section
                title={gt({ context: "agents that are working now" })`Running`}
                count={running.length}
              >
                <CodingRepoTreeList
                  sectionKey="running"
                  groups={runningRepos}
                  collapsed={collapsedCodingRepos}
                  onToggle={toggleCodingRepo}
                  renderAgent={renderTreeAgent}
                />
              </Section>
            ) : null}
            {mergeWaiting.length > 0 ? (
              <Section title={gt`Waiting for merge`} count={mergeWaiting.length}>
                <CodingRepoTreeList
                  sectionKey="mergeWaiting"
                  groups={mergeWaitingRepos}
                  collapsed={collapsedCodingRepos}
                  onToggle={toggleCodingRepo}
                  renderAgent={renderTreeAgent}
                />
              </Section>
            ) : null}
            {finished.length > 0 ? (
              <CappedCodingRepoSection
                title={gt`Finished agents`}
                items={finished}
                describeAgent={describeAgent}
                collapsed={collapsedCodingRepos}
                onToggle={toggleCodingRepo}
                renderAgent={renderTreeAgent}
              />
            ) : null}
            {settled.length > 0 ? (
              <SettledAgentsSection items={settled} render={renderSettledAgent} />
            ) : null}
            {botShell === null ? null : botGroupIds.size === 0 && agents.length === 0 ? (
              <Note>
                <T>
                  Threads the bot starts are listed here once it has a thread group. Turn on Thread
                  groups to get one.
                </T>
              </Note>
            ) : agents.length === 0 ? (
              <Note>
                <T>The bot has started no agents yet.</T>
              </Note>
            ) : null}
          </BoardTab>
          <BotQuestionsTab
            shown={tab === "questions"}
            botRef={botRef}
            botShell={botShell}
            questions={questions}
          />
          <BoardTab
            shown={tab === "todos"}
            footer={
              stagedCloseCount === 0 && todoCloseFailure === null ? null : (
                <div className="shrink-0 border-t border-border/60 p-1.5">
                  {todoCloseFailure === null ? null : (
                    <p role="alert" className="px-2 pb-1.5 text-2xs text-destructive-foreground">
                      {todoCloseFailure}
                    </p>
                  )}
                  {stagedCloseCount > 0 ? (
                    <div className="flex items-center gap-1.5">
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={sendingTodoCloses}
                        onClick={handleDiscardStagedCloses}
                      >
                        {gt({
                          context: "verb, discard staged review to-do closes without sending",
                        })`Don't send`}
                      </Button>
                      <div className="min-w-0 flex-1">
                        <Button
                          size="sm"
                          className="w-full"
                          disabled={!canOperateTodos || sendingTodoCloses}
                          onClick={handleSendStagedCloses}
                        >
                          {sendingTodoCloses ? <Spinner size="xs" /> : <SendIcon aria-hidden />}
                          {gt({
                            context:
                              "button label, send batched close message for staged review to-dos",
                          })`${plural(
                            { count: stagedCloseCount },
                            {
                              one: part`Send ${{ count: stagedCloseCount }}`,
                              other: part`Send ${{ count: stagedCloseCount }}`,
                            },
                          )}`}
                        </Button>
                      </div>
                    </div>
                  ) : null}
                </div>
              )
            }
          >
            {todos !== null && todos.open.length > 0 ? (
              <Section
                title={gt({
                  context: "section title, the to-dos not done or cancelled yet",
                })`Open to-dos`}
                count={openBotTodoCount(countBotTodos(todos.open))}
              >
                {todos.open.map(renderTodoTree)}
              </Section>
            ) : null}
            {todos !== null && todos.review.length > 0 ? (
              <Section
                title={gt({
                  context: "section title, finished to-dos waiting for the user to check and close",
                })`Waiting for review`}
                count={countReviewBotTodosInTrees(todos.review)}
                action={
                  <Button
                    size="micro"
                    variant={allReviewStaged ? "secondary" : "outline"}
                    aria-pressed={allReviewStaged}
                    disabled={!canOperateTodos || sendingTodoCloses}
                    onClick={handleToggleAllReviewCloses}
                  >
                    {allReviewStaged
                      ? gt({
                          context: "verb, unstage every review to-do marked to close",
                        })`Undo all`
                      : gt({ context: "verb, close every to-do waiting for review" })`Close all`}
                  </Button>
                }
              >
                {todos.review.map(renderTodoTree)}
              </Section>
            ) : null}
            {todos !== null && todos.closed.length > 0 ? (
              <CappedSection
                title={gt`Closed to-dos`}
                count={countClosedBotTodosInTrees(todos.closed)}
                items={todos.closed}
                render={renderTodoTree}
              />
            ) : null}
            {todos !== null ? (
              todos.open.length + todos.review.length + todos.closed.length === 0 ? (
                <Note>
                  <T>The to-do list is empty.</T>
                </Note>
              ) : null
            ) : file === null ? (
              todoFile.error === null ? null : (
                <Note>
                  <T>Could not read the to-do list.</T>
                </Note>
              )
            ) : (
              <Note>
                {file.exists === false ? (
                  <T>The bot folder has no to-do list.</T>
                ) : (
                  <T>The to-do list has a format this version cannot read.</T>
                )}
              </Note>
            )}
          </BoardTab>
          <BoardTab shown={tab === "tokens"}>
            {tokensSupported ? <BotTokenUsageTab target={target} /> : null}
          </BoardTab>
        </div>
      </div>
    </>
  );
}

/** One tab's list. All tabs stay mounted, so each keeps its scroll and its open sections. */
function BoardTab({
  shown,
  footer,
  children,
}: {
  readonly shown: boolean;
  readonly footer?: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <div inert={!shown} className="flex h-full w-1/4 flex-col">
      <div className="min-h-0 flex-1">
        <ScrollArea scrollFade>
          <div className="flex flex-col gap-1 p-1.5">{children}</div>
        </ScrollArea>
      </div>
      {footer}
    </div>
  );
}

function ReadAgainButton({
  file,
  label,
}: {
  readonly file: { readonly isPending: boolean; readonly refresh: () => void };
  readonly label: string;
}) {
  return (
    <>
      {file.isPending ? <Spinner size="xs" tone="muted" /> : null}
      <SharedTooltipTrigger
        label={label}
        side="bottom"
        render={<Button size="icon-xs" variant="ghost" aria-label={label} onClick={file.refresh} />}
      >
        <RefreshCwIcon />
      </SharedTooltipTrigger>
    </>
  );
}

function Note({ children }: { readonly children: ReactNode }) {
  return <p className="px-2 py-3 text-xs text-muted-foreground">{children}</p>;
}

function Section({
  title,
  count,
  action,
  defaultExpanded = true,
  children,
}: {
  readonly title: string;
  readonly count: number;
  readonly action?: ReactNode;
  readonly defaultExpanded?: boolean;
  readonly children: ReactNode;
}) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  return (
    <section>
      <div className={cn("flex items-center gap-1", action !== undefined && "pe-2")}>
        <div className="min-w-0 flex-1">
          <CollapsibleSectionHeader
            expanded={expanded}
            variant="panel"
            accessory={<span className="shrink-0 text-2xs tabular-nums">{count}</span>}
            onClick={() => setExpanded(!expanded)}
          >
            {title}
          </CollapsibleSectionHeader>
        </div>
        {action}
      </div>
      {expanded ? <ul className="m-0 flex list-none flex-col p-0">{children}</ul> : null}
    </section>
  );
}

/** A list that only grows, shown a page at a time and closed until asked for unless told. */
function CappedSection<A>({
  title,
  count,
  items,
  render,
  defaultExpanded = false,
}: {
  readonly title: string;
  /** What the header counts, when it is not the items. */
  readonly count?: number;
  readonly items: ReadonlyArray<A>;
  readonly render: (item: A) => ReactNode;
  readonly defaultExpanded?: boolean;
}) {
  const gt = useGT();
  const [limit, setLimit] = useState(CLOSED_LIST_LIMIT);
  const hidden = items.length - limit;
  return (
    <Section title={title} count={count ?? items.length} defaultExpanded={defaultExpanded}>
      {items.slice(0, limit).map(render)}
      {hidden > 0 ? (
        <li className="flex justify-center py-1">
          <Button size="xs" variant="ghost" onClick={() => setLimit(limit + CLOSED_LIST_LIMIT)}>
            {gt`Show ${{ count: Math.min(hidden, CLOSED_LIST_LIMIT) }} more`}
          </Button>
        </li>
      ) : null}
    </Section>
  );
}

function SettledAgentsSection({
  items,
  render,
}: {
  readonly items: ReadonlyArray<Agent>;
  readonly render: (agent: Agent) => ReactNode;
}) {
  const gt = useGT();
  const nowMinute = useNowMinute();
  const [showAll, setShowAll] = useState(false);
  const nowMs = Date.parse(`${nowMinute}:00.000Z`);
  const settled = partitionBotSettledAgents(items, { nowMs });
  const shown = showAll ? settled.all : settled.visible;
  return (
    <Section
      title={gt({ context: "sidebar section" })`Settled`}
      count={settled.all.length}
      defaultExpanded
    >
      {shown.map(render)}
      {!showAll && settled.hidden.length > 0 ? (
        <li className="list-none">
          <button
            type="button"
            className="flex w-full min-w-0 cursor-pointer items-center rounded-md px-2 py-1 text-left text-xs text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
            onClick={() => setShowAll(true)}
          >
            {gt`Show ${{ count: settled.hidden.length }} more`}
          </button>
        </li>
      ) : null}
    </Section>
  );
}

const TREE_ROW_CLASS =
  "flex w-full min-w-0 cursor-pointer flex-col gap-0.5 rounded-md px-1.5 py-1 text-left transition-colors hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70 disabled:cursor-default disabled:hover:bg-transparent";
const SETTLED_ROW_CLASS =
  "flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-left text-xs font-normal text-muted-foreground/80 transition-colors hover:bg-accent/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70 disabled:cursor-default disabled:hover:bg-transparent disabled:hover:text-muted-foreground/80";
const CHIP_CLASS =
  "inline-flex max-w-full min-w-0 cursor-pointer items-center gap-1 rounded-md border border-border/70 px-1.5 py-0.5 text-2xs text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70";

type AgentStatusBadge = {
  readonly label: string;
  readonly className: string;
};

function AgentTime({ agent }: { readonly agent: Agent }) {
  if (agent.kind === "synced") {
    return <RelativeTimeLabel timestamp={agent.agent.activityAt} />;
  }
  if (agent.kind === "thread") {
    return agent.group === "running" ? (
      <WorkingDuration
        environmentId={agent.shell.environmentId}
        startedAt={resolveThreadWorkingStartedAt(agent.shell)}
      />
    ) : (
      <RelativeTimeLabel timestamp={agent.shell.latestRun?.completedAt ?? agent.shell.updatedAt} />
    );
  }
  return agent.row.active ? (
    <WorkingDuration
      environmentId={
        agent.row.subagent?.remoteChild?.environmentId ?? agent.sourceBotRef.environmentId
      }
      startedAt={agent.workingStartedAt ?? isoOf(agent.row.startedAt)}
    />
  ) : (
    <RelativeTimeLabel timestamp={isoOf(agent.row.completedAt ?? agent.row.updatedAt)} />
  );
}

function CodingRepoTreeList({
  sectionKey,
  groups,
  collapsed,
  onToggle,
  renderAgent,
  dimmed = false,
}: {
  readonly sectionKey: Exclude<BotAgentGroup, "settled">;
  readonly groups: ReadonlyArray<BotCodingRepoGroup<Agent>>;
  readonly collapsed: ReadonlySet<string>;
  readonly onToggle: (nodeKey: string) => void;
  readonly renderAgent: (agent: Agent, showMachine: boolean) => ReactNode;
  readonly dimmed?: boolean;
}) {
  const gt = useGT();
  const otherTasksLabel = gt({
    context: "repository tree bucket for agents with no repository",
  })`Other tasks`;
  return (
    <>
      {groups.map((group) => {
        const nodeKey = `${sectionKey}:${group.key}`;
        const expanded = !collapsed.has(nodeKey);
        const repoLabel = group.name ?? otherTasksLabel;
        const firstMachine = group.machines[0] ?? null;
        const machineSummary =
          firstMachine === null
            ? null
            : group.machines.length > 1
              ? gt({
                  context: "machine list summary on a repository header, e.g. mbp-m3 +1",
                })`${{ machine: firstMachine }} +${{ count: group.machines.length - 1 }}`
              : firstMachine;
        const newest = group.items[0];
        return (
          <li key={nodeKey} className={cn("list-none", !expanded && "mb-1")}>
            <button
              type="button"
              aria-expanded={expanded}
              className="grid h-7.5 w-full cursor-pointer grid-cols-[12px_16px_minmax(0,1fr)_1.5rem_3.25rem] items-center gap-1.5 rounded-md bg-muted/80 px-1.5 text-left transition-colors hover:bg-accent/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
              onClick={() => onToggle(nodeKey)}
            >
              <ChevronRightIcon
                aria-hidden
                className={cn(
                  "size-3 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none",
                  expanded && "rotate-90",
                )}
              />
              {group.project !== null ? (
                <ProjectFavicon
                  project={group.project}
                  fallbackProjects={group.fallbackProjects}
                  className={cn("pointer-events-none size-4 shrink-0", dimmed && "opacity-60")}
                />
              ) : (
                <FolderCodeIcon
                  aria-hidden
                  className={cn("size-3.5 shrink-0 text-muted-foreground", dimmed && "opacity-60")}
                />
              )}
              <span className="flex min-w-0 items-baseline gap-1.5 overflow-hidden">
                <span
                  className={cn(
                    "min-w-0 truncate text-xs",
                    dimmed
                      ? "font-medium text-muted-foreground"
                      : "font-semibold text-foreground/90",
                  )}
                >
                  {repoLabel}
                </span>
                {machineSummary === null ? null : (
                  <span className="max-w-24 shrink-0 truncate text-3xs text-muted-foreground">
                    {machineSummary}
                  </span>
                )}
              </span>
              <span className="text-right text-2xs text-muted-foreground tabular-nums">
                {group.items.length}
              </span>
              <span className="truncate text-right text-2xs text-muted-foreground tabular-nums">
                {newest === undefined ? null : <AgentTime agent={newest} />}
              </span>
            </button>
            {expanded ? (
              <ul className="ms-3 mt-0.5 mb-1.5 flex list-none flex-col p-0">
                {group.items.map((agent, index) => {
                  const isLast = index === group.items.length - 1;
                  return (
                    <li
                      key={agent.key}
                      className={cn(
                        "relative list-none ps-3.5 before:pointer-events-none before:absolute before:top-0 before:left-0 before:w-px before:bg-border after:pointer-events-none after:absolute after:top-3.5 after:left-0 after:h-px after:w-2.5 after:bg-border",
                        isLast ? "before:h-3.5" : "before:bottom-0",
                      )}
                    >
                      {renderAgent(agent, group.hasMultipleMachines)}
                    </li>
                  );
                })}
              </ul>
            ) : null}
          </li>
        );
      })}
    </>
  );
}

function CappedCodingRepoSection({
  title,
  items,
  describeAgent,
  collapsed,
  onToggle,
  renderAgent,
}: {
  readonly title: string;
  readonly items: ReadonlyArray<Agent>;
  readonly describeAgent: (agent: Agent) => {
    readonly project: EnvironmentProject | null;
    readonly machine: string | null;
  };
  readonly collapsed: ReadonlySet<string>;
  readonly onToggle: (nodeKey: string) => void;
  readonly renderAgent: (agent: Agent, showMachine: boolean) => ReactNode;
}) {
  const gt = useGT();
  const [limit, setLimit] = useState(CLOSED_LIST_LIMIT);
  const hidden = items.length - limit;
  const groups = groupBotAgentsByRepository(items.slice(0, limit), describeAgent);
  return (
    <Section title={title} count={items.length} defaultExpanded>
      <CodingRepoTreeList
        sectionKey="finished"
        groups={groups}
        collapsed={collapsed}
        onToggle={onToggle}
        renderAgent={renderAgent}
        dimmed
      />
      {hidden > 0 ? (
        <li className="flex justify-center py-1">
          <Button size="xs" variant="ghost" onClick={() => setLimit(limit + CLOSED_LIST_LIMIT)}>
            {gt`Show ${{ count: Math.min(hidden, CLOSED_LIST_LIMIT) }} more`}
          </Button>
        </li>
      ) : null}
    </Section>
  );
}

function SettledAgentRow(props: {
  readonly title: string;
  readonly machine: string | null;
  readonly settledAt: string | null;
  readonly onOpen: (() => void) | null;
}) {
  return (
    <li className="list-none">
      <button
        type="button"
        className={SETTLED_ROW_CLASS}
        disabled={props.onOpen === null}
        onClick={props.onOpen ?? undefined}
      >
        <span className="min-w-0 flex-1 truncate">{props.title}</span>
        {props.machine === null ? null : (
          <span className="max-w-20 shrink-0 truncate text-2xs text-muted-foreground/60">
            {props.machine}
          </span>
        )}
        {props.settledAt === null ? null : (
          <span className="shrink-0 text-2xs text-muted-foreground/60 tabular-nums">
            <RelativeTimeLabel timestamp={props.settledAt} />
          </span>
        )}
      </button>
    </li>
  );
}

function SettledThreadAgentRow({
  shell,
  machine,
  settledAt,
}: {
  readonly shell: EnvironmentThreadShell;
  readonly machine: string | null;
  readonly settledAt: string | null;
}) {
  const navigate = useNavigate();
  return (
    <SettledAgentRow
      title={shell.title}
      machine={machine}
      settledAt={settledAt}
      onOpen={() => {
        closeBotPane();
        void navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(scopeThreadRef(shell.environmentId, shell.id)),
        });
      }}
    />
  );
}

function SettledTaskAgentRow({
  row,
  botRef,
  machine,
  remoteTitle,
  settledAt,
}: {
  readonly row: ThreadSubagentOverviewRow;
  readonly botRef: ScopedThreadRef;
  readonly machine: string | null;
  readonly remoteTitle: string | null;
  readonly settledAt: string | null;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const { subagent, childShell, childThreadId } = row;
  const remote = subagent?.remoteChild;
  const title =
    childShell?.title.trim() || remoteTitle?.trim() || subagent?.title?.trim() || gt`Subagent`;
  const remoteOpener = useLinkedThreadOpener(botRef, remote, title);
  return (
    <SettledAgentRow
      title={title}
      machine={machine}
      settledAt={settledAt}
      onOpen={
        remote !== undefined
          ? remoteOpener === null
            ? null
            : () => {
                closeBotPane();
                remoteOpener.open("main");
              }
          : childThreadId === null
            ? null
            : () => {
                closeBotPane();
                void navigate({
                  to: "/$environmentId/$threadId",
                  params: buildThreadRouteParams(
                    scopeThreadRef(botRef.environmentId, childThreadId),
                  ),
                });
              }
      }
    />
  );
}

function SettledSyncedAgentRow({
  agent,
  machine,
  settledAt,
}: {
  readonly agent: BotSyncedCodingAgent;
  readonly machine: string | null;
  readonly settledAt: string | null;
}) {
  const gt = useGT();
  const offlineLabel = gt({ context: "machine status when disconnected" })`Offline`;
  const machineLabel = machine === null ? offlineLabel : `${machine} · ${offlineLabel}`;
  return (
    <SettledAgentRow
      title={agent.title}
      machine={machineLabel}
      settledAt={settledAt}
      onOpen={null}
    />
  );
}

function SyncedAgentRow({
  agent,
  machine,
  showMachine,
}: {
  readonly agent: BotSyncedCodingAgent;
  readonly machine: string | null;
  readonly showMachine: boolean;
}) {
  const gt = useGT();
  return (
    <AgentRow
      compact={false}
      icon={<TopStatusIcon icon="connection" className="text-muted-foreground" />}
      statusBadge={{
        label: gt({ context: "compact status pill on a coding tree row" })`Offline`,
        className: "bg-muted text-muted-foreground",
      }}
      dimmed={agent.group === "finished" || agent.group === "settled"}
      title={agent.title}
      meta={[showMachine ? machine : null, modelName(agent.model)]}
      time={<RelativeTimeLabel timestamp={agent.activityAt} />}
      badge={
        agent.pullRequest === null ? null : (
          <span className="flex shrink-0 items-center gap-0.5 text-2xs text-muted-foreground tabular-nums">
            {agent.pullRequest.state === "open" ||
            agent.pullRequest.state === "closed" ||
            agent.pullRequest.state === "merged" ? (
              <ChangeRequestStatusIcon
                state={agent.pullRequest.state}
                isDraft={agent.pullRequest.isDraft}
                className="size-3"
              />
            ) : null}
            #{agent.pullRequest.number}
          </span>
        )
      }
      onOpen={null}
    />
  );
}

/** One agent, as a tree child row in Coding or as a compact chip under its to-do. */
function AgentRow(props: {
  readonly compact: boolean;
  readonly icon: ReactNode;
  readonly statusBadge?: AgentStatusBadge;
  readonly dimmed?: boolean;
  readonly title: string;
  readonly meta: ReadonlyArray<string | null>;
  readonly time: ReactNode;
  readonly badge?: ReactNode;
  readonly failure?: { readonly reason: string; readonly className: string } | null;
  readonly onOpen: (() => void) | null;
}) {
  if (props.compact) {
    return (
      <button
        type="button"
        className={CHIP_CLASS}
        disabled={props.onOpen === null}
        onClick={props.onOpen ?? undefined}
      >
        {props.icon}
        <span className="min-w-0 truncate">{props.title}</span>
        {props.badge}
      </button>
    );
  }
  const meta = props.meta.filter((part) => part !== null).join(" · ");
  return (
    <button
      type="button"
      className={TREE_ROW_CLASS}
      disabled={props.onOpen === null}
      onClick={props.onOpen ?? undefined}
    >
      <span className="flex min-w-0 items-center gap-1.5">
        {props.statusBadge ? (
          <span
            className={cn(
              "shrink-0 rounded-xs px-1 py-0.5 text-3xs leading-none font-semibold",
              props.statusBadge.className,
            )}
          >
            {props.statusBadge.label}
          </span>
        ) : (
          <span className="flex h-5 shrink-0 items-center">{props.icon}</span>
        )}
        <span
          className={cn(
            "min-w-0 flex-1 truncate text-xs/5",
            props.dimmed ? "font-normal text-muted-foreground" : "font-medium text-foreground",
          )}
        >
          {props.title}
        </span>
        {props.badge}
      </span>
      <span className="flex min-w-0 items-center gap-1.5 text-2xs text-muted-foreground">
        <span className="min-w-0 flex-1 truncate">{meta}</span>
        <span className="shrink-0 tabular-nums">{props.time}</span>
      </span>
      {props.failure ? (
        <SharedTooltipTrigger
          render={
            <span className={cn("min-w-0 truncate text-2xs", props.failure.className)}>
              {props.failure.reason}
            </span>
          }
          label={props.failure.reason}
        />
      ) : null}
    </button>
  );
}

function resolveThreadStatusBadge(
  gt: ReturnType<typeof useGT>,
  agent: ReturnType<typeof botThreadAgent>,
  unread: boolean,
): AgentStatusBadge {
  switch (agent.status) {
    case "approval":
      return {
        label: gt({ context: "compact status pill on a coding tree row" })`Approval`,
        className: "bg-warning-surface text-warning-foreground",
      };
    case "input":
      return {
        label: gt({ context: "compact status pill on a coding tree row" })`Input`,
        className: "bg-warning-surface text-warning-foreground",
      };
    case "action":
      return {
        label: gt({ context: "compact status pill on a coding tree row" })`Needs you`,
        className: "bg-warning-surface text-warning-foreground",
      };
    case "request":
      return {
        label: gt({ context: "compact status pill on a coding tree row" })`Request`,
        className: "bg-guest-surface text-guest-foreground",
      };
    case "limited":
      return {
        label: gt({ context: "compact status pill on a coding tree row" })`Limited`,
        className: "bg-warning-surface text-warning-foreground",
      };
    case "failed":
      return {
        label: gt({ context: "compact status pill on a coding tree row" })`Failed`,
        className: "bg-error-surface text-error-foreground",
      };
    case "preparing":
      return {
        label: gt({ context: "compact status pill on a coding tree row" })`Starting`,
        className: "bg-info/14 text-info-foreground",
      };
    case "working":
      return {
        label: gt({ context: "compact status pill on a coding tree row" })`Running`,
        className: "bg-info/14 text-info-foreground",
      };
    case "waiting":
      return {
        label: gt({ context: "compact status pill on a coding tree row" })`Waiting`,
        className: "bg-accent text-muted-foreground",
      };
    case "connecting":
    case "reconnecting":
      return {
        label: gt({ context: "compact status pill on a coding tree row" })`Connecting`,
        className: "bg-accent text-muted-foreground",
      };
    case "offline":
      return {
        label: gt({ context: "compact status pill on a coding tree row" })`Offline`,
        className: "bg-accent text-muted-foreground",
      };
    case "ready":
      if (agent.group === "mergeWaiting") {
        return {
          label: gt({ context: "compact status pill on a coding tree row" })`Merge`,
          className: "bg-info/14 text-info-foreground",
        };
      }
      return {
        label: gt({ context: "compact status pill on a coding tree row" })`Done`,
        className: unread
          ? "bg-success/14 text-success-foreground"
          : "bg-accent text-muted-foreground",
      };
  }
}

function ThreadAgentRow({
  shell,
  machine,
  showMachine = true,
  compact = false,
}: {
  readonly shell: EnvironmentThreadShell;
  readonly machine: string | null;
  readonly showMachine?: boolean;
  readonly compact?: boolean;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const agent = botThreadAgent(shell);
  const unread = hasUnseenCompletion(shell);
  const topStatus =
    agent.status === "connecting" || agent.status === "reconnecting" || agent.status === "offline"
      ? { icon: "connection" as const, className: "text-muted-foreground" }
      : resolveThreadStatusPresentation(gt, {
          status: agent.status,
          goal: shell.goal?.status === "active",
          woke: false,
          unread,
        });
  const pullRequest = resolveThreadCurrentPullRequestLink(shell.pullRequests);
  const working = agent.group === "running";
  return (
    <AgentRow
      compact={compact}
      icon={
        <TopStatusIcon
          icon={topStatus?.icon ?? "done"}
          className={topStatus?.className ?? "text-muted-foreground/60"}
        />
      }
      statusBadge={resolveThreadStatusBadge(gt, agent, unread)}
      dimmed={agent.group === "finished"}
      title={shell.title}
      meta={[showMachine ? machine : null, modelName(shell.modelSelection.model), shell.branch]}
      failure={
        agent.failure === null || topStatus === null
          ? null
          : { reason: agent.failure, className: topStatus.className }
      }
      time={
        working ? (
          <WorkingDuration
            environmentId={shell.environmentId}
            startedAt={resolveThreadWorkingStartedAt(shell)}
          />
        ) : (
          <RelativeTimeLabel timestamp={shell.latestRun?.completedAt ?? shell.updatedAt} />
        )
      }
      badge={
        pullRequest === null ? null : (
          <span className="flex shrink-0 items-center gap-0.5 text-2xs text-muted-foreground tabular-nums">
            {pullRequest.snapshot === null ? null : (
              <ChangeRequestStatusIcon
                state={pullRequest.snapshot.state}
                isDraft={pullRequest.snapshot.isDraft}
                className="size-3"
              />
            )}
            #{pullRequest.number}
          </span>
        )
      }
      onOpen={() => {
        closeBotPane();
        void navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(scopeThreadRef(shell.environmentId, shell.id)),
        });
      }}
    />
  );
}

function TaskAgentRow({
  row,
  botRef,
  machineOf,
  workingStartedAt,
  showMachine = true,
  compact = false,
}: {
  readonly row: ThreadSubagentOverviewRow;
  readonly botRef: ScopedThreadRef;
  readonly machineOf: (environmentId: EnvironmentId) => string | null;
  readonly workingStartedAt?: string | null;
  readonly showMachine?: boolean;
  readonly compact?: boolean;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const { subagent, childShell, childThreadId } = row;
  const remote = subagent?.remoteChild;
  const title = childShell?.title.trim() || subagent?.title?.trim() || gt`Subagent`;
  const remoteOpener = useLinkedThreadOpener(botRef, remote, title);
  const request = childShell === null ? null : subagentRequest(childShell);
  const openLocal = (threadId: ThreadId) => () => {
    closeBotPane();
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(botRef.environmentId, threadId)),
    });
  };
  const statusBadge: AgentStatusBadge =
    request !== null
      ? {
          label:
            request === "approval"
              ? gt({ context: "compact status pill on a coding tree row" })`Approval`
              : gt({ context: "compact status pill on a coding tree row" })`Input`,
          className: "bg-warning-surface text-warning-foreground",
        }
      : row.active
        ? {
            label: gt({ context: "compact status pill on a coding tree row" })`Running`,
            className: "bg-info/14 text-info-foreground",
          }
        : row.status === "failed"
          ? {
              label: gt({ context: "compact status pill on a coding tree row" })`Failed`,
              className: "bg-error-surface text-error-foreground",
            }
          : {
              label: gt({ context: "compact status pill on a coding tree row" })`Done`,
              className: "bg-accent text-muted-foreground",
            };
  return (
    <AgentRow
      compact={compact}
      icon={
        request !== null ? (
          <TopStatusIcon
            icon={request === "approval" ? "approval" : "input"}
            className="text-warning-foreground"
          />
        ) : row.active ? (
          <TopStatusIcon icon="working" className="text-info-foreground" />
        ) : row.status === "failed" ? (
          <TopStatusIcon icon="failed" className="text-error-foreground" />
        ) : (
          <TopStatusIcon icon="done" className="text-muted-foreground/60" />
        )
      }
      statusBadge={statusBadge}
      dimmed={!row.active && request === null && row.status !== "failed"}
      title={title}
      meta={[
        showMachine
          ? (remote?.label ?? machineOf(remote?.environmentId ?? botRef.environmentId))
          : null,
        modelName(subagent?.executedModel ?? subagent?.model ?? childShell?.modelSelection.model),
      ]}
      time={
        row.active ? (
          <WorkingDuration
            environmentId={remote?.environmentId ?? botRef.environmentId}
            startedAt={workingStartedAt ?? isoOf(row.startedAt)}
          />
        ) : (
          <RelativeTimeLabel timestamp={isoOf(row.completedAt ?? row.updatedAt)} />
        )
      }
      onOpen={
        remote !== undefined
          ? remoteOpener === null
            ? null
            : () => {
                closeBotPane();
                remoteOpener.open("main");
              }
          : childThreadId === null
            ? null
            : openLocal(childThreadId)
      }
    />
  );
}

const TODO_TONES: Readonly<Record<KnownBotTodoStatus, string>> = {
  open: "text-muted-foreground/60",
  doing: "text-info-foreground",
  waiting: "text-warning-foreground",
  review: "text-warning-foreground",
  done: "text-muted-foreground/60",
  cancelled: "text-muted-foreground/60",
};

const todoToneOf = (status: BotTodoStatus) =>
  isKnownBotTodoStatus(status) ? TODO_TONES[status] : "text-muted-foreground/60";

function TodoStatusIcon({
  status,
  className,
}: {
  readonly status: BotTodoStatus;
  readonly className?: string;
}) {
  switch (status) {
    case "open":
      return <CircleIcon aria-hidden className={className} />;
    case "doing":
      return <CircleDotIcon aria-hidden className={className} />;
    case "waiting":
      return <CirclePauseIcon aria-hidden className={className} />;
    case "review":
      return <EyeIcon aria-hidden className={className} />;
    case "done":
      return <CircleCheckIcon aria-hidden className={className} />;
    case "cancelled":
      return <CircleXIcon aria-hidden className={className} />;
    default:
      return <CircleDashedIcon aria-hidden className={className} />;
  }
}

/** A to-do and, unless it is collapsed, the to-dos under it, at any depth. */
function TodoTree(props: {
  readonly todo: BotTodo;
  readonly parent: BotTodo | null;
  readonly depth: number;
  readonly ancestorReviewGroupDepth: number;
  readonly collapsed: ReadonlySet<string>;
  readonly expandedClosed: ReadonlySet<string>;
  readonly expandedGroups: ReadonlySet<string>;
  readonly onToggle: (todo: BotTodo, reviewGroupDepth: number) => void;
  readonly onToggleClosed: (id: string) => void;
  readonly onContextMenu: (
    todo: BotTodo,
    position: { readonly x: number; readonly y: number },
    source: ContextMenuSource,
  ) => void;
  readonly canClose: boolean;
  readonly stagedCloseIds: ReadonlySet<string>;
  readonly onCloseTodo: (todo: BotTodo) => void;
  /** What open to-dos look their agents up in, or null while the bot folder is unknown. */
  readonly runs: Omit<ComponentProps<typeof TodoRuns>, "todoId"> | null;
}) {
  const gt = useGT();
  const {
    todo,
    depth,
    ancestorReviewGroupDepth,
    collapsed,
    expandedClosed,
    expandedGroups,
    onToggle,
    onToggleClosed,
    onContextMenu,
    canClose,
    stagedCloseIds,
    onCloseTodo,
    runs,
  } = props;
  const hasChildren = todo.children.length > 0;
  const reviewGroupDepth = todo.reviewGroup ? ancestorReviewGroupDepth + 1 : 0;
  const nextAncestorReviewGroupDepth = todo.reviewGroup
    ? reviewGroupDepth
    : ancestorReviewGroupDepth;
  const insideReviewGroup = nextAncestorReviewGroupDepth > 0;
  const effectiveMaxIndent = insideReviewGroup
    ? Math.min(TODO_INDENT_LEVELS, BOT_TODO_MAX_REVIEW_GROUP_DEPTH)
    : TODO_INDENT_LEVELS;
  const expanded =
    hasChildren && !isBotTodoCollapsed(todo, collapsed, expandedGroups, reviewGroupDepth);
  const deletable = canDeleteBotTodo(todo);
  const closeable = canCloseBotTodo(todo);
  const stagedClose = closeable && stagedCloseIds.has(todo.id);
  const presentation = resolveBotTodoRowPresentation({
    todo,
    depth,
    parent: props.parent,
    reviewGroupDepth,
    insideReviewGroup,
    maxIndentLevels: TODO_INDENT_LEVELS,
  });
  const { active, closed, closedCount } = partitionBotTodoChildren(todo);
  const closedExpanded = expandedClosed.has(todo.id);
  const under = presentation.parentLabel;
  const closedGroupPresentation =
    closed.length > 0
      ? resolveClosedTodoGroupRowPresentation({
          parent: todo,
          depth: depth + 1,
          insideReviewGroup,
          maxIndentLevels: TODO_INDENT_LEVELS,
        })
      : null;
  const handleContextMenu = deletable
    ? (position: { readonly x: number; readonly y: number }, source: ContextMenuSource) =>
        onContextMenu(todo, position, source)
    : undefined;
  return (
    <li className="list-none">
      {presentation.reviewGroupLevel !== null ? (
        <ReviewGroupRow
          todo={todo}
          level={presentation.reviewGroupLevel}
          depthClamped={presentation.depthClamped}
          under={under}
          count={reviewGroupItemCount(todo)}
          expanded={expanded}
          onToggle={() => onToggle(todo, reviewGroupDepth)}
          onContextMenu={handleContextMenu}
          canClose={canClose}
          stagedClose={stagedClose}
          onClose={closeable ? () => onCloseTodo(todo) : undefined}
        >
          {expanded && runs !== null ? <TodoRuns {...runs} todoId={todo.id} /> : null}
        </ReviewGroupRow>
      ) : (
        <TodoRow
          todo={todo}
          under={under}
          onContextMenu={handleContextMenu}
          canClose={canClose}
          stagedClose={stagedClose}
          onClose={closeable ? () => onCloseTodo(todo) : undefined}
          toggle={
            hasChildren ? (
              <Button
                size="icon-micro"
                variant="ghost-muted"
                aria-expanded={expanded}
                aria-label={
                  expanded
                    ? gt`Collapse ${{ name: todo.title }}`
                    : gt`Expand ${{ name: todo.title }}`
                }
                onClick={() => onToggle(todo, reviewGroupDepth)}
              >
                <ChevronRightIcon
                  className={cn(
                    "transition-transform motion-reduce:transition-none",
                    expanded && "rotate-90",
                  )}
                />
              </Button>
            ) : null
          }
          summary={hasChildren && !expanded ? countBotTodoSummary(todo.children) : null}
        >
          {runs === null || isBotTodoClosed(todo.status) ? null : (
            <TodoRuns {...runs} todoId={todo.id} />
          )}
        </TodoRow>
      )}
      {expanded ? (
        <ul
          className={cn(
            "m-0 flex list-none flex-col p-0",
            depth < effectiveMaxIndent && "ms-2.75 border-s border-border/60 ps-1",
          )}
        >
          {active.map((child) => (
            <TodoTree
              key={child.id}
              {...props}
              todo={child}
              parent={todo}
              depth={depth + 1}
              ancestorReviewGroupDepth={nextAncestorReviewGroupDepth}
            />
          ))}
          {closed.length > 0 ? (
            <>
              <ClosedTodoGroupRow
                count={closedCount}
                expanded={closedExpanded}
                under={closedGroupPresentation?.parentLabel ?? null}
                onToggle={() => onToggleClosed(todo.id)}
              />
              {closedExpanded
                ? closed.map((child) => (
                    <TodoTree
                      key={child.id}
                      {...props}
                      todo={child}
                      parent={todo}
                      depth={depth + 1}
                      ancestorReviewGroupDepth={nextAncestorReviewGroupDepth}
                    />
                  ))
                : null}
            </>
          ) : null}
        </ul>
      ) : null}
    </li>
  );
}

function ReviewGroupRow(props: {
  readonly todo: BotTodo;
  readonly level: BotTodoReviewGroupLevel;
  readonly depthClamped: boolean;
  readonly under: string | null;
  readonly count: number;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  readonly canClose: boolean;
  readonly stagedClose: boolean;
  readonly onClose?: (() => void) | undefined;
  readonly onContextMenu?:
    | ((position: { readonly x: number; readonly y: number }, source: ContextMenuSource) => void)
    | undefined;
  readonly children: ReactNode;
}) {
  const {
    todo,
    level,
    depthClamped,
    under,
    count,
    expanded,
    onToggle,
    canClose,
    stagedClose,
    onClose,
    onContextMenu,
  } = props;
  const gt = useGT();
  const countLabel = gt({
    context: "item count on a grouped review to-do row, e.g. 3 items",
  })`${plural(
    { count },
    {
      one: part`${{ count }} item`,
      other: part`${{ count }} items`,
    },
  )}`;
  const closeGroupLabel = stagedClose
    ? gt`Keep group “${{ title: todo.title }}” waiting for review`
    : gt({
        context: "button label, close every to-do in a review group",
      })`${plural(
        { count },
        {
          one: part`Close group “${{ title: todo.title }}” (${{ count }} item)`,
          other: part`Close group “${{ title: todo.title }}” (${{ count }} items)`,
        },
      )}`;
  const showUnder = under !== null && (expanded || depthClamped);
  return (
    <div
      data-review-group-level={level}
      className={cn(
        "my-0.5 flex flex-col gap-1 rounded-md ps-0.5 pe-2",
        level === 1 && "bg-muted/50 py-1",
        level === 2 && "border border-border/40 bg-muted/30 py-0.75",
        level === 3 && "bg-muted/15 py-0.5",
      )}
      onContextMenu={
        onContextMenu === undefined
          ? undefined
          : (event) => {
              if (event.defaultPrevented) return;
              event.preventDefault();
              onContextMenu({ x: event.clientX, y: event.clientY }, contextMenuSourceOf(event));
            }
      }
    >
      <div className="flex min-w-0 items-start gap-1.5">
        <button
          type="button"
          aria-expanded={expanded}
          className="flex min-w-0 flex-1 cursor-pointer items-start gap-1 rounded-md text-left transition-colors hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
          onClick={onToggle}
          onKeyDown={onContextMenu === undefined ? undefined : openContextMenuFromKeyboard}
        >
          <span className="flex size-5 shrink-0 items-center justify-center">
            <ChevronRightIcon
              aria-hidden
              className={cn(
                "size-3 text-muted-foreground transition-transform motion-reduce:transition-none",
                expanded && "rotate-90",
              )}
            />
          </span>
          <span className="flex h-5 w-3.5 shrink-0 items-center justify-center">
            {stagedClose ? (
              <CircleCheckIcon aria-hidden className="size-3.5 text-success-foreground" />
            ) : (
              <ListTreeIcon
                aria-hidden
                className={cn(
                  level === 3 ? "size-3" : "size-3.5",
                  TODO_TONES.review,
                  level === 2 && "opacity-85",
                  level === 3 && "opacity-75",
                )}
              />
            )}
          </span>
          <span className="flex min-w-0 flex-1 flex-col gap-0.5 ps-1">
            <span className={cn("flex min-w-0 gap-1.5", expanded ? "items-start" : "items-center")}>
              <span
                className={cn(
                  "min-w-0 flex-1 leading-5",
                  level === 1 && "text-sm font-medium",
                  level === 2 && "text-xs font-medium",
                  level === 3 && "text-xs font-normal",
                  stagedClose
                    ? "text-muted-foreground line-through"
                    : level === 3
                      ? "text-foreground/90"
                      : "text-foreground",
                  expanded ? "whitespace-pre-wrap wrap-anywhere" : "truncate",
                )}
              >
                {todo.title}
              </span>
              <Badge variant={stagedClose || level === 3 ? "secondary" : "warning"} size="sm">
                <span className="tabular-nums">{countLabel}</span>
              </Badge>
            </span>
            {expanded && todo.content !== null ? (
              <span className="text-xs whitespace-pre-wrap text-muted-foreground wrap-anywhere">
                {todo.content}
              </span>
            ) : null}
            {showUnder ? (
              <span
                aria-hidden
                className="flex min-w-0 max-w-full items-center gap-1 text-2xs text-muted-foreground"
              >
                <CornerDownRightIcon className="size-3 shrink-0" />
                <span className="truncate">{under}</span>
              </span>
            ) : null}
          </span>
        </button>
        {onClose === undefined ? null : (
          <SharedTooltipTrigger
            label={
              stagedClose
                ? gt({
                    context: "tooltip for unstaging a review to-do marked to close",
                  })`Keep waiting for review`
                : gt({
                    context: "tooltip for the close button on a grouped review to-do row",
                  })`Close entire group`
            }
            render={
              <Button
                size="micro"
                variant={stagedClose ? "secondary" : "outline"}
                aria-pressed={stagedClose}
                disabled={!canClose}
                aria-label={closeGroupLabel}
                onClick={onClose}
              />
            }
          >
            {stagedClose ? <Undo2Icon aria-hidden /> : <CheckIcon aria-hidden />}
            {stagedClose
              ? gt({ context: "verb, unstage a review to-do marked to close" })`Undo`
              : gt({ context: "verb, close a reviewed to-do as done" })`Close`}
          </SharedTooltipTrigger>
        )}
      </div>
      {props.children ? <div className="ps-9.5">{props.children}</div> : null}
    </div>
  );
}

function ClosedTodoGroupRow(props: {
  readonly count: number;
  readonly expanded: boolean;
  readonly under: string | null;
  readonly onToggle: () => void;
}) {
  const gt = useGT();
  return (
    <li className="list-none">
      <button
        type="button"
        aria-expanded={props.expanded}
        className="flex w-full min-w-0 cursor-pointer items-center gap-1 rounded-md py-0.5 ps-0.5 pe-2 text-left text-xs font-medium text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
        onClick={props.onToggle}
      >
        <span className="flex size-5 shrink-0 items-center justify-center">
          <ChevronRightIcon
            aria-hidden
            className={cn(
              "size-3 transition-transform motion-reduce:transition-none",
              props.expanded && "rotate-90",
            )}
          />
        </span>
        <span className="flex h-5 w-3.5 shrink-0 items-center justify-center">
          <CircleCheckIcon aria-hidden className={cn("size-3", TODO_TONES.done)} />
        </span>
        <span className="min-w-0 flex-1 truncate ps-1 leading-4 tabular-nums">
          {gt({
            context: "toggle label for folded completed sub-to-dos",
          })`${{ count: props.count }} completed`}
        </span>
        {props.under === null ? null : (
          <span
            aria-hidden
            className="flex min-w-0 max-w-28 shrink items-center gap-1 text-2xs font-normal text-muted-foreground"
          >
            <CornerDownRightIcon className="size-3 shrink-0" />
            <span className="truncate">{props.under}</span>
          </span>
        )}
      </button>
    </li>
  );
}

function TodoRow(props: {
  readonly todo: BotTodo;
  /** The parent's title, for a to-do deeper than the indent goes, which sits level with it. */
  readonly under: string | null;
  readonly toggle: ReactNode;
  /** The statuses under a collapsed to-do. */
  readonly summary: BotTodoCounts | null;
  readonly canClose: boolean;
  readonly stagedClose: boolean;
  readonly onClose?: (() => void) | undefined;
  readonly onContextMenu?:
    | ((position: { readonly x: number; readonly y: number }, source: ContextMenuSource) => void)
    | undefined;
  readonly children: ReactNode;
}) {
  const { todo, under, summary, canClose, stagedClose, onClose, onContextMenu } = props;
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const [textOpen, setTextOpen] = useState(false);
  const tone = todoToneOf(todo.status);
  const closed = isBotTodoClosed(todo.status);
  const showContent = todo.content !== null && (!closed || textOpen);
  const showDueAt = todo.dueAt !== null && (!closed || textOpen);
  const showUnder = under !== null && (!closed || textOpen);
  const inlineSummary = closed && !textOpen && summary !== null;
  const showMetaRow = showUnder || showDueAt || (summary !== null && !inlineSummary);
  return (
    <div
      className={cn("flex items-start gap-1 ps-0.5 pe-2", closed ? "py-0.5" : "py-1.5")}
      onContextMenu={
        onContextMenu === undefined
          ? undefined
          : (event) => {
              if (event.defaultPrevented) return;
              event.preventDefault();
              onContextMenu({ x: event.clientX, y: event.clientY }, contextMenuSourceOf(event));
            }
      }
    >
      <span className="flex size-5 shrink-0 items-center justify-center">{props.toggle}</span>
      <span className="flex h-5 w-3.5 shrink-0 items-center justify-center">
        {stagedClose ? (
          <CircleCheckIcon aria-hidden className="size-3.5 text-success-foreground" />
        ) : (
          <TodoStatusIcon
            status={todo.status}
            className={cn(closed ? "size-3" : "size-3.5", tone)}
          />
        )}
      </span>
      <span className={cn("flex min-w-0 flex-1 flex-col ps-1", closed ? "gap-0.5" : "gap-1")}>
        <div className="flex min-w-0 items-start gap-1.5">
          <button
            type="button"
            aria-expanded={textOpen}
            className={cn(
              "-mx-1 flex min-w-0 flex-1 cursor-pointer flex-col gap-0.5 rounded-md px-1 text-left transition-colors hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
              closed && "py-0.5 text-muted-foreground/80 hover:text-foreground",
            )}
            onClick={() => setTextOpen(!textOpen)}
            onKeyDown={onContextMenu === undefined ? undefined : openContextMenuFromKeyboard}
          >
            <span className={cn("flex min-w-0 gap-1.5", textOpen ? "items-start" : "items-center")}>
              <span
                className={cn(
                  "min-w-0 flex-1",
                  closed
                    ? "text-xs leading-4 font-normal"
                    : stagedClose
                      ? "text-sm font-medium text-muted-foreground line-through"
                      : "text-sm font-medium text-foreground",
                  textOpen ? "whitespace-pre-wrap wrap-anywhere" : "truncate",
                  closed && textOpen && "text-foreground/90",
                  todo.status === "cancelled" && "line-through",
                )}
              >
                {todo.title}
              </span>
              {closed && todo.autoClosed ? <AutoClosedBadge reason={todo.autoCloseReason} /> : null}
              {inlineSummary ? (
                <span className="shrink-0 text-2xs text-muted-foreground">
                  <TodoSummary counts={summary} />
                </span>
              ) : null}
              {closed && todo.closedAt !== null ? (
                <ClosedTodoTime closedAt={todo.closedAt} />
              ) : null}
            </span>
            {closed && todo.autoCloseReason !== null ? (
              <span
                className={cn(
                  "text-2xs leading-3.5 text-muted-foreground/80",
                  textOpen ? "whitespace-pre-wrap wrap-anywhere" : "truncate",
                )}
              >
                {todo.autoCloseReason}
              </span>
            ) : null}
            {showContent ? (
              <span
                className={cn(
                  "text-xs whitespace-pre-wrap text-muted-foreground wrap-anywhere",
                  !textOpen && "line-clamp-2",
                )}
              >
                {todo.content}
              </span>
            ) : null}
          </button>
          {onClose === undefined ? null : (
            <Button
              size="micro"
              variant={stagedClose ? "secondary" : "outline"}
              aria-pressed={stagedClose}
              disabled={!canClose}
              aria-label={
                stagedClose
                  ? gt`Keep ${{ title: todo.title }} waiting for review`
                  : gt`Close ${{ title: todo.title }}`
              }
              onClick={onClose}
            >
              {stagedClose ? <Undo2Icon aria-hidden /> : <CheckIcon aria-hidden />}
              {stagedClose
                ? gt({ context: "verb, unstage a review to-do marked to close" })`Undo`
                : gt({ context: "verb, close a reviewed to-do as done" })`Close`}
            </Button>
          )}
        </div>
        {showMetaRow ? (
          <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-2xs text-muted-foreground">
            {showUnder ? (
              <span aria-hidden className="flex min-w-0 max-w-full items-center gap-1">
                <CornerDownRightIcon className="size-3 shrink-0" />
                <span className="truncate">{under}</span>
              </span>
            ) : null}
            {showDueAt ? (
              <time dateTime={todo.dueAt}>
                {formatDateTimeTimestamp(todo.dueAt, timestampFormat)}
              </time>
            ) : null}
            {summary !== null && !inlineSummary ? <TodoSummary counts={summary} /> : null}
          </span>
        ) : null}
        {props.children}
      </span>
    </div>
  );
}

function AutoClosedBadge({ reason }: { readonly reason: string | null }) {
  const gt = useGT();
  const label = gt({
    context: "badge on a closed to-do automatically closed by the assistant",
  })`Auto-closed`;
  if (reason === null) {
    return (
      <Badge variant="info" size="sm">
        {label}
      </Badge>
    );
  }
  return (
    <SharedTooltipTrigger label={reason} render={<Badge variant="info" size="sm" />}>
      {label}
    </SharedTooltipTrigger>
  );
}

function ClosedTodoTime({ closedAt }: { readonly closedAt: string }) {
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const nowMinute = useNowMinute();
  const nowMs = Date.parse(`${nowMinute}:00.000Z`);
  const parts = formatBotMessageTimestamp(closedAt, {
    nowMs: Number.isNaN(nowMs) ? undefined : nowMs,
    is24Hour: is24HourFromTimestampFormat(timestampFormat),
  });
  if (parts === null) return null;
  return (
    <SharedTooltipTrigger
      label={formatDateTimeTimestamp(closedAt, timestampFormat)}
      render={
        <time
          dateTime={closedAt}
          className="shrink-0 text-2xs leading-4 whitespace-nowrap text-muted-foreground/70 tabular-nums"
        />
      }
    >
      {parts.label}
    </SharedTooltipTrigger>
  );
}

/** How many to-dos of each status a collapsed to-do holds, in the icons its rows use. */
function TodoSummary({ counts }: { readonly counts: BotTodoCounts }) {
  const gt = useGT();
  const open = openBotTodoCount(counts);
  const review = reviewBotTodoCount(counts);
  const total = totalBotTodoCount(counts);
  const label =
    review > 0
      ? gt`Open below: ${{ open }} of ${{ total }}, ${{ review }} waiting for review`
      : gt`Open below: ${{ open }} of ${{ total }}`;
  return (
    <SharedTooltipTrigger
      label={label}
      render={<span className="inline-flex items-center gap-2 tabular-nums" />}
    >
      {BOT_TODO_SUMMARY_ORDER.filter((status) => counts[status] > 0).map((status) => (
        <span key={status} aria-hidden className="inline-flex items-center gap-0.5">
          <TodoStatusIcon status={status} className={cn("size-3", TODO_TONES[status])} />
          {counts[status]}
        </span>
      ))}
      {counts.unknown > 0 ? (
        <span aria-hidden className="inline-flex items-center gap-0.5">
          <CircleDashedIcon className="size-3 text-muted-foreground/60" />
          {counts.unknown}
        </span>
      ) : null}
      <span className="sr-only">{label}</span>
    </SharedTooltipTrigger>
  );
}

/** The agents the bot started for one to-do, from the record its hooks keep beside the list. */
function TodoRuns(props: {
  readonly botRef: ScopedThreadRef;
  readonly workspaceRoot: string;
  readonly todoId: string;
  readonly revision: string | null;
  readonly threadsById: ReadonlyMap<string, EnvironmentThreadShell>;
  readonly tasksById: ReadonlyMap<string, TaskRunLookup>;
  readonly machineOf: (environmentId: EnvironmentId) => string | null;
}) {
  const file = useEnvironmentQueryData(
    revisionedQuery(
      projectEnvironment.readFile({
        environmentId: props.botRef.environmentId,
        input: {
          cwd: props.workspaceRoot,
          relativePath: botTodoRunsFile(props.todoId),
          allowMissing: true,
        },
      }),
      props.revision,
    ),
  );
  const gt = useGT();
  if (file === null || file.exists === false) return null;
  const runs = parseBotTodoRuns(file.contents).map((run) => ({
    id: run.id,
    thread: run.threadId === null ? undefined : props.threadsById.get(run.threadId),
    task:
      props.tasksById.get(run.id) ??
      (run.threadId === null ? undefined : props.tasksById.get(run.threadId)),
  }));
  if (runs.length === 0) return null;
  // An archived thread, or one settled long ago, is not among the loaded threads.
  const unlisted = runs.filter((run) => run.thread === undefined && run.task === undefined).length;
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-1">
      {runs.map((run) =>
        run.thread !== undefined ? (
          <ThreadAgentRow
            key={run.id}
            compact
            shell={run.thread}
            machine={props.machineOf(run.thread.environmentId)}
          />
        ) : run.task !== undefined ? (
          <TaskAgentRow
            key={run.id}
            compact
            row={run.task.row}
            botRef={run.task.botRef}
            machineOf={props.machineOf}
          />
        ) : null,
      )}
      {unlisted > 0 ? (
        <span className="text-2xs text-muted-foreground">
          {gt`${{ count: unlisted }} not in the list`}
        </span>
      ) : null}
    </span>
  );
}

/**
 * The bot's open questions with its recommended answers already picked, sent together in one
 * message the bot's hook records, and the questions it has closed.
 */
function BotQuestionsTab({
  shown,
  botRef,
  botShell,
  questions,
}: {
  readonly shown: boolean;
  readonly botRef: ScopedThreadRef;
  readonly botShell: EnvironmentThreadShell | null;
  readonly questions: ReturnType<typeof useBotQuestions>;
}) {
  const gt = useGT();
  const { narrow, setOpen } = useBotWorkSidebarOpen();
  const messageLinkOf = useBotQuestionMessageLinks(botRef, () => {
    if (narrow) setOpen(false);
  });
  const { file, groups } = questions;
  const pending = groups?.pending ?? [];
  const answers = useBotQuestionAnswers({ botRef, botShell, pending });
  const { open, sent } = answers;
  const renderPending = (question: (typeof pending)[number]) => (
    <PendingQuestionRow
      key={botQuestionKey(question)}
      question={question}
      answers={answers}
      messageLink={messageLinkOf(question)}
    />
  );

  return (
    <BoardTab
      shown={shown}
      footer={
        open.length === 0 ? null : (
          <div className="shrink-0 border-t border-border/60 p-1.5">
            {answers.failure === null ? null : (
              <p role="alert" className="px-2 pb-1.5 text-2xs text-destructive-foreground">
                {answers.failure}
              </p>
            )}
            <SendAnswersButton answers={answers} size="sm" className="w-full" />
          </div>
        )
      }
    >
      {open.length > 0 ? (
        <Section title={gt`Waiting for your answer`} count={open.length}>
          {open.map(renderPending)}
        </Section>
      ) : null}
      {sent.length > 0 ? (
        <Section title={gt`Sent to the bot`} count={sent.length}>
          {sent.map(renderPending)}
        </Section>
      ) : null}
      {groups !== null && groups.closed.length > 0 ? (
        <CappedSection
          title={gt`Closed questions`}
          items={groups.closed}
          render={(question) => (
            <ClosedQuestionRow
              key={botQuestionKey(question)}
              question={question}
              messageLink={messageLinkOf(question)}
            />
          )}
        />
      ) : null}
      {groups !== null ? (
        pending.length + groups.closed.length === 0 ? (
          <Note>
            <T>The bot has no questions for you.</T>
          </Note>
        ) : null
      ) : file.data === null ? (
        file.error === null ? null : (
          <Note>
            <T>Could not read the questions.</T>
          </Note>
        )
      ) : (
        <Note>
          <T>The question list has a format this version cannot read.</T>
        </Note>
      )}
    </BoardTab>
  );
}
