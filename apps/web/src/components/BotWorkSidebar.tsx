import { useAtomSet, useAtomValue } from "@effect/atom-react";
import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { BotTarget } from "@t3tools/client-runtime/state/bot";
import {
  BOT_QUESTIONS_FILE,
  BOT_TODO_FILE,
  botAnswersTurnInput,
  botMessageSourceId,
  botQuestionAnswer,
  botQuestionDraftsAtom,
  botQuestionGroupsOf,
  botQuestionKey,
  botQuestionsWaiting,
  withBotAnswersSent,
  withoutBotAnswersSent,
  botThreadAgent,
  botTodoRunsFile,
  findBotQuestionMessage,
  formatBotQuestionAnswers,
  isBotLaunchedThread,
  BotWorkTab,
  parseBotTodoGroups,
  parseBotTodoRuns,
  type BotAgentGroup,
  type BotQuestion,
  type BotQuestionDraft,
  type BotQuestionDrafts,
  type BotTodo,
} from "@t3tools/client-runtime/state/bot-work";
import {
  resolveThreadWorkingStartedAt,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { revisionedQuery } from "@t3tools/client-runtime/state/revisionedQuery";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { hasUnseenCompletion } from "@t3tools/client-runtime/state/thread-status";
import {
  deriveThreadSubagentsOverview,
  type ThreadSubagentOverviewRow,
} from "@t3tools/client-runtime/state/thread-subagents";
import { subagentRequest } from "@t3tools/client-runtime/state/threads";
import { resolveThreadCurrentPullRequestLink } from "@t3tools/client-runtime/thread-pull-requests";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import { formatModelSlugName } from "@t3tools/shared/model";
import { useNavigate } from "@tanstack/react-router";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { part, plural, T, useGT, useMessages } from "gt-react";
import {
  CircleCheckIcon,
  CircleDotIcon,
  CircleHelpIcon,
  CircleIcon,
  CirclePauseIcon,
  ChartNoAxesColumnIcon,
  CircleXIcon,
  MessageSquareTextIcon,
  PanelRightIcon,
  RefreshCwIcon,
  SendIcon,
} from "lucide-react";
import { useId, useState, type ReactNode } from "react";
import { create } from "zustand";

import { jumpToBotMessage } from "../botMessageJump";
import { closeBotPane, useBotPaneStore } from "../botPane";
import { isElectron } from "../env";
import { useLocalStorage, writeLocalStorageValue } from "../hooks/useLocalStorage";
import { useRightPanelSheetLayout } from "../hooks/useRightPanelSheetLayout";
import { useClientSettings } from "../hooks/useSettings";
import { cn, newMessageId } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { botWorkspaceRootAtom } from "../state/bot";
import {
  useDescendantSubagentShells,
  useProject,
  useQuietThreadProjection,
  useQuietThreadShell,
  useQuietThreadShells,
} from "../state/entities";
import { useEnvironmentIdentities } from "../state/environments";
import { useLinkedThreadOpener } from "../state/linkedThreadView";
import { projectEnvironment } from "../state/projects";
import { useEnvironmentQuery, useEnvironmentQueryData } from "../state/query";
import { serverEnvironment } from "../state/server";
import { useEnvironmentScope } from "../state/session";
import { environmentThreadDetails, threadEnvironment } from "../state/threads";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { revealThreadPopout } from "../threadPopoutStore";
import { buildThreadRouteParams } from "../threadRoutes";
import { formatDateTimeTimestamp } from "../timestampFormat";
import { ChangeRequestStatusIcon } from "./ThreadStatusIndicators";
import { BotTokenUsageTab } from "./botWork/BotTokenUsageTab";
import {
  RelativeTimeLabel,
  resolveThreadStatusPresentation,
  TopStatusIcon,
  WorkingDuration,
} from "./sidebar/SidebarThreadRow";
import { Button } from "./ui/button";
import { CollapsibleSectionHeader } from "./ui/collapsible-section-header";
import { Input } from "./ui/input";
import { Radio, RadioGroup } from "./ui/radio-group";
import { ScrollArea } from "./ui/scroll-area";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";
import { Spinner } from "./ui/spinner";
import { toastManager } from "./ui/toast";
import { Toggle } from "./ui/toggle";
import { ToggleGroup, ToggleGroupItem } from "./ui/toggle-group";

const OPEN_STORAGE_KEY = "t3code:bot-work-sidebar:open";
const TAB_STORAGE_KEY = "t3code:bot-work-sidebar:last-tab";
const CLOSED_LIST_LIMIT = 20;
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
  const { agents, botShell } = useBotAgents(target);
  const questions = useBotQuestions(target.environmentId, useBotFileRevision(botShell));
  const waiting = agents.filter((agent) => agent.group === "needsYou").length + questions.waiting;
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

type Agent =
  | {
      readonly kind: "thread";
      readonly key: string;
      readonly group: BotAgentGroup;
      readonly at: number;
      readonly shell: EnvironmentThreadShell;
    }
  | {
      readonly kind: "task";
      readonly key: string;
      readonly group: BotAgentGroup;
      readonly at: number;
      readonly row: ThreadSubagentOverviewRow;
    };

const timeOf = (value: string | null | undefined) => {
  const ms = value == null ? Number.NaN : Date.parse(value);
  return Number.isNaN(ms) ? 0 : ms;
};
const isoOf = (value: DateTime.Utc | null) => (value === null ? null : DateTime.formatIso(value));
const modelName = (slug: string | null | undefined) =>
  slug ? formatModelSlugName(slug.slice(slug.lastIndexOf("/") + 1)) : null;

/** The threads and tasks the bot started, newest first, and the lookups its to-dos link through. */
function useBotAgents(target: BotTarget) {
  const m = useMessages();
  const botRef = scopeThreadRef(target.environmentId, target.threadId);
  const botShell = useQuietThreadShell(botRef);
  const shells = useQuietThreadShells();
  const projection = useQuietThreadProjection(botRef)?.projection ?? null;
  const subagentShells = useDescendantSubagentShells(botRef);
  const botGroupId = botShell?.group?.id ?? null;
  const agents: Agent[] = [];
  const threadsById = new Map<string, EnvironmentThreadShell>();
  for (const shell of shells) {
    if (!threadsById.has(shell.id)) threadsById.set(shell.id, shell);
    if (!isBotLaunchedThread(shell.source, botGroupId)) continue;
    const { group } = botThreadAgent(shell);
    agents.push({
      kind: "thread",
      key: `${shell.environmentId}:${shell.id}`,
      group,
      at: timeOf(
        group === "running"
          ? (resolveThreadWorkingStartedAt(shell) ?? shell.updatedAt)
          : (shell.latestRun?.completedAt ?? shell.updatedAt),
      ),
      shell,
    });
  }
  const tasksById = new Map<string, ThreadSubagentOverviewRow>();
  const overview = deriveThreadSubagentsOverview({
    currentThreadId: target.threadId,
    projection,
    shells: subagentShells,
    resolve: m,
  });
  for (const row of overview.rows) {
    if (row.depth !== 0) continue;
    if (row.subagent !== null) tasksById.set(row.subagent.id, row);
    if (row.childThreadId !== null) tasksById.set(row.childThreadId, row);
    const asks = row.childShell !== null && subagentRequest(row.childShell) !== null;
    agents.push({
      kind: "task",
      key: row.key,
      group: asks ? "needsYou" : row.active ? "running" : "finished",
      at: timeOf(isoOf(row.active ? row.startedAt : (row.completedAt ?? row.updatedAt))),
      row,
    });
  }
  agents.sort((left, right) => right.at - left.at);
  return { botRef, botShell, botGroupId, agents, threadsById, tasksById };
}

/** The bot is the only writer of its folder's files, so they are read again when one of its runs ends. */
function useBotFileRevision(botShell: EnvironmentThreadShell | null) {
  // A run that starts has no end yet, and keeps the last one.
  const runEndedAt = botShell?.latestRun?.completedAt ?? null;
  const [revision, setRevision] = useState(runEndedAt);
  if (runEndedAt !== null && runEndedAt !== revision) setRevision(runEndedAt);
  return revision;
}

function useBotFolderFile(
  environmentId: EnvironmentId,
  relativePath: string,
  revision: string | null,
) {
  const workspaceRoot = useAtomValue(botWorkspaceRootAtom(environmentId));
  return useEnvironmentQuery(
    workspaceRoot === null
      ? null
      : revisionedQuery(
          projectEnvironment.readFile({
            environmentId,
            input: { cwd: workspaceRoot, relativePath, allowMissing: true },
          }),
          revision,
        ),
  );
}

function useBotQuestions(environmentId: EnvironmentId, revision: string | null) {
  const file = useBotFolderFile(environmentId, BOT_QUESTIONS_FILE, revision);
  const drafts = useAtomValue(botQuestionDraftsAtom(environmentId));
  const groups = file.data === null ? null : botQuestionGroupsOf(file.data);
  return { file, groups, drafts, waiting: botQuestionsWaiting(groups, drafts) };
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
  const tokensSupported =
    useAtomValue(serverEnvironment.configValueAtom(target.environmentId))?.environment.capabilities
      .botTokenUsage === true;
  const tab = storedTab === "tokens" && !tokensSupported ? "coding" : storedTab;
  const { botRef, botShell, botGroupId, agents, threadsById, tasksById } = useBotAgents(target);
  const identities = useEnvironmentIdentities();
  const workspaceRoot = useAtomValue(botWorkspaceRootAtom(target.environmentId));
  const revision = useBotFileRevision(botShell);
  const todoFile = useBotFolderFile(target.environmentId, BOT_TODO_FILE, revision);
  const questions = useBotQuestions(target.environmentId, revision);

  const machineOf = (environmentId: EnvironmentId) =>
    identities.find((identity) => identity.environmentId === environmentId)?.label ?? null;
  const agentsIn = (group: BotAgentGroup) => agents.filter((agent) => agent.group === group);

  const file = todoFile.data;
  const todos = file === null || file.exists === false ? null : parseBotTodoGroups(file.contents);
  const renderAgent = (agent: Agent) =>
    agent.kind === "thread" ? (
      <ThreadAgentRow
        key={agent.key}
        shell={agent.shell}
        machine={machineOf(agent.shell.environmentId)}
      />
    ) : (
      <TaskAgentRow key={agent.key} row={agent.row} botRef={botRef} machineOf={machineOf} />
    );
  const renderTodo = (todo: BotTodo, linked: boolean) => (
    <TodoRow key={todo.id} todo={todo}>
      {linked && workspaceRoot !== null ? (
        <TodoRuns
          botRef={botRef}
          workspaceRoot={workspaceRoot}
          todoId={todo.id}
          revision={revision}
          threadsById={threadsById}
          tasksById={tasksById}
          machineOf={machineOf}
        />
      ) : null}
    </TodoRow>
  );

  const needsYou = agentsIn("needsYou");
  const running = agentsIn("running");
  const mergeWaiting = agentsIn("mergeWaiting");
  const finished = agentsIn("finished");

  return (
    <>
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
                {needsYou.map(renderAgent)}
              </Section>
            ) : null}
            {running.length > 0 ? (
              <Section
                title={gt({ context: "agents that are working now" })`Running`}
                count={running.length}
              >
                {running.map(renderAgent)}
              </Section>
            ) : null}
            {mergeWaiting.length > 0 ? (
              <Section title={gt`Waiting for merge`} count={mergeWaiting.length}>
                {mergeWaiting.map(renderAgent)}
              </Section>
            ) : null}
            {finished.length > 0 ? (
              <CappedSection
                title={gt`Finished agents`}
                items={finished}
                render={renderAgent}
                defaultExpanded
              />
            ) : null}
            {botShell === null ? null : botGroupId === null ? (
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
            environmentId={target.environmentId}
            botRef={botRef}
            botShell={botShell}
            questions={questions}
          />
          <BoardTab shown={tab === "todos"}>
            {todos !== null && todos.waiting.length > 0 ? (
              <Section title={gt`Waiting to-dos`} count={todos.waiting.length}>
                {todos.waiting.map((todo) => renderTodo(todo, true))}
              </Section>
            ) : null}
            {todos !== null && todos.active.length > 0 ? (
              <Section title={gt`To-dos in progress`} count={todos.active.length}>
                {todos.active.map((todo) => renderTodo(todo, true))}
              </Section>
            ) : null}
            {todos !== null && todos.closed.length > 0 ? (
              <CappedSection
                title={gt`Closed to-dos`}
                items={todos.closed}
                render={(todo) => renderTodo(todo, false)}
              />
            ) : null}
            {todos !== null ? (
              todos.waiting.length + todos.active.length + todos.closed.length === 0 ? (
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
  defaultExpanded = true,
  children,
}: {
  readonly title: string;
  readonly count: number;
  readonly defaultExpanded?: boolean;
  readonly children: ReactNode;
}) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  return (
    <section>
      <CollapsibleSectionHeader
        expanded={expanded}
        variant="panel"
        accessory={<span className="shrink-0 text-2xs tabular-nums">{count}</span>}
        onClick={() => setExpanded(!expanded)}
      >
        {title}
      </CollapsibleSectionHeader>
      {expanded ? <ul className="m-0 flex list-none flex-col p-0">{children}</ul> : null}
    </section>
  );
}

/** A list that only grows, shown a page at a time and closed until asked for unless told. */
function CappedSection<A>({
  title,
  items,
  render,
  defaultExpanded = false,
}: {
  readonly title: string;
  readonly items: ReadonlyArray<A>;
  readonly render: (item: A) => ReactNode;
  readonly defaultExpanded?: boolean;
}) {
  const gt = useGT();
  const [limit, setLimit] = useState(CLOSED_LIST_LIMIT);
  const hidden = items.length - limit;
  return (
    <Section title={title} count={items.length} defaultExpanded={defaultExpanded}>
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

const ROW_CLASS =
  "flex w-full min-w-0 cursor-pointer items-start gap-2 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70";
const CHIP_CLASS =
  "inline-flex max-w-full min-w-0 cursor-pointer items-center gap-1 rounded-md border border-border/70 px-1.5 py-0.5 text-2xs text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70";

/** One agent, as a row of its group or as a chip under the to-do it was started for. */
function AgentRow(props: {
  readonly compact: boolean;
  readonly icon: ReactNode;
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
    <li className="list-none">
      <button
        type="button"
        className={ROW_CLASS}
        disabled={props.onOpen === null}
        onClick={props.onOpen ?? undefined}
      >
        <span className="flex h-5 shrink-0 items-center">{props.icon}</span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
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
        </span>
      </button>
    </li>
  );
}

function ThreadAgentRow({
  shell,
  machine,
  compact = false,
}: {
  readonly shell: EnvironmentThreadShell;
  readonly machine: string | null;
  readonly compact?: boolean;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const project = useProject(scopeProjectRef(shell.environmentId, shell.projectId));
  const agent = botThreadAgent(shell);
  const topStatus =
    agent.status === "connecting" || agent.status === "reconnecting" || agent.status === "offline"
      ? { icon: "connection" as const, className: "text-muted-foreground" }
      : resolveThreadStatusPresentation(gt, {
          status: agent.status,
          goal: shell.goal?.status === "active",
          woke: false,
          unread: hasUnseenCompletion(shell),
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
      title={shell.title}
      meta={[project?.title ?? null, machine, modelName(shell.modelSelection.model)]}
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
  compact = false,
}: {
  readonly row: ThreadSubagentOverviewRow;
  readonly botRef: ScopedThreadRef;
  readonly machineOf: (environmentId: EnvironmentId) => string | null;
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
      title={title}
      meta={[
        remote?.label ?? machineOf(botRef.environmentId),
        modelName(subagent?.executedModel ?? subagent?.model ?? childShell?.modelSelection.model),
      ]}
      time={
        row.active ? (
          <WorkingDuration environmentId={botRef.environmentId} startedAt={isoOf(row.startedAt)} />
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

const TODO_ICONS = {
  open: CircleIcon,
  doing: CircleDotIcon,
  waiting: CirclePauseIcon,
  done: CircleCheckIcon,
  cancelled: CircleXIcon,
} as const;

function TodoRow({ todo, children }: { readonly todo: BotTodo; readonly children: ReactNode }) {
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const Icon = TODO_ICONS[todo.status];
  const closed = todo.status === "done" || todo.status === "cancelled";
  return (
    <li className={cn("flex list-none items-start gap-2 px-2 py-1.5", todo.depth > 0 && "pl-7")}>
      <span className="flex h-5 shrink-0 items-center">
        <Icon
          aria-hidden
          className={cn(
            "size-3.5",
            todo.status === "waiting"
              ? "text-warning-foreground"
              : todo.status === "doing"
                ? "text-info-foreground"
                : "text-muted-foreground/60",
          )}
        />
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-1">
        <span
          className={cn(
            "text-sm wrap-anywhere",
            closed ? "text-muted-foreground" : "text-foreground",
            todo.status === "cancelled" && "line-through",
          )}
        >
          {todo.text}
        </span>
        {todo.dueAt === null ? null : (
          <time dateTime={todo.dueAt} className="text-2xs text-muted-foreground">
            {formatDateTimeTimestamp(todo.dueAt, timestampFormat)}
          </time>
        )}
        {children}
      </span>
    </li>
  );
}

/** The agents the bot started for one to-do, from the record its hooks keep beside the list. */
function TodoRuns(props: {
  readonly botRef: ScopedThreadRef;
  readonly workspaceRoot: string;
  readonly todoId: string;
  readonly revision: string | null;
  readonly threadsById: ReadonlyMap<string, EnvironmentThreadShell>;
  readonly tasksById: ReadonlyMap<string, ThreadSubagentOverviewRow>;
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
            row={run.task}
            botRef={props.botRef}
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
  environmentId,
  botRef,
  botShell,
  questions,
}: {
  readonly shown: boolean;
  readonly environmentId: EnvironmentId;
  readonly botRef: ScopedThreadRef;
  readonly botShell: EnvironmentThreadShell | null;
  readonly questions: ReturnType<typeof useBotQuestions>;
}) {
  const gt = useGT();
  const m = useMessages();
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const setDrafts = useAtomSet(botQuestionDraftsAtom(environmentId));
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  const { narrow, setOpen } = useBotWorkSidebarOpen();
  const [sending, setSending] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [locating, setLocating] = useState<string | null>(null);
  const showMessage = async (question: BotQuestion) => {
    const key = botQuestionKey(question);
    setLocating(key);
    const item = await findBotQuestionMessage({
      registry: appAtomRegistry,
      details: environmentThreadDetails,
      loadEarlier: threadEnvironment.loadEarlierHistory,
      thread: botRef,
      question,
    });
    setLocating((current) => (current === key ? null : current));
    if (item === null) {
      toastManager.add({
        type: "warning",
        title: gt`Could not find the message for this question`,
      });
      return;
    }
    if (narrow) setOpen(false);
    revealThreadPopout(botRef);
    jumpToBotMessage({
      threadKey: scopedThreadKey(botRef),
      itemId: item.id,
      sourceId: botMessageSourceId(item),
    });
  };
  const showMessageOf = (question: BotQuestion) => ({
    locating: locating === botQuestionKey(question),
    onShowMessage: () => void showMessage(question),
  });
  const { file, groups, drafts, waiting } = questions;
  const pending = groups?.pending ?? [];
  const sentKeys = new Set(
    pending.map(botQuestionKey).filter((key) => drafts.get(key)?.sent !== undefined),
  );
  const open = pending.filter((question) => !sentKeys.has(botQuestionKey(question)));
  const sent = pending.filter((question) => sentKeys.has(botQuestionKey(question)));
  const answers = open.flatMap((question) => {
    const answer = botQuestionAnswer(question, drafts.get(botQuestionKey(question)));
    return answer === null ? [] : [{ question, answer }];
  });
  const count = answers.length;

  // Drafts of the questions the bot has closed go with the next change.
  const editDrafts = (edit: (current: BotQuestionDrafts) => BotQuestionDrafts) => {
    const pendingKeys = new Set(pending.map(botQuestionKey));
    setDrafts((current) => edit(new Map([...current].filter(([key]) => pendingKeys.has(key)))));
  };
  const editDraft = (question: BotQuestion, change: BotQuestionDraft) =>
    editDrafts((current) => {
      const key = botQuestionKey(question);
      return new Map(current).set(key, { ...current.get(key), ...change });
    });
  const unlock = (keys: ReadonlyArray<string>) =>
    setDrafts((current) => withoutBotAnswersSent(current, keys));
  const send = async () => {
    if (botShell === null || count === 0) return;
    const batch = answers;
    // Locked before the request, so the tab opened again meanwhile cannot send the batch twice.
    editDrafts((current) => withBotAnswersSent(current, batch));
    setSending(true);
    setFailure(null);
    const result = await startTurn({
      environmentId,
      input: botAnswersTurnInput({
        shell: botShell,
        messageId: newMessageId(),
        text: formatBotQuestionAnswers(batch),
      }),
    });
    setSending(false);
    if (result._tag === "Success") return;
    unlock(batch.map(({ question }) => botQuestionKey(question)));
    if (!isAtomCommandInterrupted(result)) {
      setFailure(
        thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Could not send the answers.`,
      );
    }
  };

  return (
    <BoardTab
      shown={shown}
      footer={
        waiting === 0 ? null : (
          <div className="shrink-0 border-t border-border/60 p-1.5">
            {failure === null ? null : (
              <p role="alert" className="px-2 pb-1.5 text-2xs text-destructive-foreground">
                {failure}
              </p>
            )}
            <Button
              size="sm"
              className="w-full"
              disabled={!canOperate || botShell === null || count === 0 || sending}
              onClick={() => void send()}
            >
              {sending ? <Spinner size="xs" /> : <SendIcon />}
              {count === 0
                ? gt`Send answers`
                : gt`${plural(
                    { count },
                    {
                      one: part`Send ${{ count }} answer`,
                      other: part`Send ${{ count }} answers`,
                    },
                  )}`}
            </Button>
          </div>
        )
      }
    >
      {open.length > 0 ? (
        <Section title={gt`Waiting for your answer`} count={open.length}>
          {open.map((question) => (
            <PendingQuestionRow
              key={botQuestionKey(question)}
              question={question}
              {...showMessageOf(question)}
              draft={drafts.get(botQuestionKey(question))}
              disabled={!canOperate || sending}
              onChange={(change) => editDraft(question, change)}
              onAnswerAgain={() => unlock([botQuestionKey(question)])}
            />
          ))}
        </Section>
      ) : null}
      {sent.length > 0 ? (
        <Section title={gt`Sent to the bot`} count={sent.length}>
          {sent.map((question) => (
            <PendingQuestionRow
              key={botQuestionKey(question)}
              question={question}
              {...showMessageOf(question)}
              draft={drafts.get(botQuestionKey(question))}
              disabled={!canOperate || sending}
              onChange={(change) => editDraft(question, change)}
              onAnswerAgain={() => unlock([botQuestionKey(question)])}
            />
          ))}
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
              {...showMessageOf(question)}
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

/** Scrolls the bot's conversation to the message the question came from. */
function ShowMessageButton(props: {
  readonly locating: boolean;
  readonly onShowMessage: () => void;
}) {
  const gt = useGT();
  const label = gt`Show in conversation`;
  return (
    <SharedTooltipTrigger
      label={label}
      side="left"
      render={
        <Button
          size="icon-xs"
          variant="ghost"
          className="-my-0.5 shrink-0"
          aria-label={label}
          disabled={props.locating}
          onClick={props.onShowMessage}
        />
      }
    >
      {props.locating ? <Spinner size="xs" tone="muted" /> : <MessageSquareTextIcon />}
    </SharedTooltipTrigger>
  );
}

function PendingQuestionRow({
  question,
  draft,
  disabled,
  onChange,
  onAnswerAgain,
  locating,
  onShowMessage,
}: {
  readonly question: BotQuestion;
  readonly draft: BotQuestionDraft | undefined;
  readonly disabled: boolean;
  readonly onChange: (change: BotQuestionDraft) => void;
  readonly onAnswerAgain: () => void;
  readonly locating: boolean;
  readonly onShowMessage: () => void;
}) {
  const gt = useGT();
  const textId = useId();
  const custom = draft?.custom ?? "";
  const picked = custom.trim().length > 0 ? null : (draft?.choice ?? question.recommended);
  const state = draft?.sent !== undefined ? "sent" : draft?.skipped ? "skipped" : "open";
  return (
    <li className="flex list-none items-start gap-2 px-2 py-1.5">
      <span className="flex h-5 shrink-0 items-center">
        {state === "sent" ? (
          <SendIcon aria-hidden className="size-3.5 text-info-foreground" />
        ) : state === "skipped" ? (
          <CirclePauseIcon aria-hidden className="size-3.5 text-muted-foreground/60" />
        ) : (
          <CircleHelpIcon aria-hidden className="size-3.5 text-warning-foreground" />
        )}
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="flex min-w-0 items-start gap-1">
          <span
            id={textId}
            className={cn(
              "min-w-0 flex-1 text-sm wrap-anywhere",
              state === "open" ? "text-foreground" : "text-muted-foreground",
            )}
          >
            {question.text}
          </span>
          <ShowMessageButton locating={locating} onShowMessage={onShowMessage} />
        </span>
        {question.reason === null ? null : (
          <span className="text-2xs text-muted-foreground wrap-anywhere">{question.reason}</span>
        )}
        {state === "sent" ? (
          <span className="flex items-start gap-1.5 text-2xs text-muted-foreground">
            <span className="min-w-0 flex-1 wrap-anywhere">
              {gt`Sent “${{ answer: draft?.sent }}”, waiting for the bot to record it`}
            </span>
            <Button size="xs" variant="ghost" disabled={disabled} onClick={onAnswerAgain}>
              {gt`Answer again`}
            </Button>
          </span>
        ) : state === "skipped" ? (
          <span className="flex items-center gap-1.5 text-2xs text-muted-foreground">
            <span className="min-w-0 flex-1">{gt`Left out of the next send`}</span>
            <Button
              size="xs"
              variant="ghost"
              disabled={disabled}
              onClick={() => onChange({ skipped: false })}
            >
              {gt`Put back`}
            </Button>
          </span>
        ) : (
          <>
            <RadioGroup
              aria-labelledby={textId}
              disabled={disabled}
              value={picked}
              onValueChange={(value) => onChange({ choice: String(value), custom: "" })}
            >
              {question.options.map((option) => (
                <label
                  key={option}
                  className="flex cursor-pointer items-start gap-2 text-sm text-foreground"
                >
                  <span className="flex h-5 shrink-0 items-center">
                    <Radio value={option} />
                  </span>
                  <span className="min-w-0 flex-1 wrap-anywhere">{option}</span>
                  {option === question.recommended ? (
                    <span className="shrink-0 text-2xs leading-5 text-info-foreground">
                      {gt({ context: "the answer the bot suggests" })`Recommended`}
                    </span>
                  ) : null}
                </label>
              ))}
            </RadioGroup>
            <Input
              size="sm"
              value={custom}
              disabled={disabled}
              placeholder={gt`Your own answer`}
              aria-label={gt`Your own answer`}
              onChange={(event) => onChange({ custom: event.currentTarget.value })}
            />
            <span className="flex items-center gap-1.5">
              <span className="min-w-0 flex-1 text-2xs text-muted-foreground tabular-nums">
                <RelativeTimeLabel timestamp={question.askedAt} />
              </span>
              <Button
                size="xs"
                variant="ghost"
                disabled={disabled}
                onClick={() => onChange({ skipped: true })}
              >
                {gt`Answer later`}
              </Button>
            </span>
          </>
        )}
      </div>
    </li>
  );
}

function ClosedQuestionRow({
  question,
  locating,
  onShowMessage,
}: {
  readonly question: BotQuestion;
  readonly locating: boolean;
  readonly onShowMessage: () => void;
}) {
  const gt = useGT();
  const cancelled = question.status === "cancelled";
  const Icon = cancelled ? CircleXIcon : CircleCheckIcon;
  return (
    <li className="flex list-none items-start gap-2 px-2 py-1.5">
      <span className="flex h-5 shrink-0 items-center">
        <Icon aria-hidden className="size-3.5 text-muted-foreground/60" />
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="flex min-w-0 items-start gap-1">
          <span
            className={cn(
              "min-w-0 flex-1 text-sm text-muted-foreground wrap-anywhere",
              cancelled && "line-through",
            )}
          >
            {question.text}
          </span>
          <ShowMessageButton locating={locating} onShowMessage={onShowMessage} />
        </span>
        <span className="flex min-w-0 items-start gap-1.5 text-2xs text-muted-foreground">
          <span className="min-w-0 flex-1 wrap-anywhere">
            {cancelled
              ? question.closeReason === null
                ? gt`Cancelled`
                : gt`Cancelled: ${{ reason: question.closeReason }}`
              : question.answer === null
                ? gt`Answered`
                : gt`Answer: ${{ answer: question.answer }}`}
          </span>
          <span className="shrink-0 tabular-nums">
            <RelativeTimeLabel timestamp={question.resolvedAt ?? question.askedAt} />
          </span>
        </span>
      </span>
    </li>
  );
}
