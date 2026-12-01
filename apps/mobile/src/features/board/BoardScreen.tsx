import { useAtomValue } from "@effect/atom-react";
import type { MenuAction } from "@react-native-menu/menu";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { BoardCard, BoardMutation, EnvironmentId } from "@t3tools/contracts";
import { StackActions, useNavigation } from "@react-navigation/native";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { type ComponentRef, type ReactNode, useRef, useState } from "react";
import { Pressable, type ScrollViewInstance, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { EmptyState } from "../../components/ui/EmptyState";
import { Menu } from "../../components/ui/Menu";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { Toast } from "../../components/ui/Toast";
import { useNowMinuteMs } from "../../lib/clock";
import { cn } from "../../lib/cn";
import { useEnvironments } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useWorkspaceTabs } from "../layout/workspace/WorkspaceTabsContext";
import {
  type BoardPartProgress,
  type BoardPlanDraft,
  type BoardRequirementProgress,
  boardMobileSections,
} from "./boardSections";

type RowView = ComponentRef<typeof View>;

/** What a row's "⋯" asked for: a column to move the card to, sending it back, or deleting it. */
type CardAction = (card: BoardCard, action: string) => void;

function SectionTitle(props: { readonly children: string }) {
  return (
    <Text className="px-5 pb-1 pt-5 font-t3-medium text-xs text-foreground-muted">
      {props.children}
    </Text>
  );
}

/** A card row; it opens the card's newest thread when there is one. */
function CardRow(props: {
  readonly card: BoardCard;
  readonly detail?: string | null;
  readonly onOpen: (() => void) | null;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      disabled={props.onOpen === null}
      onPress={props.onOpen ?? undefined}
      className="gap-0.5 border-b border-border-subtle px-5 py-3 active:bg-subtle"
    >
      <Text className="font-t3-medium text-base text-foreground" numberOfLines={1}>
        {props.card.title}
      </Text>
      {props.detail ? (
        <Text className="text-xs text-foreground-muted" numberOfLines={2}>
          {props.detail}
        </Text>
      ) : null}
    </Pressable>
  );
}

const STEP_MARK = { done: "✓", running: "●", pending: "○" } as const;

const dayOf = (ms: number) => {
  const date = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
};

/** A due date as the web board shows it: red with a warning sign once late, amber today and tomorrow. */
function DueTag(props: { readonly dueDate: string; readonly now: number }) {
  const gt = useGT();
  const days = Math.round(
    (Date.parse(`${props.dueDate}T00:00:00Z`) - Date.parse(`${dayOf(props.now)}T00:00:00Z`)) /
      86_400_000,
  );
  const [, month, day] = props.dueDate.split("-");
  const label =
    days < 0
      ? `⚠ ${gt("{count} days overdue", { count: -days })}`
      : days === 0
        ? gt("Today", { $context: "due date label" })
        : days === 1
          ? gt("Tomorrow", { $context: "due date label" })
          : `${Number(month)}/${Number(day)}`;
  return (
    <Text
      className={cn(
        "overflow-hidden rounded-full px-2 text-xs",
        days < 0
          ? "bg-danger/15 text-danger-foreground"
          : days <= 1
            ? "bg-warning/15 text-warning-foreground"
            : "bg-subtle text-foreground-muted",
      )}
    >
      {label}
    </Text>
  );
}

/** Who does a task: the user's own work stands out, since it waits on them. */
function ExecutorTag(props: { readonly executor: "agent" | "human" }) {
  const gt = useGT();
  return (
    <Text
      className={cn(
        "overflow-hidden rounded px-1.5 text-xs",
        props.executor === "human"
          ? "bg-warning/15 text-warning-foreground"
          : "bg-subtle text-foreground-muted",
      )}
    >
      {props.executor === "human"
        ? gt("Me", { $context: "a task the user does themselves" })
        : gt("AI", { $context: "a task an agent does" })}
    </Text>
  );
}

/** A small label beside a row's title. */
function Tag(props: { readonly children: string }) {
  return (
    <Text className="overflow-hidden rounded bg-subtle px-1.5 text-xs text-foreground-muted">
      {props.children}
    </Text>
  );
}

/** A row's "⋯": move the card, send it back with a note, or delete it. A planned card can only go. */
function CardMenu(props: { readonly card: BoardCard; readonly onAction: CardAction }) {
  const gt = useGT();
  const { card } = props;
  const columns = [
    { id: "todo", title: gt("To do", { $context: "board column of work not started" }) },
    { id: "doing", title: gt("In progress", { $context: "board column of work under way" }) },
    {
      id: "review",
      title: gt("To review", {
        $context: "board column of work waiting for the user to check it",
      }),
    },
  ];
  const actions: Array<MenuAction> = [
    ...(card.draft
      ? []
      : [
          {
            id: "move",
            title: gt("Move to…"),
            subactions: columns.map((column) => ({
              ...column,
              state: card.column === column.id ? ("on" as const) : undefined,
            })),
          },
        ]),
    // Work an agent stopped on goes back to its thread with what is missing.
    ...(!card.draft &&
    (card.column === "review" || card.column === "done") &&
    card.threadIds.length + card.pastThreadIds.length > 0
      ? [{ id: "sendBack", title: gt("Send back…") }]
      : []),
    { id: "delete", title: gt("Delete"), attributes: { destructive: true } },
  ];
  return (
    <Menu
      actions={actions}
      onPressAction={({ nativeEvent }) => props.onAction(card, nativeEvent.event)}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt("Actions for {title}", { title: card.title })}
        hitSlop={6}
        className="h-8 w-8 items-center justify-center"
      >
        <SymbolView
          name="ellipsis"
          size={16}
          tintColorClassName="accent-icon-muted"
          type="monochrome"
        />
      </Pressable>
    </Menu>
  );
}

/** A task in its requirement's list; it opens in place on the agent's steps and its thread. */
function TaskRow(props: {
  readonly task: BoardCard;
  readonly onOpenThread: (() => void) | null;
  readonly onAction: CardAction;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const { task } = props;
  const done = task.column === "done";
  const stepsDone = task.steps.filter((step) => step.status === "done").length;
  const current = task.steps.find((step) => step.status === "running")?.text ?? null;
  return (
    <View className="border-t border-border-subtle">
      <View className="flex-row items-center gap-1">
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: open }}
          onPress={() => setOpen(!open)}
          className="min-w-0 flex-1 flex-row items-center gap-2 py-2 active:bg-subtle"
        >
          <Text className="w-4 text-xs text-foreground-muted">
            {done ? "✓" : task.column === "todo" ? "○" : "●"}
          </Text>
          <View className="min-w-0 flex-1">
            <Text
              className={cn(
                "text-sm",
                done ? "text-foreground-muted line-through" : "text-foreground",
              )}
              numberOfLines={1}
            >
              {task.title}
            </Text>
            {/* Opened, the steps below say this already. */}
            {!done && !open && current !== null ? (
              <Text className="text-xs text-foreground-secondary" numberOfLines={1}>
                {gt("Now: {step}", { step: current })}
              </Text>
            ) : null}
          </View>
          {!done && !open && task.steps.length > 0 ? (
            <Text className="text-xs text-foreground-muted">
              {gt("{done}/{total} steps", { done: stepsDone, total: task.steps.length })}
            </Text>
          ) : null}
          {/* An agent's task is done in the requirement's own thread, after the ones before it. */}
          {task.executor === "human" ? (
            <ExecutorTag executor="human" />
          ) : (
            <Tag>{gt("Requirement thread")}</Tag>
          )}
        </Pressable>
        <CardMenu card={task} onAction={props.onAction} />
      </View>
      {open ? (
        <View className="gap-1 pb-3 pl-6">
          {task.steps.map((step) => (
            <Text
              key={step.text}
              className={cn(
                "text-xs",
                step.status === "done" ? "text-foreground-muted" : "text-foreground-secondary",
              )}
            >
              {`${STEP_MARK[done && step.status === "running" ? "pending" : step.status]} ${step.text}`}
              {step.doneWhen === undefined && (step.status !== "done" || step.result === undefined)
                ? ""
                : `\n    ⚑ ${[step.doneWhen, step.status === "done" ? step.result : undefined]
                    .filter((part) => part !== undefined)
                    .join(" · ")}`}
            </Text>
          ))}
          {task.steps.length === 0 && task.threadIds.length > 0 && !done ? (
            <Text className="text-xs text-foreground-muted">
              {gt("The agent has not listed its steps yet.")}
            </Text>
          ) : null}
          {props.onOpenThread === null ? null : (
            <View className="flex-row pt-1">
              <Button
                size="compact"
                tone="secondary"
                label={gt("Open thread")}
                onPress={props.onOpenThread}
              />
            </View>
          )}
        </View>
      ) : null}
    </View>
  );
}

/** A sub-requirement in its requirement's list: worked in a new thread of its own; it opens its row. */
function PartRow(props: {
  readonly part: BoardPartProgress;
  readonly onOpen: (() => void) | null;
  readonly onAction: CardAction;
}) {
  const gt = useGT();
  const { requirement, done, total } = props.part;
  const finished = requirement.column === "done";
  return (
    <View className="flex-row items-center gap-1 border-t border-border-subtle">
      <Pressable
        accessibilityRole="button"
        disabled={props.onOpen === null}
        onPress={props.onOpen ?? undefined}
        className="min-w-0 flex-1 flex-row items-center gap-2 py-2 active:bg-subtle"
      >
        <Text className="w-4 text-xs text-foreground-muted">
          {finished ? "✓" : requirement.column === "todo" ? "○" : "●"}
        </Text>
        <Text
          className={cn(
            "min-w-0 flex-1 text-sm",
            finished ? "text-foreground-muted line-through" : "text-foreground",
          )}
          numberOfLines={1}
        >
          {requirement.title}
        </Text>
        <Tag>{gt("Sub-requirement")}</Tag>
        <Text className="text-xs text-foreground-muted">{`${done}/${total}`}</Text>
        <Tag>{gt("New thread")}</Tag>
      </Pressable>
      <CardMenu card={requirement} onAction={props.onAction} />
    </View>
  );
}

/** A card in a plan waiting for the user, with its "⋯" to take it out of the plan. */
function PlannedLine(props: {
  readonly card: BoardCard;
  readonly label: string;
  readonly tag: ReactNode;
  readonly indent?: boolean;
  readonly onAction: CardAction;
}) {
  return (
    <View className={cn("flex-row items-center gap-2", props.indent && "pl-4")}>
      <Text className="min-w-0 flex-1 text-sm text-foreground-secondary" numberOfLines={1}>
        {props.label}
      </Text>
      {props.tag}
      <CardMenu card={props.card} onAction={props.onAction} />
    </View>
  );
}

/** A plan waiting for the user: one line until opened, then its tasks and the two answers. */
function DraftRow(props: {
  readonly draft: BoardPlanDraft;
  readonly onConfirm: () => void;
  readonly onReject: () => void;
  readonly onAction: CardAction;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const { draft } = props;
  const taskCount = draft.parts.reduce((sum, part) => sum + part.tasks.length, draft.tasks.length);
  return (
    <View className="gap-2 border-b border-border-subtle px-5 py-3">
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen(!open)}
        className="flex-row items-center gap-2 active:opacity-70"
      >
        <Text className="min-w-0 flex-1 font-t3-medium text-base text-foreground" numberOfLines={1}>
          {draft.isNew
            ? draft.requirement.title
            : gt("Split “{title}”", { title: draft.requirement.title })}
        </Text>
        <Text className="text-xs text-foreground-muted">
          {gt("{count} tasks", { count: taskCount })}
        </Text>
        <Text className="text-xs text-warning-foreground">
          {open
            ? gt("Hide", { $context: "plans waiting" })
            : gt("View", { $context: "plans waiting" })}
        </Text>
      </Pressable>
      {open ? (
        <>
          {draft.tasks.map((task, index) => (
            <PlannedLine
              key={task.id}
              card={task}
              label={`${index + 1}. ${task.title}`}
              tag={<ExecutorTag executor={task.executor} />}
              onAction={props.onAction}
            />
          ))}
          {draft.parts.map((part) => (
            <View key={part.requirement.id} className="gap-2">
              <PlannedLine
                card={part.requirement}
                label={part.requirement.title}
                tag={<Tag>{gt("Sub-requirement")}</Tag>}
                onAction={props.onAction}
              />
              {part.tasks.map((task, index) => (
                <PlannedLine
                  key={task.id}
                  card={task}
                  label={`${index + 1}. ${task.title}`}
                  tag={<ExecutorTag executor={task.executor} />}
                  indent
                  onAction={props.onAction}
                />
              ))}
            </View>
          ))}
          <View className="flex-row gap-2">
            <Button size="compact" label={gt("Put it on the board")} onPress={props.onConfirm} />
            <Button
              size="compact"
              tone="secondary"
              label={gt("Not this")}
              onPress={props.onReject}
            />
          </View>
        </>
      ) : null}
    </View>
  );
}

/** A requirement's progress; it opens in place on its tasks and sub-requirements. */
function RequirementRow(props: {
  readonly entry: BoardRequirementProgress;
  readonly now: number;
  readonly open: boolean;
  readonly onToggle: () => void;
  /** Hands over the row, so another row can scroll the board to it. */
  readonly attach: (view: RowView | null) => void;
  readonly openThread: (card: BoardCard) => (() => void) | null;
  /** The requirements that have a row of their own to open. */
  readonly listed: ReadonlySet<string>;
  readonly onOpenCard: (id: string) => void;
  readonly onAction: CardAction;
}) {
  const gt = useGT();
  const { requirement, done, doing, ready, total, tasks, parts, partOf } = props.entry;
  const waiting = total - done - doing - ready;
  const opener = (id: string) => (props.listed.has(id) ? () => props.onOpenCard(id) : null);
  const openPartOf = partOf === null ? null : opener(partOf.id);
  return (
    <View ref={(view) => props.attach(view)} className="border-b border-border-subtle px-5 py-3">
      <View className="flex-row items-start gap-1">
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: props.open }}
          onPress={props.onToggle}
          className="min-w-0 flex-1 gap-1.5 active:opacity-70"
        >
          <View className="flex-row items-center gap-2">
            <Text
              className="min-w-0 flex-1 font-t3-medium text-base text-foreground"
              numberOfLines={1}
            >
              {requirement.title}
            </Text>
            <Text className="text-xs text-foreground-muted">{`${done}/${total}`}</Text>
          </View>
          {partOf === null ? null : (
            <Pressable
              accessibilityRole="link"
              disabled={openPartOf === null}
              onPress={openPartOf ?? undefined}
              className="self-start active:opacity-70"
            >
              <Text className="text-xs text-foreground-secondary" numberOfLines={1}>
                {gt("Part of “{title}”", { title: partOf.title })}
              </Text>
            </Pressable>
          )}
          {/* Done, under way, ready, then waiting: the same four parts as on the web board. */}
          <View className="h-1.5 flex-row gap-0.5">
            {done > 0 ? (
              <View className="rounded-full bg-adaptive-emerald-500" style={{ flex: done }} />
            ) : null}
            {doing > 0 ? (
              <View className="rounded-full bg-adaptive-sky-600" style={{ flex: doing }} />
            ) : null}
            {ready > 0 ? (
              <View
                className="rounded-full bg-adaptive-sky-500 opacity-40"
                style={{ flex: ready }}
              />
            ) : null}
            {waiting > 0 ? (
              <View
                className="rounded-full border border-dashed border-foreground-muted"
                style={{ flex: waiting }}
              />
            ) : null}
          </View>
          {requirement.dueDate === null ? null : (
            <View className="flex-row">
              <DueTag dueDate={requirement.dueDate} now={props.now} />
            </View>
          )}
        </Pressable>
        <CardMenu card={requirement} onAction={props.onAction} />
      </View>
      {props.open ? (
        <View className="mt-2">
          {tasks.map((task) => (
            <TaskRow
              key={task.id}
              task={task}
              onOpenThread={props.openThread(task)}
              onAction={props.onAction}
            />
          ))}
          {parts.map((part) => (
            <PartRow
              key={part.requirement.id}
              part={part}
              onOpen={opener(part.requirement.id)}
              onAction={props.onAction}
            />
          ))}
        </View>
      ) : null}
    </View>
  );
}

function EnvironmentBoard(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string | null;
  /** Scrolls the board to a row. */
  readonly reveal: (row: RowView) => void;
  /** A card was deleted: the board offers to bring it back for a while. */
  readonly onArchived: (card: BoardCard) => void;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const mutate = useAtomCommand(serverEnvironment.mutateBoard, "board");
  const now = useNowMinuteMs();
  const [openIds, setOpenIds] = useState<ReadonlySet<string>>(new Set());
  const [archiveOpen, setArchiveOpen] = useState(false);
  const rows = useRef(new Map<string, RowView>());
  const result = useAtomValue(
    serverEnvironment.boardLive({ environmentId: props.environmentId, input: {} }),
  );
  const list = Option.getOrNull(AsyncResult.value(result));
  if (list === null) return null;
  const sections = boardMobileSections(list.cards, now);
  const byId = new Map(list.cards.map((card) => [card.id, card]));
  const run = (input: BoardMutation) => mutate({ environmentId: props.environmentId, input });
  const openThread = (card: BoardCard) => {
    // A requirement's thread moves on to its next task; the done one keeps a note of it.
    const threadId = card.threadIds.at(-1) ?? card.pastThreadIds.at(-1);
    return threadId === undefined
      ? null
      : () =>
          navigation.dispatch(
            StackActions.push("Thread", scopeThreadRef(props.environmentId, threadId)),
          );
  };
  const parentTitle = (card: BoardCard) =>
    card.parentCardId === null ? null : (byId.get(card.parentCardId)?.title ?? null);
  const toggle = (id: string) =>
    setOpenIds((ids) => {
      const next = new Set(ids);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  const listed = new Set<string>(sections.requirements.map((entry) => entry.requirement.id));
  const openCard = (id: string) => {
    setOpenIds((ids) => new Set(ids).add(id));
    const row = rows.current.get(id);
    if (row !== undefined) props.reveal(row);
  };
  const act: CardAction = (card, action) => {
    if (action === "todo" || action === "doing" || action === "review") {
      void run({ type: "card.move", cardId: card.id, column: action });
    } else if (action === "sendBack") {
      Dialog.prompt({
        title: gt("Send back"),
        message: gt("What is still missing? It goes to the card's thread, which carries on."),
        initialValue: "",
        confirmText: gt("Send back"),
        onConfirm: (note) => {
          // Without a note the thread hears nothing, and the card would sit in doing.
          if (note.trim().length === 0) return;
          void run({ type: "card.sendBack", cardId: card.id, note: note.slice(0, 10_000) });
        },
      });
    } else if (action === "delete") {
      // A planned card the user has not taken goes for good; anything else waits in Archived.
      if (card.draft) {
        void run({ type: "card.delete", cardId: card.id });
      } else {
        void run({ type: "card.archive", cardId: card.id }).then((archived) => {
          if (AsyncResult.isSuccess(archived)) props.onArchived(card);
        });
      }
    }
  };
  const deleteForGood = (card: BoardCard, tasks: number) =>
    Dialog.confirm({
      title: gt("Delete “{title}” permanently?", { title: card.title }),
      message: gt(
        "{count, plural, =0 {This cannot be undone.} one {Its task goes with it. This cannot be undone.} other {Its {count} tasks go with it. This cannot be undone.}}",
        { count: tasks },
      ),
      confirmText: gt("Delete permanently"),
      destructive: true,
      onConfirm: () => void run({ type: "card.delete", cardId: card.id }),
    });
  const empty =
    sections.drafts.length === 0 &&
    sections.waiting.length === 0 &&
    sections.requirements.length === 0 &&
    sections.finished.length === 0;
  return (
    <View>
      {props.label === null ? null : (
        <Text className="px-5 pt-4 font-t3-bold text-sm text-foreground">{props.label}</Text>
      )}
      {empty ? (
        <Text className="px-5 py-3 text-sm text-foreground-muted">
          {gt("Nothing on the board needs you.")}
        </Text>
      ) : null}
      {sections.drafts.length > 0 ? (
        <>
          <SectionTitle>{gt("Plans waiting for you")}</SectionTitle>
          {sections.drafts.map((draft) => (
            <DraftRow
              key={draft.requirement.id}
              draft={draft}
              onConfirm={() =>
                void run({
                  type: "plan.confirm",
                  cardId: draft.requirement.id,
                  taskIds: draft.planIds,
                })
              }
              onReject={() =>
                void run({
                  type: "plan.reject",
                  cardId: draft.requirement.id,
                  taskIds: draft.planIds,
                })
              }
              onAction={act}
            />
          ))}
        </>
      ) : null}
      {sections.waiting.length > 0 ? (
        <>
          <SectionTitle>{gt("Waiting on you")}</SectionTitle>
          {sections.waiting.map((card) => (
            <CardRow
              key={card.id}
              card={card}
              detail={
                card.column === "review"
                  ? gt("Check what the agent did")
                  : (parentTitle(card) ?? gt("Your task"))
              }
              onOpen={openThread(card)}
            />
          ))}
        </>
      ) : null}
      {sections.requirements.length > 0 ? (
        <>
          <SectionTitle>{gt("Requirements")}</SectionTitle>
          {sections.requirements.map((entry) => {
            const id = entry.requirement.id;
            return (
              <RequirementRow
                key={id}
                entry={entry}
                now={now}
                open={openIds.has(id)}
                onToggle={() => toggle(id)}
                attach={(view) => {
                  if (view === null) rows.current.delete(id);
                  else rows.current.set(id, view);
                }}
                openThread={openThread}
                listed={listed}
                onOpenCard={openCard}
                onAction={act}
              />
            );
          })}
        </>
      ) : null}
      {sections.finished.length > 0 ? (
        <>
          <SectionTitle>{gt("Finished this week")}</SectionTitle>
          {sections.finished.map((card) => (
            <CardRow
              key={card.id}
              card={card}
              detail={card.summaryHeadline ?? parentTitle(card)}
              onOpen={openThread(card)}
            />
          ))}
        </>
      ) : null}
      {sections.archived.length > 0 ? (
        <>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: archiveOpen }}
            onPress={() => setArchiveOpen(!archiveOpen)}
            className="flex-row items-end justify-between pr-5 active:opacity-70"
          >
            <SectionTitle>
              {gt("Archived ({count})", { count: sections.archived.length })}
            </SectionTitle>
            <Text className="pb-1 text-xs text-warning-foreground">
              {archiveOpen
                ? gt("Hide", { $context: "archived cards" })
                : gt("View", { $context: "archived cards" })}
            </Text>
          </Pressable>
          {archiveOpen
            ? sections.archived.map(({ card, tasks }) => {
                const detail =
                  card.parentCardId === null
                    ? tasks > 0
                      ? gt("{count} tasks", { count: tasks })
                      : null
                    : parentTitle(card);
                return (
                  <View key={card.id} className="gap-2 border-b border-border-subtle px-5 py-3">
                    <View className="gap-0.5">
                      <Text className="font-t3-medium text-base text-foreground" numberOfLines={1}>
                        {card.title}
                      </Text>
                      {detail === null ? null : (
                        <Text className="text-xs text-foreground-muted" numberOfLines={1}>
                          {detail}
                        </Text>
                      )}
                    </View>
                    <View className="flex-row gap-2">
                      <Button
                        size="compact"
                        tone="secondary"
                        label={gt("Restore")}
                        onPress={() => void run({ type: "card.restore", cardId: card.id })}
                      />
                      <Button
                        size="compact"
                        tone="danger"
                        label={gt("Delete permanently")}
                        onPress={() => deleteForGood(card, tasks)}
                      />
                    </View>
                  </View>
                );
              })
            : null}
        </>
      ) : null}
    </View>
  );
}

/** The board on the phone: what needs the user, and how the work is coming along. */
export function BoardScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const workspace = useWorkspaceTabs();
  const { environments, isReady } = useEnvironments();
  const mutate = useAtomCommand(serverEnvironment.mutateBoard, "board");
  const scroll = useRef<ScrollViewInstance>(null);
  const [archived, setArchived] = useState<{
    readonly environmentId: EnvironmentId;
    readonly card: BoardCard;
  } | null>(null);
  if (isReady && environments.length === 0) {
    return (
      <EmptyState
        variant="plain"
        title={gt("No environment connected")}
        detail={gt("Connect an environment to see its board.")}
      />
    );
  }
  const reveal = (row: RowView) => {
    const content = scroll.current?.getInnerViewRef();
    if (content == null) return;
    // Leaves room for the header above the row.
    row.measureLayout(content, (_x, y) =>
      scroll.current?.scrollTo({ y: Math.max(0, y - insets.top - 64), animated: true }),
    );
  };
  return (
    <>
      <ScreenScrollView
        ref={scroll}
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={{ paddingBottom: insets.bottom + 96 }}
      >
        {environments.map((environment) => (
          <EnvironmentBoard
            key={environment.environmentId}
            environmentId={environment.environmentId}
            label={environments.length > 1 ? environment.label : null}
            reveal={reveal}
            onArchived={(card) => {
              const next = { environmentId: environment.environmentId, card };
              setArchived(next);
              setTimeout(
                () => setArchived((current) => (current === next ? null : current)),
                10_000,
              );
            }}
          />
        ))}
      </ScreenScrollView>
      {archived === null ? null : (
        <View
          className="absolute z-[100]"
          pointerEvents="box-none"
          style={{
            bottom: Math.max(insets.bottom, workspace?.bottomClearance ?? 0) + 12,
            left: 16,
            right: 16,
          }}
        >
          <Toast
            key={archived.card.id}
            message={gt("“{title}” archived", { title: archived.card.title })}
            singleLine
            action={{
              label: gt("Undo"),
              onPress: () => {
                setArchived(null);
                void mutate({
                  environmentId: archived.environmentId,
                  input: { type: "card.restore", cardId: archived.card.id },
                });
              },
            }}
            dismissMode="swipe"
            onDismiss={() => setArchived((current) => (current === archived ? null : current))}
          />
        </View>
      )}
    </>
  );
}
