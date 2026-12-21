import {
  BOT_TODO_SUMMARY_ORDER,
  canCloseBotTodo,
  canDeleteBotTodo,
  countBotTodos,
  countBotTodoSummary,
  countClosedBotTodosInTrees,
  countReviewBotTodosInTrees,
  isBotTodoClosed,
  isBotTodoCollapsed,
  isBotTodoCollapsedByDefault,
  isKnownBotTodoStatus,
  openBotTodoCount,
  resolveBotTodoRowPresentation,
  resolveClosedTodoGroupRowPresentation,
  reviewGroupItemCount,
  toggleCollapsedBotTodo,
  visibleBotTodoRows,
  type BotTodo,
  type BotTodoCounts,
  type BotTodoReviewGroupLevel,
  type BotTodoStatus,
  type KnownBotTodoStatus,
} from "@t3tools/client-runtime/state/bot-work";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { AuthOrchestrationOperateScope, type ScopedThreadRef } from "@t3tools/contracts";
import { part, plural, useGT } from "gt-react";
import {
  BanIcon,
  CheckCircle2Icon,
  CheckIcon,
  ChevronRightIcon,
  CircleDashedIcon,
  CircleDotIcon,
  CircleIcon,
  ClockIcon,
  CornerDownRightIcon,
  EyeIcon,
  ListTreeIcon,
  Trash2Icon,
  Undo2Icon,
} from "lucide-react";
import { type MouseEvent as ReactMouseEvent, useState } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { useClientSettings } from "../../hooks/useSettings";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { cn } from "../../lib/utils";
import { useEnvironmentScope } from "../../state/session";
import {
  sendWebBotTodoCloseDrafts,
  useWebBotTodoCloseDrafts,
  type useBotTodos,
} from "../botWork/BotTodoClose";
import { openBotTodoContextMenu } from "../botWork/BotTodoDelete";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { formatBotMessageTimestamp, is24HourFromTimestampFormat } from "./botMessageTimestamp";
import {
  FLOATING_BOT_WORK_CLOSED_LIMIT,
  FloatingBotWorkCollapsibleHeader,
  FloatingBotWorkNote,
  FloatingBotWorkSectionHeader,
  FloatingBotWorkShowMore,
} from "./floatingBotWorkPrimitives";

const TODO_INDENT_PX = 14;
const TODO_INDENT_LEVELS = 5;
const COLLAPSED_TODOS_STORAGE_KEY = "t3code:floating-bot-collapsed-todos:v1";

function readStoredCollapsedTodos(): ReadonlyArray<string> {
  try {
    const parsed: unknown = JSON.parse(
      window.localStorage.getItem(COLLAPSED_TODOS_STORAGE_KEY) ?? "[]",
    );
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

function writeStoredCollapsedTodos(keys: ReadonlyArray<string>): void {
  try {
    window.localStorage.setItem(COLLAPSED_TODOS_STORAGE_KEY, JSON.stringify(keys));
  } catch {}
}

function TodoStatusIcon({
  status,
  small = false,
}: {
  readonly status: BotTodoStatus;
  readonly small?: boolean;
}) {
  const sizeClass = small ? "size-3" : "size-3.5";
  if (!isKnownBotTodoStatus(status)) {
    return <CircleDashedIcon aria-hidden className={cn(sizeClass, "text-muted-foreground/60")} />;
  }
  switch (status) {
    case "open":
      return <CircleIcon aria-hidden className={cn(sizeClass, "text-muted-foreground/60")} />;
    case "doing":
      return <CircleDotIcon aria-hidden className={cn(sizeClass, "text-info-foreground")} />;
    case "waiting":
      return <ClockIcon aria-hidden className={cn(sizeClass, "text-warning-foreground")} />;
    case "review":
      return <EyeIcon aria-hidden className={cn(sizeClass, "text-warning-foreground")} />;
    case "done":
      return <CheckCircle2Icon aria-hidden className={cn(sizeClass, "text-success-foreground")} />;
    case "cancelled":
      return <BanIcon aria-hidden className={cn(sizeClass, "text-muted-foreground/60")} />;
  }
}

/**
 * Modeled on mobile's `BotWorkPanel` To-dos tab: Open / Waiting for review (+ batched staged close
 * and collapsible review groups) / collapsible Closed to-dos (+ auto-closed badge & reason),
 * folded completed child groups, vertical indent guides, and sticky batched-close footer.
 */
export function FloatingBotWorkTodosTab({
  botRef,
  botShell,
  todoState,
}: {
  readonly botRef: ScopedThreadRef;
  readonly botShell: EnvironmentThreadShell | null;
  readonly todoState: ReturnType<typeof useBotTodos>;
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const nowMinute = useNowMinute();
  const nowMs = Date.parse(`${nowMinute}:00.000Z`);
  const is24Hour = is24HourFromTimestampFormat(timestampFormat);
  const canOperate = useEnvironmentScope(botRef.environmentId, AuthOrchestrationOperateScope);
  const canOperateTodos = canOperate && botShell !== null;
  const { todoFile, file, rawTodos, todos } = todoState;

  const {
    stagedDisplayIds: stagedCloseDisplayIds,
    stagedCount: stagedCloseCount,
    allReviewStaged,
    sending: sendingTodoCloses,
    toggleDraft: toggleCloseDraft,
    toggleAllReviewDrafts: toggleAllReviewCloseDrafts,
    discardDrafts: discardCloseDrafts,
  } = useWebBotTodoCloseDrafts(botRef.environmentId, todos);

  const [closedShown, setClosedShown] = useState(0);
  const [todoCloseFailure, setTodoCloseFailure] = useState<string | null>(null);
  const [collapsedKeys, setCollapsedKeys] = useState<ReadonlyArray<string>>(() =>
    readStoredCollapsedTodos(),
  );
  const [expandedClosedTodoIds, setExpandedClosedTodoIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [expandedReviewGroupIds, setExpandedReviewGroupIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  const collapsedPrefix = `${botRef.environmentId}:`;
  const collapsedTodos = new Set(
    collapsedKeys.flatMap((key) =>
      key.startsWith(collapsedPrefix) ? [key.slice(collapsedPrefix.length)] : [],
    ),
  );

  const toggleTodo = (id: string) => {
    if (todos === null) return;
    const next = [
      ...collapsedKeys.filter((key) => !key.startsWith(collapsedPrefix)),
      ...toggleCollapsedBotTodo(collapsedTodos, id, todos).map(
        (todoId) => collapsedPrefix + todoId,
      ),
    ];
    setCollapsedKeys(next);
    writeStoredCollapsedTodos(next);
  };

  const toggleExpandedClosedTodos = (id: string) => {
    setExpandedClosedTodoIds((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleExpandedReviewGroup = (id: string) => {
    setExpandedReviewGroupIds((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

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

  const formatClosedTime = (closedAt: string | null): string | null => {
    if (closedAt === null) return null;
    const parts = formatBotMessageTimestamp(closedAt, {
      is24Hour,
      nowMs: Number.isNaN(nowMs) ? undefined : nowMs,
      locale,
    });
    return parts?.label ?? null;
  };

  const makeDeleteHandler = (todo: BotTodo) =>
    canDeleteBotTodo(todo)
      ? (event: ReactMouseEvent<HTMLElement>) => {
          event.preventDefault();
          void openBotTodoContextMenu({
            botRef,
            todo,
            rawTodos,
            canDelete: canOperateTodos,
            position: { x: event.clientX, y: event.clientY },
            source: event.detail === 0 ? "keyboard" : "mouse",
          });
        }
      : undefined;

  const renderTodoTrees = (trees: ReadonlyArray<BotTodo>) =>
    visibleBotTodoRows(trees, collapsedTodos, expandedClosedTodoIds, expandedReviewGroupIds).map(
      (row) => {
        if (row.kind === "closed-group") {
          const closedPresentation = resolveClosedTodoGroupRowPresentation({
            parent: row.parent,
            depth: row.depth,
            insideReviewGroup: row.insideReviewGroup,
            maxIndentLevels: TODO_INDENT_LEVELS,
          });
          return (
            <ClosedTodoGroupRow
              key={`todo-closed:${row.parent.id}`}
              indentLevel={closedPresentation.indentLevel}
              count={row.count}
              expanded={row.expanded}
              under={closedPresentation.parentLabel}
              onToggle={() => toggleExpandedClosedTodos(row.parent.id)}
            />
          );
        }
        const { todo, depth, parent, reviewGroupDepth, insideReviewGroup } = row;
        const presentation = resolveBotTodoRowPresentation({
          todo,
          depth,
          parent,
          reviewGroupDepth,
          insideReviewGroup,
          maxIndentLevels: TODO_INDENT_LEVELS,
        });
        const isCollapsed =
          todo.children.length === 0
            ? null
            : isBotTodoCollapsed(todo, collapsedTodos, expandedReviewGroupIds, reviewGroupDepth);
        const onToggleRow = () => {
          if (isBotTodoCollapsedByDefault(todo, reviewGroupDepth)) {
            toggleExpandedReviewGroup(todo.id);
          } else {
            toggleTodo(todo.id);
          }
        };
        const closeable = canCloseBotTodo(todo);
        const stagedClose = closeable && stagedCloseDisplayIds.has(todo.id);
        const onCloseRow = closeable ? () => handleToggleCloseTodo(todo) : undefined;
        if (presentation.reviewGroupLevel !== null) {
          return (
            <ReviewGroupTodoRow
              key={`todo:${todo.id}`}
              todo={todo}
              indentLevel={presentation.indentLevel}
              level={presentation.reviewGroupLevel}
              depthClamped={presentation.depthClamped}
              under={presentation.parentLabel}
              count={reviewGroupItemCount(todo)}
              expanded={isCollapsed === false}
              onToggle={onToggleRow}
              canDelete={canOperateTodos}
              onDeleteContext={makeDeleteHandler(todo)}
              canClose={canOperateTodos && !sendingTodoCloses}
              stagedClose={stagedClose}
              onClose={onCloseRow}
            />
          );
        }
        const closedTime = isBotTodoClosed(todo.status) ? formatClosedTime(todo.closedAt) : null;
        return (
          <TodoRow
            key={`todo:${todo.id}`}
            todo={todo}
            indentLevel={presentation.indentLevel}
            under={presentation.parentLabel}
            closedTime={closedTime}
            collapsed={isCollapsed}
            onToggle={onToggleRow}
            canDelete={canOperateTodos}
            onDeleteContext={makeDeleteHandler(todo)}
            canClose={canOperateTodos && !sendingTodoCloses}
            stagedClose={stagedClose}
            onClose={onCloseRow}
          />
        );
      },
    );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="floating-bot-work-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 pb-3">
        {todos !== null && todos.open.length > 0 ? (
          <>
            <FloatingBotWorkSectionHeader
              title={gt({
                context: "section title, the to-dos not done or cancelled yet",
              })`Open to-dos`}
              count={openBotTodoCount(countBotTodos(todos.open))}
            />
            {renderTodoTrees(todos.open)}
          </>
        ) : null}

        {todos !== null && todos.review.length > 0 ? (
          <>
            <FloatingBotWorkSectionHeader
              title={gt({
                context: "section title, finished to-dos waiting for the user to check and close",
              })`Waiting for review`}
              count={countReviewBotTodosInTrees(todos.review)}
              action={
                <button
                  type="button"
                  aria-pressed={allReviewStaged}
                  disabled={!canOperateTodos || sendingTodoCloses}
                  onClick={handleToggleAllReviewCloses}
                  className={cn(
                    "inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-full border border-border/70 px-2 py-0.5 text-3xs font-medium transition-opacity disabled:cursor-default disabled:opacity-45",
                    allReviewStaged
                      ? "bg-foreground/[0.04] text-muted-foreground hover:bg-foreground/[0.08] dark:bg-white/[0.05] dark:hover:bg-white/[0.09]"
                      : "bg-foreground/[0.06] text-foreground hover:bg-foreground/[0.1] dark:bg-white/[0.08] dark:hover:bg-white/[0.14]",
                  )}
                >
                  {allReviewStaged ? (
                    <Undo2Icon aria-hidden className="size-2.5" />
                  ) : (
                    <CheckIcon aria-hidden className="size-2.5" />
                  )}
                  {allReviewStaged
                    ? gt({ context: "verb, unstage every review to-do marked to close" })`Undo all`
                    : gt({ context: "verb, close every to-do waiting for review" })`Close all`}
                </button>
              }
            />
            {renderTodoTrees(todos.review)}
          </>
        ) : null}

        {todos !== null && todos.closed.length > 0 ? (
          <>
            <FloatingBotWorkCollapsibleHeader
              title={gt`Closed to-dos`}
              count={countClosedBotTodosInTrees(todos.closed)}
              expanded={closedShown > 0}
              onToggle={() => setClosedShown(closedShown > 0 ? 0 : FLOATING_BOT_WORK_CLOSED_LIMIT)}
            />
            {closedShown > 0 ? (
              <>
                {todos.closed.slice(0, closedShown).map((tree) => renderTodoTrees([tree]))}
                {todos.closed.length - closedShown > 0 ? (
                  <FloatingBotWorkShowMore
                    count={Math.min(
                      todos.closed.length - closedShown,
                      FLOATING_BOT_WORK_CLOSED_LIMIT,
                    )}
                    onPress={() => setClosedShown(closedShown + FLOATING_BOT_WORK_CLOSED_LIMIT)}
                  />
                ) : null}
              </>
            ) : null}
          </>
        ) : null}

        {file === null ? (
          todoFile.error !== null ? (
            <FloatingBotWorkNote>{gt`Could not read the to-do list.`}</FloatingBotWorkNote>
          ) : todoFile.isPending ? (
            <div className="py-3">
              <Spinner size="xs" tone="muted" />
            </div>
          ) : null
        ) : todos === null ? (
          <FloatingBotWorkNote>
            {file.exists === false
              ? gt`The bot folder has no to-do list.`
              : gt`The to-do list has a format this version cannot read.`}
          </FloatingBotWorkNote>
        ) : todos.open.length + todos.review.length + todos.closed.length === 0 ? (
          <FloatingBotWorkNote>{gt`The to-do list is empty.`}</FloatingBotWorkNote>
        ) : null}
      </div>

      {stagedCloseCount > 0 || todoCloseFailure !== null ? (
        <div className="flex shrink-0 flex-col gap-1.5 border-t border-border/50 px-3 py-2.5">
          {todoCloseFailure !== null ? (
            <p role="alert" className="text-3xs text-destructive-foreground">
              {todoCloseFailure}
            </p>
          ) : null}
          {stagedCloseCount > 0 ? (
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={sendingTodoCloses}
                onClick={handleDiscardStagedCloses}
              >
                {gt({
                  context: "verb, discard staged review to-do closes without sending",
                })`Don't send`}
              </Button>
              <Button
                type="button"
                variant="default"
                size="sm"
                disabled={(!canOperateTodos && !sendingTodoCloses) || sendingTodoCloses}
                onClick={handleSendStagedCloses}
                className="min-w-0 flex-1"
              >
                {sendingTodoCloses ? <Spinner size="xs" /> : null}
                {gt({
                  context: "button label, send batched close message for staged review to-dos",
                })`${plural(
                  { count: stagedCloseCount },
                  {
                    one: part`Send ${{ count: stagedCloseCount }}`,
                    other: part`Send ${{ count: stagedCloseCount }}`,
                  },
                )}`}
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function ClosedTodoGroupRow({
  indentLevel,
  count,
  expanded,
  under,
  onToggle,
}: {
  readonly indentLevel: number;
  readonly count: number;
  readonly expanded: boolean;
  readonly under: string | null;
  readonly onToggle: () => void;
}) {
  const gt = useGT();
  return (
    <div
      className="relative flex min-h-7 items-center py-1"
      style={{ paddingLeft: indentLevel * TODO_INDENT_PX }}
    >
      {Array.from({ length: indentLevel }, (_, level) => (
        <span
          key={level}
          aria-hidden
          className="pointer-events-none absolute inset-y-0 flex w-4 justify-center"
          style={{ left: level * TODO_INDENT_PX }}
        >
          <span className="h-full w-px bg-border/60" />
        </span>
      ))}
      <button
        type="button"
        aria-expanded={expanded}
        onClick={onToggle}
        className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-lg py-0.5 text-left transition-opacity hover:opacity-80"
      >
        <span className="flex w-4 shrink-0 justify-center">
          <ChevronRightIcon
            aria-hidden
            className={cn(
              "size-3 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none",
              expanded && "rotate-90",
            )}
          />
        </span>
        <span className="flex w-3.5 shrink-0 justify-center">
          <TodoStatusIcon status="done" small />
        </span>
        <span className="min-w-0 flex-1 truncate text-2xs font-medium text-muted-foreground tabular-nums">
          {gt({
            context: "toggle label for folded completed sub-to-dos",
          })`${{ count }} completed`}
        </span>
        {under === null ? null : (
          <span className="ml-1 flex max-w-24 shrink items-center gap-0.5 text-3xs text-muted-foreground">
            <CornerDownRightIcon aria-hidden className="size-2.5 shrink-0 opacity-70" />
            <span className="truncate">{under}</span>
          </span>
        )}
      </button>
    </div>
  );
}

function ReviewGroupTodoRow({
  todo,
  indentLevel,
  level,
  depthClamped,
  under,
  count,
  expanded,
  onToggle,
  canDelete,
  onDeleteContext,
  canClose,
  stagedClose,
  onClose,
}: {
  readonly todo: BotTodo;
  readonly indentLevel: number;
  readonly level: BotTodoReviewGroupLevel;
  readonly depthClamped: boolean;
  readonly under: string | null;
  readonly count: number;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  readonly canDelete: boolean;
  readonly onDeleteContext?: ((event: ReactMouseEvent<HTMLElement>) => void) | undefined;
  readonly canClose: boolean;
  readonly stagedClose: boolean;
  readonly onClose?: (() => void) | undefined;
}) {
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
      data-indent-level={indentLevel}
      onContextMenu={onDeleteContext}
      className={cn("group/todo relative", level === 3 ? "py-0.5" : "py-1")}
      style={{ paddingLeft: indentLevel * TODO_INDENT_PX }}
    >
      {Array.from({ length: indentLevel }, (_, guideIndex) => (
        <span
          key={guideIndex}
          aria-hidden
          className="pointer-events-none absolute inset-y-0 flex w-4 justify-center"
          style={{ left: guideIndex * TODO_INDENT_PX }}
        >
          <span className="h-full w-px bg-border/60" />
        </span>
      ))}
      <div
        className={cn(
          "flex items-start gap-1.5 transition-colors",
          level === 1 &&
            "rounded-xl border border-border/50 bg-foreground/[0.045] px-2 py-2 hover:bg-foreground/[0.07] dark:bg-white/[0.055] dark:hover:bg-white/[0.085]",
          level === 2 &&
            "rounded-lg border border-border/35 bg-foreground/[0.025] px-2 py-1.5 hover:bg-foreground/[0.05] dark:bg-white/[0.03] dark:hover:bg-white/[0.06]",
          level === 3 &&
            "rounded-lg bg-foreground/[0.015] px-1.5 py-1 hover:bg-foreground/[0.045] dark:bg-white/[0.02] dark:hover:bg-white/[0.05]",
        )}
      >
        <button
          type="button"
          aria-expanded={expanded}
          onClick={onToggle}
          className="flex min-w-0 flex-1 cursor-pointer items-start gap-1.5 text-left"
        >
          <span className="flex h-4.5 shrink-0 items-center gap-1">
            <span className="flex w-4 justify-center">
              <ChevronRightIcon
                aria-hidden
                className={cn(
                  "size-3 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none",
                  expanded && "rotate-90",
                )}
              />
            </span>
            <span className="flex w-3.5 justify-center">
              {stagedClose ? (
                <CheckCircle2Icon aria-hidden className="size-3.5 text-success-foreground" />
              ) : (
                <ListTreeIcon
                  aria-hidden
                  className={cn(
                    level === 3 ? "size-3" : "size-3.5",
                    "text-warning-foreground",
                    level === 2 && "opacity-85",
                    level === 3 && "opacity-75",
                  )}
                />
              )}
            </span>
          </span>
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className={cn("flex gap-1.5", expanded ? "items-start" : "items-center")}>
              <span
                className={cn(
                  "min-w-0 flex-1 font-medium",
                  level === 3 ? "text-2xs" : "text-xs",
                  !expanded && "truncate",
                  expanded && "wrap-anywhere",
                  stagedClose
                    ? "text-muted-foreground line-through"
                    : level === 3
                      ? "text-foreground/90"
                      : "text-foreground",
                )}
              >
                {todo.title}
              </span>
              <span
                className={cn(
                  "shrink-0 rounded px-1.5 py-0.5 text-3xs font-semibold tabular-nums",
                  stagedClose || level === 3
                    ? "bg-foreground/[0.06] text-muted-foreground dark:bg-white/[0.08]"
                    : "bg-warning/15 text-warning-foreground",
                )}
              >
                {countLabel}
              </span>
            </span>
            {expanded && todo.content !== null ? (
              <span className="text-2xs text-muted-foreground wrap-anywhere">{todo.content}</span>
            ) : null}
            {showUnder ? (
              <span className="inline-flex max-w-full min-w-0 items-center gap-0.5 text-3xs text-muted-foreground">
                <CornerDownRightIcon aria-hidden className="size-2.5 shrink-0 opacity-70" />
                <span className="truncate">{under}</span>
              </span>
            ) : null}
          </span>
        </button>

        {onDeleteContext !== undefined && canDelete ? (
          <button
            type="button"
            aria-label={gt({ context: "verb, delete the to-do" })`Delete`}
            onClick={onDeleteContext}
            className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground opacity-0 transition-opacity group-hover/todo:opacity-100 hover:bg-destructive/15 hover:text-destructive-foreground focus-visible:opacity-100"
          >
            <Trash2Icon aria-hidden className="size-3" />
          </button>
        ) : null}

        {onClose === undefined ? null : (
          <button
            type="button"
            aria-label={closeGroupLabel}
            aria-pressed={stagedClose}
            disabled={!canClose}
            onClick={onClose}
            className={cn(
              "inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-full border border-border/70 px-2 py-0.5 text-3xs font-medium transition-opacity disabled:cursor-default disabled:opacity-45",
              stagedClose
                ? "bg-foreground/[0.04] text-muted-foreground hover:bg-foreground/[0.08] dark:bg-white/[0.05] dark:hover:bg-white/[0.09]"
                : "bg-foreground/[0.06] text-foreground hover:bg-foreground/[0.1] dark:bg-white/[0.08] dark:hover:bg-white/[0.14]",
            )}
          >
            {stagedClose ? (
              <Undo2Icon aria-hidden className="size-2.5" />
            ) : (
              <CheckIcon aria-hidden className="size-2.5" />
            )}
            {stagedClose
              ? gt({ context: "verb, unstage a review to-do marked to close" })`Undo`
              : gt({ context: "verb, close a reviewed to-do as done" })`Close`}
          </button>
        )}
      </div>
    </div>
  );
}

function TodoRow({
  todo,
  indentLevel,
  under,
  closedTime,
  collapsed,
  onToggle,
  canDelete,
  onDeleteContext,
  canClose,
  stagedClose,
  onClose,
}: {
  readonly todo: BotTodo;
  readonly indentLevel: number;
  readonly under: string | null;
  readonly closedTime: string | null;
  readonly collapsed: boolean | null;
  readonly onToggle: () => void;
  readonly canDelete: boolean;
  readonly onDeleteContext?: ((event: ReactMouseEvent<HTMLElement>) => void) | undefined;
  readonly canClose: boolean;
  readonly stagedClose: boolean;
  readonly onClose?: (() => void) | undefined;
}) {
  const gt = useGT();
  const [textOpen, setTextOpen] = useState(false);
  const closed = isBotTodoClosed(todo.status);
  const autoClosedLabel = gt({
    context: "badge on a closed to-do automatically closed by the assistant",
  })`Auto-closed`;
  const summary = collapsed === true ? countBotTodoSummary(todo.children) : null;
  const due =
    todo.dueAt === null
      ? null
      : new Date(todo.dueAt).toLocaleString(undefined, {
          month: "short",
          day: "numeric",
          hour: "numeric",
          minute: "2-digit",
        });
  const showContent = todo.content !== null && (!closed || textOpen);
  const showDue = due !== null && (!closed || textOpen);
  const showUnder = under !== null && (!closed || textOpen);
  const inlineSummary = closed && !textOpen && summary !== null;
  const showMetaRow = showUnder || showDue || (summary !== null && !inlineSummary);
  const iconStatus: BotTodoStatus = stagedClose ? "done" : todo.status;

  return (
    <div
      data-indent-level={indentLevel}
      onContextMenu={onDeleteContext}
      className={cn(
        "group/todo relative flex items-start rounded-lg transition-colors hover:bg-foreground/[0.04] dark:hover:bg-white/[0.045]",
        closed ? "min-h-7 py-1" : "min-h-9 py-1.5",
      )}
      style={{ paddingLeft: indentLevel * TODO_INDENT_PX }}
    >
      {Array.from({ length: indentLevel }, (_, level) => (
        <span
          key={level}
          aria-hidden
          className="pointer-events-none absolute inset-y-0 flex w-4 justify-center"
          style={{ left: level * TODO_INDENT_PX }}
        >
          <span className="h-full w-px bg-border/60" />
        </span>
      ))}

      {collapsed === null ? (
        <span className="flex h-4.5 shrink-0 items-center gap-1 pr-1.5">
          <span className="w-4" aria-hidden />
          <span className="flex w-3.5 justify-center">
            <TodoStatusIcon status={iconStatus} small={closed} />
          </span>
        </span>
      ) : (
        <button
          type="button"
          aria-expanded={!collapsed}
          aria-label={
            collapsed ? gt`Expand ${{ name: todo.title }}` : gt`Collapse ${{ name: todo.title }}`
          }
          onClick={onToggle}
          className="flex h-4.5 shrink-0 cursor-pointer items-center gap-1 pr-1.5 transition-opacity hover:opacity-70"
        >
          <span className="flex w-4 justify-center">
            <ChevronRightIcon
              aria-hidden
              className={cn(
                "size-3 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none",
                !collapsed && "rotate-90",
              )}
            />
          </span>
          <span className="flex w-3.5 justify-center">
            <TodoStatusIcon status={iconStatus} small={closed} />
          </span>
        </button>
      )}

      <button
        type="button"
        aria-expanded={textOpen}
        onClick={() => setTextOpen(!textOpen)}
        className="flex min-w-0 flex-1 cursor-pointer flex-col gap-0.5 text-left"
      >
        <span className={cn("flex gap-1.5", textOpen ? "items-start" : "items-center")}>
          <span
            className={cn(
              "min-w-0 flex-1",
              !textOpen && "truncate",
              textOpen && "wrap-anywhere",
              closed
                ? textOpen
                  ? "text-2xs text-foreground"
                  : "text-2xs text-muted-foreground"
                : stagedClose
                  ? "text-xs font-medium text-muted-foreground line-through"
                  : "text-xs font-medium text-foreground",
              todo.status === "cancelled" && "line-through",
            )}
          >
            {todo.title}
          </span>
          {closed && todo.autoClosed ? (
            <span className="shrink-0 rounded bg-foreground/[0.07] px-1.5 py-0.5 text-3xs font-medium text-info-foreground dark:bg-white/[0.09]">
              {autoClosedLabel}
            </span>
          ) : null}
          {inlineSummary ? <TodoSummary counts={summary} /> : null}
          {closed && closedTime !== null ? (
            <span className="shrink-0 text-3xs text-muted-foreground tabular-nums">
              {closedTime}
            </span>
          ) : null}
        </span>

        {closed && todo.autoCloseReason !== null ? (
          <span
            className={cn("text-3xs text-muted-foreground wrap-anywhere", !textOpen && "truncate")}
          >
            {todo.autoCloseReason}
          </span>
        ) : null}

        {showContent ? (
          <span
            className={cn(
              "text-2xs text-muted-foreground wrap-anywhere",
              !textOpen && "line-clamp-2",
            )}
          >
            {todo.content}
          </span>
        ) : null}

        {showMetaRow ? (
          <span className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-3xs text-muted-foreground">
            {showUnder ? (
              <span className="inline-flex max-w-full min-w-0 items-center gap-0.5">
                <CornerDownRightIcon aria-hidden className="size-2.5 shrink-0 opacity-70" />
                <span className="truncate">{under}</span>
              </span>
            ) : null}
            {showDue ? <span>{due}</span> : null}
            {summary !== null && !inlineSummary ? <TodoSummary counts={summary} /> : null}
          </span>
        ) : null}
      </button>

      {onDeleteContext !== undefined && canDelete ? (
        <button
          type="button"
          aria-label={gt({ context: "verb, delete the to-do" })`Delete`}
          onClick={onDeleteContext}
          className="ml-1 inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground opacity-0 transition-opacity group-hover/todo:opacity-100 hover:bg-destructive/15 hover:text-destructive-foreground focus-visible:opacity-100"
        >
          <Trash2Icon aria-hidden className="size-3" />
        </button>
      ) : null}

      {onClose === undefined ? null : (
        <button
          type="button"
          aria-label={
            stagedClose
              ? gt`Keep ${{ title: todo.title }} waiting for review`
              : gt`Close ${{ title: todo.title }}`
          }
          aria-pressed={stagedClose}
          disabled={!canClose}
          onClick={onClose}
          className={cn(
            "ml-1.5 inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-full border border-border/70 px-2 py-0.5 text-3xs font-medium transition-opacity disabled:cursor-default disabled:opacity-45",
            stagedClose
              ? "bg-foreground/[0.04] text-muted-foreground hover:bg-foreground/[0.08] dark:bg-white/[0.05] dark:hover:bg-white/[0.09]"
              : "bg-foreground/[0.06] text-foreground hover:bg-foreground/[0.1] dark:bg-white/[0.08] dark:hover:bg-white/[0.14]",
          )}
        >
          {stagedClose ? (
            <Undo2Icon aria-hidden className="size-2.5" />
          ) : (
            <CheckIcon aria-hidden className="size-2.5" />
          )}
          {stagedClose
            ? gt({ context: "verb, unstage a review to-do marked to close" })`Undo`
            : gt({ context: "verb, close a reviewed to-do as done" })`Close`}
        </button>
      )}
    </div>
  );
}

function TodoSummary({ counts }: { readonly counts: BotTodoCounts }) {
  return (
    <span className="inline-flex items-center gap-2">
      {BOT_TODO_SUMMARY_ORDER.filter((status: KnownBotTodoStatus) => counts[status] > 0).map(
        (status) => (
          <span key={status} className="inline-flex items-center gap-0.5 text-3xs tabular-nums">
            <TodoStatusIcon status={status} small />
            <span>{counts[status]}</span>
          </span>
        ),
      )}
      {counts.unknown > 0 ? (
        <span className="inline-flex items-center gap-0.5 text-3xs tabular-nums">
          <TodoStatusIcon status="unknown" small />
          <span>{counts.unknown}</span>
        </span>
      ) : null}
    </span>
  );
}
