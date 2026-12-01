import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { BoardCard, EnvironmentId } from "@t3tools/contracts";
import { StackActions, useNavigation } from "@react-navigation/native";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { EmptyState } from "../../components/ui/EmptyState";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useNowMinuteMs } from "../../lib/clock";
import { cn } from "../../lib/cn";
import { useEnvironments } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  type BoardPlanDraft,
  type BoardRequirementProgress,
  boardMobileSections,
} from "./boardSections";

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

/** A task in its requirement's list; it opens in place on the agent's steps and its thread. */
function TaskRow(props: { readonly task: BoardCard; readonly onOpenThread: (() => void) | null }) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const { task } = props;
  const done = task.column === "done";
  const stepsDone = task.steps.filter((step) => step.status === "done").length;
  const current = task.steps.find((step) => step.status === "running")?.text ?? null;
  return (
    <View className="border-t border-border-subtle">
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen(!open)}
        className="flex-row items-center gap-2 py-2 active:bg-subtle"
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
        <ExecutorTag executor={task.executor} />
      </Pressable>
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

/** A plan waiting for the user: one line until opened, then its tasks and the two answers. */
function DraftRow(props: {
  readonly draft: BoardPlanDraft;
  readonly onConfirm: () => void;
  readonly onReject: () => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const { draft } = props;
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
          {gt("{count} tasks", { count: draft.tasks.length })}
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
            <View key={task.id} className="flex-row items-center gap-2">
              <Text className="min-w-0 flex-1 text-sm text-foreground-secondary" numberOfLines={1}>
                {`${index + 1}. ${task.title}`}
              </Text>
              <ExecutorTag executor={task.executor} />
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

/** A requirement's progress; it opens in place on its tasks. */
function RequirementRow(props: {
  readonly entry: BoardRequirementProgress;
  readonly now: number;
  readonly openThread: (card: BoardCard) => (() => void) | null;
}) {
  const [open, setOpen] = useState(false);
  const { requirement, done, doing, ready, total, tasks } = props.entry;
  const waiting = total - done - doing - ready;
  return (
    <View className="border-b border-border-subtle px-5 py-3">
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen(!open)}
        className="gap-1.5 active:opacity-70"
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
        {/* Done, under way, ready, then waiting: the same four parts as on the web board. */}
        <View className="h-1.5 flex-row gap-0.5">
          {done > 0 ? (
            <View className="rounded-full bg-adaptive-emerald-500" style={{ flex: done }} />
          ) : null}
          {doing > 0 ? (
            <View className="rounded-full bg-adaptive-sky-600" style={{ flex: doing }} />
          ) : null}
          {ready > 0 ? (
            <View className="rounded-full bg-adaptive-sky-500 opacity-40" style={{ flex: ready }} />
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
      {open ? (
        <View className="mt-2">
          {tasks.map((task) => (
            <TaskRow key={task.id} task={task} onOpenThread={props.openThread(task)} />
          ))}
        </View>
      ) : null}
    </View>
  );
}

function EnvironmentBoard(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string | null;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const mutate = useAtomCommand(serverEnvironment.mutateBoard, "board");
  const now = useNowMinuteMs();
  const result = useAtomValue(
    serverEnvironment.boardLive({ environmentId: props.environmentId, input: {} }),
  );
  const list = Option.getOrNull(AsyncResult.value(result));
  if (list === null) return null;
  const sections = boardMobileSections(list.cards, now);
  const byId = new Map(list.cards.map((card) => [card.id, card]));
  const openThread = (card: BoardCard) => {
    const threadId = card.threadIds.at(-1);
    return threadId === undefined
      ? null
      : () =>
          navigation.dispatch(
            StackActions.push("Thread", scopeThreadRef(props.environmentId, threadId)),
          );
  };
  const parentTitle = (card: BoardCard) =>
    card.parentCardId === null ? null : (byId.get(card.parentCardId)?.title ?? null);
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
                void mutate({
                  environmentId: props.environmentId,
                  input: { type: "plan.confirm", cardId: draft.requirement.id },
                })
              }
              onReject={() =>
                void mutate({
                  environmentId: props.environmentId,
                  input: { type: "plan.reject", cardId: draft.requirement.id },
                })
              }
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
          {sections.requirements.map((entry) => (
            <RequirementRow
              key={entry.requirement.id}
              entry={entry}
              now={now}
              openThread={openThread}
            />
          ))}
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
    </View>
  );
}

/** The board on the phone: what needs the user, and how the work is coming along. */
export function BoardScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { environments, isReady } = useEnvironments();
  if (isReady && environments.length === 0) {
    return (
      <EmptyState
        variant="plain"
        title={gt("No environment connected")}
        detail={gt("Connect an environment to see its board.")}
      />
    );
  }
  return (
    <ScreenScrollView
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={{ paddingBottom: insets.bottom + 96 }}
    >
      {environments.map((environment) => (
        <EnvironmentBoard
          key={environment.environmentId}
          environmentId={environment.environmentId}
          label={environments.length > 1 ? environment.label : null}
        />
      ))}
    </ScreenScrollView>
  );
}
