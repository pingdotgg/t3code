import { useAtomValue } from "@effect/atom-react";
import {
  type Bot,
  type EnvironmentId,
  type OrchestrationV2ThreadShell,
  type ProjectId,
  type ScheduledTask,
  type WorkflowRunsSnapshot,
} from "@t3tools/contracts";
import {
  selectBotExceptionsInbox,
  type BotExceptionCategory,
  type BotExceptionItem,
} from "@t3tools/client-runtime/state/bot-exceptions-inbox";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { Link } from "@tanstack/react-router";
import { T, useGT, useMessages, Var } from "gt-react";
import { InboxIcon, RotateCcwIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { useClientSettings, useEnvironmentSettings } from "../../hooks/useSettings";
import { m } from "../../i18n/messages";
import { newMessageId } from "../../lib/utils";
import { useProjects } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { stackedThreadToast, toastManager } from "../ui/toast";

const reportFailure = (title: string, error: unknown) => {
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title,
      description:
        error instanceof Error ? (thrownErrorMessage(error, m) ?? error.message) : String(error),
    }),
  );
};

const CATEGORY_LABEL_KEYS: ReadonlyArray<BotExceptionCategory | "all"> = [
  "all",
  "waiting_on_person",
  "failed",
  "important_delivery",
];

function categoryCount(
  counts: ReturnType<typeof selectBotExceptionsInbox>["counts"],
  category: BotExceptionCategory | "all",
): number {
  switch (category) {
    case "all":
      return counts.total;
    case "waiting_on_person":
      return counts.waitingOnPerson;
    case "failed":
      return counts.failed;
    case "important_delivery":
      return counts.importantDelivery;
  }
}

function CategoryLabel({ category }: { readonly category: BotExceptionCategory | "all" }) {
  switch (category) {
    case "all":
      return <T>All</T>;
    case "waiting_on_person":
      return <T>Waiting on you</T>;
    case "failed":
      return <T>Failed</T>;
    case "important_delivery":
      return <T>Deliveries</T>;
  }
}

function ExceptionActions(props: {
  readonly environmentId: EnvironmentId;
  readonly item: BotExceptionItem;
  readonly thread: OrchestrationV2ThreadShell | undefined;
  readonly canOperate: boolean;
  readonly onDismiss: () => void;
}) {
  const { item, environmentId, canOperate } = props;
  const gt = useGT();
  const answerQuestion = useAtomCommand(serverEnvironment.answerWorkflowQuestion, {
    label: "workflow answer",
  });
  const resumeRun = useAtomCommand(serverEnvironment.resumeWorkflowRun, {
    label: "workflow resume",
  });
  const cancelRun = useAtomCommand(serverEnvironment.cancelWorkflowRun, {
    label: "workflow cancel",
  });
  const runTaskNow = useAtomCommand(serverEnvironment.runScheduledTaskNow, {
    label: "scheduled task run now",
  });
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, {
    label: "inbox reply",
  });
  const interruptTurn = useOrchestrationCommand(threadEnvironment.interruptTurn, {
    label: "inbox stop",
  });
  const [busy, setBusy] = useState(false);
  const [replyOpen, setReplyOpen] = useState(false);
  const [replyText, setReplyText] = useState("");
  const [reason, setReason] = useState("");

  const guard = (work: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    void work()
      .catch((error) => reportFailure(gt("The inbox action failed."), error))
      .finally(() => setBusy(false));
  };

  const answer = (choice: string) =>
    guard(async () => {
      if (item.workflowRunId === null || item.workflowQuestionName === null) return;
      const result = await answerQuestion({
        environmentId,
        input: {
          runId: item.workflowRunId,
          name: item.workflowQuestionName,
          choice,
          ...(reason.trim() !== "" ? { reason: reason.trim() } : {}),
        },
      });
      if (result._tag === "Failure")
        reportFailure(gt("Could not answer the question."), squashAtomCommandFailure(result));
    });

  const resume = () =>
    guard(async () => {
      if (item.workflowRunId !== null) {
        const result = await resumeRun({ environmentId, input: { runId: item.workflowRunId } });
        if (result._tag === "Failure")
          reportFailure(gt("Could not resume the workflow."), squashAtomCommandFailure(result));
      } else if (item.scheduledTaskId !== null) {
        const result = await runTaskNow({ environmentId, input: { id: item.scheduledTaskId } });
        if (result._tag === "Failure")
          reportFailure(gt("Could not retry the automation."), squashAtomCommandFailure(result));
      }
    });

  const stop = () =>
    guard(async () => {
      if (item.workflowRunId !== null) {
        const result = await cancelRun({ environmentId, input: { runId: item.workflowRunId } });
        if (result._tag === "Failure")
          reportFailure(gt("Could not stop the workflow."), squashAtomCommandFailure(result));
      } else if (item.threadId !== null) {
        const result = await interruptTurn({ environmentId, input: { threadId: item.threadId } });
        if (result._tag === "Failure")
          reportFailure(gt("Could not stop the run."), squashAtomCommandFailure(result));
      }
    });

  const sendReply = () =>
    guard(async () => {
      const text = replyText.trim();
      if (text === "" || item.threadId === null || props.thread === undefined) return;
      const result = await startTurn({
        environmentId,
        input: {
          threadId: item.threadId,
          message: { messageId: newMessageId(), role: "user", text, attachments: [] },
          runtimeMode: props.thread.runtimeMode,
          interactionMode: props.thread.interactionMode,
          dispatchMode: "queue",
        },
      });
      if (result._tag === "Failure") {
        reportFailure(gt("Could not send the reply."), squashAtomCommandFailure(result));
        return;
      }
      setReplyText("");
      setReplyOpen(false);
    });

  const isWorkflowQuestion = item.workflowQuestionName !== null;
  return (
    <div className="mt-2 flex flex-col gap-2">
      {isWorkflowQuestion && item.actions.canReply ? (
        <div className="flex flex-col gap-1.5">
          <div className="flex flex-wrap items-center gap-1.5">
            {item.workflowQuestionChoices.map((choice) => (
              <Button
                key={choice}
                size="sm"
                variant="outline"
                disabled={busy || !canOperate}
                onClick={() => answer(choice)}
              >
                {choice}
              </Button>
            ))}
          </div>
          <Input
            value={reason}
            placeholder={gt("Why, optionally")}
            className="h-7 max-w-sm"
            disabled={busy || !canOperate}
            onChange={(event) => setReason(event.target.value)}
          />
        </div>
      ) : null}
      <div className="flex flex-wrap items-center gap-1.5">
        {item.actions.canReply && !isWorkflowQuestion && item.threadId !== null ? (
          <Button
            size="sm"
            variant="outline"
            disabled={busy || !canOperate}
            aria-expanded={replyOpen}
            onClick={() => setReplyOpen((open) => !open)}
          >
            <T>Reply</T>
          </Button>
        ) : null}
        {item.actions.canResume ? (
          <Button size="sm" variant="outline" disabled={busy || !canOperate} onClick={resume}>
            <T>Resume</T>
          </Button>
        ) : null}
        {item.actions.canStop ? (
          <Button size="sm" variant="outline" disabled={busy || !canOperate} onClick={stop}>
            <T>Stop</T>
          </Button>
        ) : null}
        {item.botId !== null && item.threadId !== null ? (
          <Link
            to="/bots"
            search={{ bot: item.botId, thread: item.threadId }}
            className="text-xs text-brand underline-offset-2 hover:underline"
          >
            <T>Open conversation</T>
          </Link>
        ) : null}
        <span className="flex-1" />
        <Button size="icon-xs" variant="ghost" aria-label={gt("Dismiss")} onClick={props.onDismiss}>
          <XIcon className="size-3.5" />
        </Button>
      </div>
      {replyOpen && item.threadId !== null ? (
        <div className="flex items-end gap-2">
          <Textarea
            value={replyText}
            placeholder={gt("Reply to the bot")}
            className="max-h-32 min-h-8 flex-1"
            disabled={busy || !canOperate}
            onChange={(event) => setReplyText(event.target.value)}
          />
          <Button
            size="sm"
            disabled={busy || !canOperate || replyText.trim() === ""}
            onClick={sendReply}
          >
            <T>Send</T>
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function ExceptionRow(props: {
  readonly environmentId: EnvironmentId;
  readonly item: BotExceptionItem;
  readonly thread: OrchestrationV2ThreadShell | undefined;
  readonly canOperate: boolean;
  readonly onDismiss: () => void;
}) {
  const { item } = props;
  return (
    <li className="rounded-lg border border-border/60 px-3 py-2">
      <div className="flex items-baseline gap-2">
        <span className="min-w-0 flex-1 truncate text-sm font-medium">{item.title}</span>
        {item.occurredAt !== null ? (
          <span className="shrink-0 text-2xs text-muted-foreground">
            {formatRelativeTimeLabel(item.occurredAt)}
          </span>
        ) : null}
      </div>
      {item.detail !== null ? (
        <p className="mt-0.5 text-xs text-muted-foreground">{item.detail}</p>
      ) : null}
      <ExceptionActions
        environmentId={props.environmentId}
        item={item}
        thread={props.thread}
        canOperate={props.canOperate}
        onDismiss={props.onDismiss}
      />
    </li>
  );
}

export interface BotExceptionsInboxPanelProps {
  readonly environmentId: EnvironmentId;
  readonly bots: ReadonlyArray<Bot>;
  readonly tasks: ReadonlyArray<ScheduledTask>;
  readonly shells: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly projects: ReadonlyArray<{ readonly id: ProjectId; readonly title: string }>;
  readonly workflowSnapshot: WorkflowRunsSnapshot | null;
  readonly canOperate: boolean;
}

export function BotExceptionsInboxPanel(props: BotExceptionsInboxPanelProps) {
  const gt = useGT();
  const messages = useMessages();
  const [filter, setFilter] = useState<BotExceptionCategory | "all">("all");
  // Dismissals live in server settings: they survive reloads, sync across
  // devices, and merge per key so two clients dismissing at once both win.
  const dismissed = useEnvironmentSettings(
    props.environmentId,
    (settings) => settings.botExceptionDismissals,
  );
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "inbox dismissals update",
  });
  const writeDismissals = (entries: Readonly<Record<string, string | null>>) => {
    void updateSettings({
      environmentId: props.environmentId,
      input: { patch: { botExceptionDismissals: entries } },
    }).then((result) => {
      if (result._tag === "Failure")
        reportFailure(gt("Could not update the dismissals."), squashAtomCommandFailure(result));
    });
  };
  const snapshot = selectBotExceptionsInbox({
    environmentId: props.environmentId,
    shells: props.shells,
    bots: props.bots,
    tasks: props.tasks,
    projects: props.projects,
    workflowSnapshot: props.workflowSnapshot,
    dismissedSignatures: dismissed,
    categoryFilter: filter,
    resolve: messages,
  });
  const threadById = new Map(props.shells.map((shell) => [shell.id, shell] as const));

  return (
    <section
      aria-label={gt("Exceptions inbox")}
      className="mb-4 rounded-xl border border-border/60 px-4 py-3"
    >
      <div className="flex flex-wrap items-center gap-2">
        <InboxIcon className="size-4 text-muted-foreground" aria-hidden />
        <h2 className="text-sm font-semibold">
          <T>Exceptions inbox</T>
        </h2>
        <span className="flex-1" />
        {CATEGORY_LABEL_KEYS.map((category) => {
          const count = categoryCount(snapshot.counts, category);
          const active = filter === category;
          return (
            <Button
              key={category}
              size="xs"
              variant={active ? "secondary" : "ghost"}
              aria-pressed={active}
              onClick={() => setFilter(category)}
            >
              <CategoryLabel category={category} /> ({count})
            </Button>
          );
        })}
        {snapshot.dismissedCount > 0 ? (
          <Button
            size="xs"
            variant="ghost"
            onClick={() =>
              writeDismissals(Object.fromEntries(Object.keys(dismissed).map((key) => [key, null])))
            }
          >
            <RotateCcwIcon className="size-3" />
            <T>
              Restore dismissed (<Var>{snapshot.dismissedCount}</Var>)
            </T>
          </Button>
        ) : null}
      </div>
      {snapshot.groups.length === 0 ? (
        <p className="mt-2 text-xs text-muted-foreground">
          <T>Nothing needs you. Exceptions and important deliveries from your bots land here.</T>
        </p>
      ) : (
        <div className="mt-3 flex flex-col gap-4">
          {snapshot.groups.map((project) => (
            <div key={project.key}>
              <h3 className="text-2xs font-semibold uppercase tracking-wide text-muted-foreground">
                {project.projectTitle ?? gt("No project")}
              </h3>
              <div className="mt-1.5 flex flex-col gap-3">
                {project.bots.map((bot) => (
                  <div key={bot.key}>
                    {bot.botName !== null ? (
                      <h4 className="text-xs font-medium text-muted-foreground">{bot.botName}</h4>
                    ) : null}
                    <ul className="mt-1 flex flex-col gap-1.5">
                      {bot.items.map((item) => (
                        <ExceptionRow
                          key={item.key}
                          environmentId={props.environmentId}
                          item={item}
                          thread={
                            item.threadId === null ? undefined : threadById.get(item.threadId)
                          }
                          canOperate={props.canOperate}
                          onDismiss={() => writeDismissals({ [item.key]: item.signature })}
                        />
                      ))}
                    </ul>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

function BotExceptionsInboxLoader(props: {
  readonly environmentId: EnvironmentId;
  readonly bots: ReadonlyArray<Bot>;
  readonly tasks: ReadonlyArray<ScheduledTask>;
  readonly shells: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly canOperate: boolean;
}) {
  const messages = useMessages();
  // Workflows off means the query would fail on a server that knows none, so it never starts.
  const workflowsEnabled = useEnvironmentSettings(
    props.environmentId,
    (settings) => settings.workflowsEnabled,
  );
  const workflowsQuery = useEnvironmentQuery(
    workflowsEnabled
      ? serverEnvironment.workflowsLive({ environmentId: props.environmentId, input: {} })
      : null,
    messages,
  );
  const allProjects = useProjects();
  const projects = allProjects.filter((project) => project.environmentId === props.environmentId);
  return (
    <BotExceptionsInboxPanel
      environmentId={props.environmentId}
      bots={props.bots}
      tasks={props.tasks}
      shells={props.shells}
      projects={projects}
      workflowSnapshot={workflowsQuery.data ?? null}
      canOperate={props.canOperate}
    />
  );
}

/** The inbox costs nothing while the lab is off: no subscription, not even a render. */
export function BotExceptionsInboxGate(props: {
  readonly environmentId: EnvironmentId;
  readonly bots: ReadonlyArray<Bot>;
  readonly tasks: ReadonlyArray<ScheduledTask>;
  readonly shells: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly canOperate: boolean;
}) {
  const enabled = useClientSettings((settings) => settings.botExceptionsInboxEnabled);
  useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
  if (!enabled) return null;
  return <BotExceptionsInboxLoader {...props} />;
}
