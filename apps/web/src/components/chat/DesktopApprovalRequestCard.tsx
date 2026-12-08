import { useAtomValue } from "@effect/atom-react";
import {
  desktopApprovalFailureMessage,
  desktopApprovalLabel,
  desktopApprovalPrompt,
  desktopApprovalRequestDisplay,
  type DesktopApprovalRequestItem,
} from "@t3tools/client-runtime/desktop-approval-request";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  DesktopApprovalAnswer,
  EnvironmentId,
  OrchestrationV2ProjectedTurnItem,
} from "@t3tools/contracts";
import { pipe } from "effect/Function";
import { T, useGT, useMessages } from "gt-react";
import { CheckIcon, LockIcon, MinusIcon, ShieldAlertIcon } from "lucide-react";
import { useRef, useState } from "react";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { WorkLogRow } from "./WorkLog";

export function DesktopApprovalRequestCard(props: {
  readonly environmentId: EnvironmentId;
  readonly item: DesktopApprovalRequestItem;
  readonly visibility: OrchestrationV2ProjectedTurnItem["visibility"];
}) {
  const { item } = props;
  const messages = useMessages();
  const display = desktopApprovalRequestDisplay(item, props.visibility, messages);
  if (display.kind !== "pending") {
    const Icon =
      display.kind === "pending-elsewhere"
        ? LockIcon
        : display.outcome === "approved"
          ? CheckIcon
          : MinusIcon;
    return (
      <WorkLogRow
        data-v2-item-type={item.type}
        icon={<Icon className="size-3.5 text-icon-muted" aria-hidden />}
        label={
          <>
            {desktopApprovalLabel(item)} · {display.label}
          </>
        }
      />
    );
  }
  return <PendingDesktopApprovalRequest environmentId={props.environmentId} item={item} />;
}

function PendingDesktopApprovalRequest(props: {
  readonly environmentId: EnvironmentId;
  readonly item: DesktopApprovalRequestItem;
}) {
  const { item } = props;
  const gt = useGT();
  const messages = useMessages();
  const answer = useAtomCommand(serverEnvironment.answerDesktopApprovalRequest, {
    label: "answer desktop approval request",
    reportFailure: false,
  });
  const canAnswer = useAtomValue(
    serverEnvironment.answerDesktopApprovalRequest.permissionAtom(props.environmentId),
  );
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Two clicks can land before a render.
  const inFlight = useRef(false);

  const send = async (reply: DesktopApprovalAnswer) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setSubmitting(true);
    setError(null);
    const result = await answer({
      environmentId: props.environmentId,
      input: {
        threadId: item.threadId,
        turnItemId: item.id,
        answer: reply,
      },
    }).finally(() => {
      inFlight.current = false;
      setSubmitting(false);
    });
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    pipe(
      squashAtomCommandFailure(result),
      (failure) => desktopApprovalFailureMessage(failure, messages),
      setError,
    );
  };

  const disabled = submitting || !canAnswer;
  const prompt = desktopApprovalPrompt(item, messages);

  return (
    <section
      data-v2-item-type={item.type}
      aria-label={prompt}
      className="flex min-w-0 flex-col gap-3 rounded-xl border border-border/60 bg-card p-4"
    >
      <div className="flex min-w-0 flex-col gap-1">
        <h3 className="flex items-center gap-1.5 text-sm font-medium text-foreground">
          <ShieldAlertIcon className="size-3.5 shrink-0 text-icon-muted" aria-hidden />
          <span>{prompt}</span>
        </h3>
        {item.summary.length > 0 ? (
          <p className="text-xs text-muted-foreground">{item.summary}</p>
        ) : null}
      </div>
      {error !== null ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : !canAnswer ? (
        <p className="text-xs text-muted-foreground">
          <T>
            Only someone who can run agents on this machine can approve or decline desktop actions.
          </T>
        </p>
      ) : null}
      <div className="flex items-center justify-end gap-2">
        <Button
          type="button"
          size="sm"
          variant="ghost-muted"
          aria-label={gt`Decline ${{ action: desktopApprovalLabel(item) }}`}
          disabled={disabled}
          onClick={() => void send("decline")}
        >
          <T>Decline</T>
        </Button>
        <Button
          type="button"
          size="sm"
          aria-label={gt`Approve ${{ action: desktopApprovalLabel(item) }}`}
          disabled={disabled}
          onClick={() => void send("approve")}
        >
          <T>Approve</T>
        </Button>
      </div>
    </section>
  );
}
