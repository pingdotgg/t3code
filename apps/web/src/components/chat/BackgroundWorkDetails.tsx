import { toServerClock } from "@t3tools/client-runtime/clock";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  delegatedTaskEvidence,
  delegatedTaskRecencyText,
  delegatedTaskStateText,
  findDelegatedTaskRow,
  type DelegatedTaskEvidence,
} from "@t3tools/client-runtime/state/delegated-task-evidence";
import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import type { CommandOutputView } from "@t3tools/client-runtime/state/command-output";
import { commandDisplayText } from "@t3tools/client-runtime/work-log/command-label";
import { formatSubagentDisplayTitle } from "@t3tools/client-runtime/state/subagent-display";
import {
  type EnvironmentId,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2Subagent,
  type ThreadId,
  type TurnItemId,
} from "@t3tools/contracts";
import {
  backgroundWorkHoldsCompletion,
  isPullRequestWatchTask,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";
import { T, useGT, useMessages, msg } from "gt-react";
import { Fragment, useId, useState, type ComponentProps } from "react";

import { tickTextContent } from "~/lib/tickTextContent";
import { useSideThreadTrigger } from "../../hooks/useSideThreadTrigger";
import { observeResize } from "../../lib/observeResize";
import { useChildThreadInputs, useQuietThreadShell } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { InlineButton } from "../ui/button";
import { Dialog, DialogPopup, DialogTitle, DialogTrigger } from "../ui/dialog";
import { ScrollArea } from "../ui/scroll-area";
import { TooltipScrollDismissArea } from "../ui/tooltip";
import { BackgroundWorkStatus } from "./AgentElapsed";
import { CommandOutputPanel, useCommandOutputStreaming } from "./CommandOutputPanel";
import { ShellCommandBlock } from "./ShellCommandBlock";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { threadRelationshipStatusLabel } from "./ThreadRelationshipIcon";
import { SubagentTurnItemLink } from "./V2LifecycleRow";
import { WatchedPullRequests } from "./WatchedPullRequests";

function PendingSubagentStatus({
  environmentId,
  childThreadId,
}: {
  environmentId: EnvironmentId;
  childThreadId: ThreadId | null | undefined;
}) {
  const m = useMessages();
  const child = useQuietThreadShell(
    childThreadId ? scopeThreadRef(environmentId, childThreadId) : null,
  )?.source;
  return (
    <span className="shrink-0 text-xs font-normal text-muted-foreground">
      {threadRelationshipStatusLabel(child?.activityRunStatus ?? child?.status ?? null, m)}
    </span>
  );
}

function DelegatedTaskEvidenceLine({
  evidence,
  environmentId,
}: {
  evidence: DelegatedTaskEvidence;
  environmentId: EnvironmentId;
}) {
  const m = useMessages();
  return (
    <div
      className={
        evidence.state === "quiet"
          ? "space-y-0.5 px-2 pb-1.5 text-xs text-warning-foreground"
          : "space-y-0.5 px-2 pb-1.5 text-xs text-muted-foreground"
      }
    >
      <div>
        {delegatedTaskStateText(evidence, m)}
        {evidence.label ? (
          <>
            {": "}
            <span className="font-mono">{evidence.label}</span>
          </>
        ) : null}
      </div>
      <div
        ref={tickTextContent(
          (nowMs) => delegatedTaskRecencyText(evidence, toServerClock(environmentId, nowMs), m),
          true,
        )}
        className="tabular-nums"
      />
    </div>
  );
}

function BackgroundCommand({ command }: { command: string }) {
  const gt = useGT();
  const id = useId();
  const [expanded, setExpanded] = useState(false);
  const [clipped, setClipped] = useState(false);
  const measure = (box: HTMLDivElement | null) => {
    if (!box) return;
    const update = () => setClipped(box.scrollHeight > box.clientHeight + 1);
    update();
    return observeResize(box, update);
  };
  return (
    <div className="min-w-0 flex-1">
      <div className="font-mono whitespace-pre-wrap wrap-anywhere">
        <div id={id} ref={measure} className={expanded ? undefined : "line-clamp-4"}>
          <ShellCommandBlock command={commandDisplayText(command)} />
        </div>
      </div>
      {clipped || expanded ? (
        <InlineButton
          className="mt-1"
          tone="muted"
          aria-expanded={expanded}
          aria-controls={id}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? gt`Show less` : gt`Show more`}
        </InlineButton>
      ) : null}
    </div>
  );
}

export function BackgroundWorkDetails(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>;
  readonly turnItems: ThreadStructure["turnItems"];
  readonly subagents?: ReadonlyArray<OrchestrationV2Subagent> | undefined;
  readonly onOpenThread: ComponentProps<typeof SubagentTurnItemLink>["onOpenThread"];
  /** The single task's text as the line shows it; without it, Details is always offered. */
  readonly lineLabel: string | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const kindLabel = (kind: string) => {
    switch (kind) {
      case "subagent":
        return gt({ context: "kind of background work" })`subagent`;
      case "command":
        return gt({ context: "kind of background work" })`command`;
      case "monitor":
        return gt({ context: "kind of background work" })`monitor`;
      case "background_task":
        return gt({ context: "kind of background work" })`background task`;
      default:
        return kind.replaceAll("_", " ");
    }
  };
  const [open, setOpen] = useState(false);
  const trigger = useSideThreadTrigger();
  const subagentsId = useId();
  const streamsOutput = useCommandOutputStreaming(props.environmentId);
  const parentRef = scopeThreadRef(props.environmentId, props.threadId);
  const requests = useChildThreadInputs(open ? parentRef : null);
  const watches = props.tasks.filter(isPullRequestWatchTask);
  const sections = props.tasks
    .filter((task) => !isPullRequestWatchTask(task))
    .map((task) => {
      const itemKey = task.nativeItemId ?? task.taskId;
      const item = props.turnItems.findLast((candidate) =>
        task.itemId === undefined
          ? candidate.id === itemKey ||
            candidate.nativeItemRef?.nativeId === itemKey ||
            (task.kind === "subagent" &&
              candidate.type === "subagent" &&
              candidate.subagentId === task.taskId)
          : candidate.id === task.itemId,
      );
      const command = task.command ?? (item?.type === "command_execution" ? item.input : undefined);
      const description = task.description?.trim();
      const describedApart = !!description && description !== command?.trim();
      const title = describedApart
        ? description
        : command
          ? gt({ context: "title of a background shell command" })`Command`
          : kindLabel(task.kind);
      const outputItemId =
        streamsOutput && item?.type === "command_execution" && item.status === "running"
          ? item.id
          : undefined;
      const agent = task.kind === "subagent" && item?.type === "subagent" ? item : undefined;
      const childThreadId =
        task.kind === "subagent" ? (task.childThreadId ?? agent?.childThreadId) : undefined;
      const evidence = delegatedTaskEvidence(
        findDelegatedTaskRow(props.subagents ?? [], {
          subagentId: agent?.subagentId,
          childThreadId: task.kind === "subagent" ? (childThreadId ?? undefined) : undefined,
        }),
      );
      const addsToLine =
        evidence !== null ||
        (describedApart && description !== props.lineLabel) ||
        (!!command && command.trim() !== props.lineLabel) ||
        !!childThreadId ||
        !!agent;
      return {
        task,
        item,
        command,
        commandAsTitle: !!command && !describedApart,
        title,
        outputItemId,
        childThreadId,
        agent,
        evidence,
        addsToLine,
      };
    });
  const agents = sections
    .filter((row) => row.task.kind === "subagent")
    .map((row) => {
      const remote = row.agent?.remoteChild;
      const request = requests.find(
        (child) =>
          child.environmentId === (remote?.environmentId ?? props.environmentId) &&
          child.id === (remote?.threadId ?? row.childThreadId),
      );
      const action = request ? (
        <span className="text-info-foreground group-hover/subagent:underline underline-offset-2">
          {request.hasPendingApprovals ? <T>Open approval</T> : <T>Open question</T>}
        </span>
      ) : null;
      return { ...row, action };
    })
    .sort((a, b) => Number(!!b.action) - Number(!!a.action));
  const other = sections.filter((row) => row.task.kind !== "subagent");
  const [only] = props.tasks.length === 1 ? sections : [];
  const [outputSeenFor, setOutputSeenFor] = useState<TurnItemId | null>(null);
  // Only the output says whether a running command has printed anything, so watch it until the
  // first text arrives, then stop. A silent command sends nothing after the first frame.
  const probedItemId =
    only && !only.addsToLine && only.outputItemId !== outputSeenFor ? only.outputItemId : undefined;
  const probe = useEnvironmentQuery<CommandOutputView, unknown>(
    only && probedItemId
      ? orchestrationEnvironment.v2.commandOutput({
          environmentId: props.environmentId,
          input: {
            threadId: only.task.sourceThreadId ?? only.item?.threadId ?? props.threadId,
            itemId: probedItemId,
          },
        })
      : null,
  );
  if (probedItemId && probe.data && probe.data.output.text.length > 0) {
    setOutputSeenFor(probedItemId);
  }
  const repeatsLine =
    !!only && !only.addsToLine && (!only.outputItemId || only.outputItemId !== outputSeenFor);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger
        // Opening a dialog that only repeats the line is noise, unless the line is cut off.
        render={
          <InlineButton
            className={repeatsLine ? "hidden in-data-text-cut-off:inline-flex" : undefined}
          />
        }
      >
        <T>Details</T>
      </DialogTrigger>
      <DialogPopup className="max-h-[calc(100dvh-4rem)] max-w-2xl">
        <div className="flex min-h-13 shrink-0 items-center ps-6 pe-12">
          <DialogTitle>
            <T>Background work</T>
          </DialogTitle>
        </div>
        <ScrollArea
          scrollFade
          observeContent
          render={<TooltipScrollDismissArea holdPositionOnExit />}
        >
          <div className="divide-y divide-border/70 px-4 pb-4 [&>section:not(:first-child)]:pt-2 [&>section:not(:last-child)]:pb-2">
            {agents.length > 0 ? (
              <section aria-labelledby={subagentsId}>
                <h3 id={subagentsId} className="flex min-h-7 items-center px-2 text-sm font-bold">
                  {gt`Subagents`}
                </h3>
                {agents.map(({ task, agent, title, childThreadId, action, evidence }) => {
                  const evidenceLine = evidence ? (
                    <DelegatedTaskEvidenceLine
                      evidence={evidence}
                      environmentId={props.environmentId}
                    />
                  ) : null;
                  if (!agent) {
                    return (
                      <Fragment key={task.taskId}>
                        <ThreadDetailsControl
                          part="backgroundAgent"
                          {...(childThreadId
                            ? trigger((intent) => {
                                setOpen(false);
                                props.onOpenThread(childThreadId, undefined, intent);
                              })
                            : { render: <div /> })}
                        >
                          <span className="min-w-0 flex-1 truncate text-foreground">
                            {formatSubagentDisplayTitle(title)}
                          </span>
                          {action ?? (
                            <PendingSubagentStatus
                              environmentId={props.environmentId}
                              childThreadId={childThreadId}
                            />
                          )}
                        </ThreadDetailsControl>
                        {evidenceLine}
                      </Fragment>
                    );
                  }
                  return (
                    <Fragment key={task.taskId}>
                      <SubagentTurnItemLink
                        parentRef={parentRef}
                        item={agent}
                        onOpenThread={props.onOpenThread}
                        background={{
                          action,
                          fallbackTitle: title,
                          childThreadId,
                          onOpen: () => setOpen(false),
                        }}
                      />
                      {evidenceLine}
                    </Fragment>
                  );
                })}
              </section>
            ) : null}
            {other.length > 0 ? (
              <section
                aria-label={
                  other.every((row) => row.task.kind === "command") ? gt`Commands` : gt`Tasks`
                }
              >
                {other.map(({ task, title, command, commandAsTitle, outputItemId, item }) => {
                  const status = (
                    <BackgroundWorkStatus
                      label={
                        (item ? item.status === "waiting" : backgroundWorkHoldsCompletion([task]))
                          ? gt({ context: "status of background work" })`Waiting`
                          : gt({ context: "status of background work" })`Running`
                      }
                      timing={
                        item?.startedAt
                          ? {
                              status: item.status,
                              startedAt: DateTime.formatIso(item.startedAt),
                              completedAt: null,
                            }
                          : null
                      }
                    />
                  );
                  return (
                    <div key={task.taskId} className="space-y-1.5 px-2 py-1.5 text-sm">
                      {!commandAsTitle ? (
                        <div className="flex items-baseline gap-2">
                          <span className="font-medium wrap-anywhere">{title}</span>
                          {status}
                        </div>
                      ) : null}
                      {command || outputItemId ? (
                        <div className="overflow-hidden rounded-lg border border-border bg-code text-xs">
                          {command ? (
                            <div className="flex items-baseline gap-2 bg-foreground/5 px-3 py-1.5">
                              <span
                                aria-hidden
                                className="font-mono text-muted-foreground select-none"
                              >
                                $
                              </span>
                              <BackgroundCommand command={command} />
                              {commandAsTitle ? status : null}
                            </div>
                          ) : null}
                          {outputItemId ? (
                            <div
                              role="region"
                              aria-label={m(msg("Output"))}
                              className="border-t border-border px-3 py-1.5 font-mono whitespace-pre-wrap wrap-anywhere first:border-t-0 empty:hidden"
                            >
                              <CommandOutputPanel
                                environmentId={props.environmentId}
                                threadId={task.sourceThreadId ?? item?.threadId ?? props.threadId}
                                itemId={outputItemId}
                                resizable={props.tasks.length > 1 ? "compact" : "full"}
                              />
                            </div>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </section>
            ) : null}
            {watches.length > 0 ? (
              <WatchedPullRequests
                threadRef={parentRef}
                tasks={watches}
                onClose={() => setOpen(false)}
              />
            ) : null}
          </div>
        </ScrollArea>
      </DialogPopup>
    </Dialog>
  );
}
