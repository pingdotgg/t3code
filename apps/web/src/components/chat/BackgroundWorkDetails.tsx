import {
  type EnvironmentId,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2RemoteTaskChild,
  type ScopedThreadRef,
  type ThreadId,
  type OrchestrationV2SubscribeCommandOutputInput,
} from "@t3tools/contracts";
import type { SideThreadOpenIntent } from "@t3tools/client-runtime/side-thread";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { T, useGT } from "gt-react";
import { useState } from "react";
import type { CommandOutputView } from "@t3tools/client-runtime/state/command-output";

import { useSideThreadTrigger } from "../../hooks/useSideThreadTrigger";
import { useLinkedThreadOpener } from "../../state/linkedThreadView";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { Button, InlineButton } from "../ui/button";
import {
  Dialog,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  DialogTrigger,
} from "../ui/dialog";
import { CommandOutputPanel, useCommandOutputStreaming } from "./CommandOutputPanel";
import { ShellCommandBlock } from "./ShellCommandBlock";

export function backgroundTaskItem(
  task: OrchestrationV2PendingBackgroundTask,
  turnItems: ThreadStructure["turnItems"],
) {
  // Native tool IDs can repeat across children. Only the launch identifies the command.
  if (
    (task.kind === "command" || task.kind === "monitor") &&
    task.itemId === undefined &&
    (task.nativeItemId !== undefined || task.parentTaskId !== undefined)
  )
    return undefined;
  return turnItems.findLast(
    (item) =>
      (task.sourceThreadId === undefined || item.threadId === task.sourceThreadId) &&
      (task.itemId === undefined
        ? (item.nativeItemRef?.nativeId || item.id) === (task.nativeItemId ?? task.taskId)
        : item.id === task.itemId),
  );
}

function RemoteSubagentOpenButton(props: {
  readonly parentRef: ScopedThreadRef;
  readonly remoteChild: OrchestrationV2RemoteTaskChild;
  readonly title: string;
  readonly onOpened: () => void;
}) {
  const opener = useLinkedThreadOpener(props.parentRef, props.remoteChild, props.title);
  const trigger = useSideThreadTrigger();
  if (!opener) return null;
  return (
    <Button
      size="sm"
      variant="outline"
      {...trigger(
        (intent) => {
          props.onOpened();
          opener.open(intent);
        },
        { panel: opener.mode === "linked" },
      )}
    >
      <T>Open subagent</T>
    </Button>
  );
}

export function BackgroundWorkDetails(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>;
  readonly turnItems: ThreadStructure["turnItems"];
  readonly onOpenThread: (
    threadId: ThreadId,
    environmentId?: EnvironmentId,
    intent?: SideThreadOpenIntent,
  ) => void;
  /** The single task's text as the line shows it; without it, Details is always offered. */
  readonly lineLabel: string | undefined;
}) {
  const gt = useGT();
  const trigger = useSideThreadTrigger();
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
  const streamsOutput = useCommandOutputStreaming(props.environmentId);
  const parentRef = scopeThreadRef(props.environmentId, props.threadId);
  const sections = props.tasks.map((task) => {
    const item = backgroundTaskItem(task, props.turnItems);
    const command = task.command ?? (item?.type === "command_execution" ? item.input : undefined);
    const description = task.description?.trim();
    const describedApart = !!description && description !== command?.trim();
    const title = describedApart
      ? description
      : command
        ? gt({ context: "title of a background shell command" })`Command`
        : kindLabel(task.kind);
    // A child's command lives outside the parent's timeline. The output stream reports settlement.
    const outputTarget = !streamsOutput
      ? undefined
      : item?.type === "command_execution" && item.status === "running"
        ? { threadId: item.threadId, itemId: item.id }
        : !item && task.kind === "command" && task.sourceThreadId && task.itemId
          ? { threadId: task.sourceThreadId, itemId: task.itemId }
          : undefined;
    const childThreadId = task.kind === "subagent" ? task.childThreadId : undefined;
    const remoteChild =
      task.kind === "subagent" && item?.type === "subagent" ? item.remoteChild : undefined;
    const addsToLine =
      (describedApart && description !== props.lineLabel) ||
      (!!command && command.trim() !== props.lineLabel) ||
      !!childThreadId ||
      !!remoteChild;
    return {
      task,
      command,
      title,
      outputTarget,
      childThreadId,
      remoteChild,
      addsToLine,
    };
  });
  const [only] = sections.length === 1 ? sections : [];
  const [outputSeenFor, setOutputSeenFor] =
    useState<OrchestrationV2SubscribeCommandOutputInput | null>(null);
  // Only the output says whether a running command has printed anything, so watch it until the
  // first text arrives, then stop. A silent command sends nothing after the first frame.
  const seen =
    only?.outputTarget &&
    only.outputTarget.threadId === outputSeenFor?.threadId &&
    only.outputTarget.itemId === outputSeenFor.itemId;
  const probeTarget = only && !only.addsToLine && !seen ? only.outputTarget : undefined;
  const probe = useEnvironmentQuery<CommandOutputView, unknown>(
    probeTarget
      ? orchestrationEnvironment.v2.commandOutput({
          environmentId: props.environmentId,
          input: probeTarget,
        })
      : null,
  );
  if (probeTarget && probe.data && probe.data.output.text.length > 0) {
    setOutputSeenFor(probeTarget);
  }
  const repeatsLine = !!only && !only.addsToLine && !seen;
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
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>
            <T>Background work</T>
          </DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-5">
            {sections.map(({ task, command, title, outputTarget, childThreadId, remoteChild }) => (
              <section key={task.taskId} className="space-y-2 text-sm">
                <div className="flex items-baseline justify-between gap-3">
                  <h3 className="font-medium">{title}</h3>
                  <span className="shrink-0 text-xs text-muted-foreground">
                    {backgroundWorkHoldsCompletion([task])
                      ? gt({ context: "status of background work" })`Waiting`
                      : gt({ context: "status of background work" })`Running`}
                  </span>
                </div>
                {command ? (
                  <div className="rounded-md border border-border bg-muted/20 p-3 font-mono text-xs whitespace-pre-wrap break-words">
                    <ShellCommandBlock command={command} />
                  </div>
                ) : null}
                {outputTarget ? (
                  <div className="font-mono text-xs whitespace-pre-wrap break-words">
                    <CommandOutputPanel
                      environmentId={props.environmentId}
                      threadId={outputTarget.threadId}
                      itemId={outputTarget.itemId}
                    />
                  </div>
                ) : null}
                {childThreadId ? (
                  <Button
                    size="sm"
                    variant="outline"
                    {...trigger((intent) => {
                      setOpen(false);
                      props.onOpenThread(childThreadId, undefined, intent);
                    })}
                  >
                    <T>Open subagent</T>
                  </Button>
                ) : remoteChild ? (
                  <RemoteSubagentOpenButton
                    parentRef={parentRef}
                    remoteChild={remoteChild}
                    title={title}
                    onOpened={() => setOpen(false)}
                  />
                ) : null}
              </section>
            ))}
          </div>
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
