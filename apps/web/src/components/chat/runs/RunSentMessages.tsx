import {
  type AtomCommand,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  PluginRun,
  PluginRunMessage,
  PluginRunMessageRef,
  PluginRunMessageStatus,
  PluginRunRole,
} from "@t3tools/contracts";
import {
  BanIcon,
  CheckIcon,
  CircleAlertIcon,
  ClockIcon,
  PaperclipIcon,
  SendIcon,
  TriangleAlertIcon,
  type LucideIcon,
} from "lucide-react";
import { useGT } from "gt-react";
import { useRef, useState } from "react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { toastManager } from "~/components/ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { runsAtoms } from "~/rpc/runs";
import { useAtomCommand } from "~/state/use-atom-command";

import {
  deliveryLine,
  messageActions,
  reasonCode,
  runMessageActionFailure,
  visibleRunMessages,
} from "./runMessages.logic";

const LINE_ICONS = {
  queued: ClockIcon,
  sending: SendIcon,
  delivered: CheckIcon,
  unconfirmed: CircleAlertIcon,
  failed: TriangleAlertIcon,
  stuck: TriangleAlertIcon,
  cancelled: BanIcon,
} as const satisfies Record<PluginRunMessageStatus, LucideIcon>;

/** @public */
export function RunSentMessages(props: {
  readonly environmentId: EnvironmentId;
  readonly run: PluginRun;
  readonly openRole: PluginRunRole;
  readonly onOpenInTerminal: (role: PluginRunRole) => void;
}) {
  const messages = visibleRunMessages(props.run.messages, props.openRole);
  if (messages.length === 0) return null;
  return (
    <div className="flex flex-col gap-4 pb-4">
      {messages.map((message) => (
        <SentMessage
          key={message.id}
          environmentId={props.environmentId}
          message={message}
          onOpenInTerminal={props.onOpenInTerminal}
        />
      ))}
    </div>
  );
}

function SentMessage(props: {
  readonly environmentId: EnvironmentId;
  readonly message: PluginRunMessage;
  readonly onOpenInTerminal: (role: PluginRunRole) => void;
}) {
  const gt = useGT();
  const { environmentId, message } = props;
  const ref = { slug: message.slug, messageId: message.id };
  const cancel = useGuardedAction(runsAtoms.cancelRunMessage, {
    environmentId,
    input: ref,
    failureTitle: gt("Couldn't cancel the message"),
    movedTitle: gt("This message already moved on"),
  });
  const retry = useGuardedAction(runsAtoms.retryRunMessage, {
    environmentId,
    input: ref,
    failureTitle: gt("Couldn't retry the message"),
    movedTitle: gt("This message already moved on"),
  });
  const actions = messageActions(message);
  const line = deliveryLine(message);
  const LineIcon = LINE_ICONS[line.code];
  const lineText = (
    <span
      className={`flex min-h-6 items-center justify-end gap-1.5 pe-1 text-xs ${line.tone === "warning" ? "text-warning-foreground" : "text-muted-foreground"}`}
    >
      <LineIcon aria-hidden="true" className="size-3 shrink-0" />
      <span>{deliveryText(message, gt)}</span>
    </span>
  );

  return (
    <div className="flex flex-col items-end gap-1" data-run-message-status={message.status}>
      <div className="flex items-center justify-end gap-1.5 text-xs text-muted-foreground">
        <span>{gt("To")}</span>
        <Badge variant="secondary" size="sm">
          {message.to === "driver" ? gt("Driver") : gt("Supervisor")}
        </Badge>
      </div>
      <div className="max-w-[80%] min-w-0 rounded-2xl bg-message p-3 text-sm leading-relaxed [overflow-wrap:anywhere] whitespace-pre-wrap text-message-foreground">
        {message.text}
        {message.attachmentCount > 0 ? (
          <div className="mt-2 flex items-center gap-1.5 text-xs text-muted-foreground">
            <PaperclipIcon aria-hidden="true" className="size-3 shrink-0" />
            {message.attachmentCount === 1
              ? gt("1 attachment")
              : gt("{count} attachments", { count: message.attachmentCount })}
          </div>
        ) : null}
      </div>
      <div className="flex flex-wrap items-center justify-end gap-x-1 gap-y-0.5" aria-live="polite">
        {message.detail !== null && message.detail.trim() !== "" ? (
          <Tooltip>
            <TooltipTrigger render={<span />}>{lineText}</TooltipTrigger>
            <TooltipPopup side="top">{message.detail}</TooltipPopup>
          </Tooltip>
        ) : (
          lineText
        )}
        {actions.map((action) => {
          switch (action) {
            case "retry":
              return (
                <Button
                  key={action}
                  type="button"
                  size="xs"
                  variant="ghost"
                  disabled={retry.pending}
                  onClick={retry.run}
                >
                  {gt("Retry")}
                </Button>
              );
            case "cancel":
              return (
                <Button
                  key={action}
                  type="button"
                  size="xs"
                  variant="ghost-muted"
                  disabled={cancel.pending}
                  onClick={cancel.run}
                >
                  {gt("Cancel")}
                </Button>
              );
            case "open-in-terminal":
              return (
                <Button
                  key={action}
                  type="button"
                  size="xs"
                  variant="ghost"
                  onClick={() => props.onOpenInTerminal(message.to)}
                >
                  {gt("Open in terminal")}
                </Button>
              );
          }
        })}
      </div>
    </div>
  );
}

function deliveryText(message: PluginRunMessage, gt: ReturnType<typeof useGT>): string {
  switch (deliveryLine(message).code) {
    case "queued":
      return gt("Queued · sends when the session is idle");
    case "sending":
      return gt("Sending…");
    case "delivered":
      return gt("Delivered");
    case "unconfirmed":
      return gt("Couldn't confirm it arrived. Check the session");
    case "failed":
      return gt("Failed: {reason}", { reason: reasonText(message, gt) });
    case "stuck":
      return gt("Later messages are blocked until the session restarts");
    case "cancelled":
      return gt("Cancelled");
  }
}

function reasonText(message: PluginRunMessage, gt: ReturnType<typeof useGT>): string {
  switch (reasonCode(message.reason)) {
    case "busy":
      return gt("the session is mid-turn");
    case "waiting-on-terminal":
      return gt("the session is waiting on the terminal");
    case "composer-not-empty":
      return gt("someone is typing in the terminal");
    case "role-unbound":
      return gt("no session for this role yet");
    case "run-closed":
      return gt("the run has closed");
    case "dp-missing":
      return gt("dispatch is missing on this machine");
    case "refused":
      return gt("the session refused it");
    case "generic":
      return gt("it could not be sent");
  }
}

/** The ref guard closes the window a fast double click has before the disabled render lands. */
function useGuardedAction<A, E>(
  command: AtomCommand<{ environmentId: EnvironmentId; input: PluginRunMessageRef }, A, E>,
  options: {
    readonly environmentId: EnvironmentId;
    readonly input: PluginRunMessageRef;
    readonly failureTitle: string;
    readonly movedTitle: string;
  },
) {
  const execute = useAtomCommand(command, { reportFailure: false });
  const [pending, setPending] = useState(false);
  const inFlight = useRef(false);

  const run = () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setPending(true);
    void execute({ environmentId: options.environmentId, input: options.input }).then((result) => {
      inFlight.current = false;
      setPending(false);
      if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
      const failure = runMessageActionFailure(squashAtomCommandFailure(result));
      toastManager.add({
        type: failure.stateMoved ? "info" : "error",
        title: failure.stateMoved ? options.movedTitle : options.failureTitle,
        description: failure.message,
      });
    });
  };

  return { pending, run };
}
