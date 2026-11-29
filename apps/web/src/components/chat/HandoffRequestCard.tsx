import { useAtomValue } from "@effect/atom-react";
import {
  handoffRequestDisplay,
  type HandoffRequestItem,
} from "@t3tools/client-runtime/handoff-request";
import { defaultHandoffTarget } from "@t3tools/client-runtime/state/peerLinks";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts";
import { T, msg, useGT, useMessages } from "gt-react";
import { CheckIcon, LockIcon, MinusIcon, MonitorUpIcon } from "lucide-react";
import { useRef, useState } from "react";

import { useEnvironmentQuery } from "~/state/query";
import { canMoveThreadsAtom, threadHandoffEnvironment } from "~/state/threadHandoff";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { WorkLogRow } from "./WorkLog";

const TITLE = msg("Move this thread");

/** An agent's ask to move its thread: the user picks the machine and moves it, or declines. */
export function HandoffRequestCard(props: {
  readonly environmentId: EnvironmentId;
  readonly item: HandoffRequestItem;
  readonly visibility: OrchestrationV2ProjectedTurnItem["visibility"];
}) {
  const m = useMessages();
  const display = handoffRequestDisplay(props.item, props.visibility, m);
  if (display.kind === "pending") {
    return <PendingHandoffRequest environmentId={props.environmentId} item={props.item} />;
  }
  const Icon =
    display.kind === "pending-elsewhere" ? LockIcon : display.accepted ? CheckIcon : MinusIcon;
  return (
    <WorkLogRow
      data-v2-item-type={props.item.type}
      icon={<Icon className="size-3.5 text-icon-muted" aria-hidden />}
      label={
        <>
          {m(TITLE)} · {display.label}
        </>
      }
    />
  );
}

function PendingHandoffRequest(props: {
  readonly environmentId: EnvironmentId;
  readonly item: HandoffRequestItem;
}) {
  const gt = useGT();
  const m = useMessages();
  const { item } = props;
  const canMove = useAtomValue(canMoveThreadsAtom(props.environmentId));
  const targets = useEnvironmentQuery(
    threadHandoffEnvironment.options({
      environmentId: props.environmentId,
      input: { threadId: item.threadId },
    }),
  );
  const start = useAtomCommand(threadHandoffEnvironment.start, { reportFailure: false });
  const cancel = useAtomCommand(threadHandoffEnvironment.cancel, { reportFailure: false });
  const [picked, setPicked] = useState<EnvironmentId | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Two clicks can land before a render.
  const inFlight = useRef(false);
  const options = targets.data?.options ?? [];
  const chosen = defaultHandoffTarget(options, picked ?? item.environmentId);

  const answer = async (send: () => ReturnType<typeof start> | ReturnType<typeof cancel>) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setSubmitting(true);
    setError(null);
    const result = await send().finally(() => {
      inFlight.current = false;
      setSubmitting(false);
    });
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    const failure = squashAtomCommandFailure(result);
    setError(failure instanceof Error ? failure.message : gt("The thread could not be moved."));
  };
  const disabled = submitting || !canMove;

  return (
    <section
      data-v2-item-type={item.type}
      aria-label={m(TITLE)}
      className="flex min-w-0 flex-col gap-3 rounded-xl border border-border/60 bg-card p-4"
    >
      <div className="flex min-w-0 flex-col gap-1">
        <h3 className="flex items-center gap-1.5 text-sm font-medium text-foreground">
          <MonitorUpIcon className="size-3.5 shrink-0 text-icon-muted" aria-hidden />
          <T>Move this thread to another machine?</T>
        </h3>
        <p className="text-xs text-muted-foreground">
          <T>
            It moves with its conversation and its code, uncommitted changes included. This copy
            becomes read-only.
          </T>
        </p>
      </div>
      <Select
        value={chosen?.environmentId ?? null}
        disabled={disabled || options.length === 0}
        onValueChange={(value) => {
          if (value) setPicked(value);
        }}
      >
        <SelectTrigger size="sm" aria-label={gt("Machine to continue on")}>
          <SelectValue>
            {chosen?.label ??
              (targets.data === null && targets.error === null
                ? gt("Asking linked machines…")
                : gt("Choose a machine"))}
          </SelectValue>
        </SelectTrigger>
        <SelectPopup alignItemWithTrigger={false}>
          {options.map((option) => (
            <SelectItem
              key={option.environmentId}
              value={option.environmentId}
              disabled={option.reason !== null}
            >
              {option.reason === null ? option.label : `${option.label}: ${option.reason}`}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
      {error !== null ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : !canMove ? (
        <p className="text-xs text-muted-foreground">
          <T>Only someone who can run agents on this machine can move it or decline.</T>
        </p>
      ) : null}
      <div className="flex items-center justify-end gap-2">
        <Button
          type="button"
          size="sm"
          variant="ghost-muted"
          disabled={disabled}
          onClick={() =>
            void answer(() =>
              cancel({
                environmentId: props.environmentId,
                input: { threadId: item.threadId, turnItemId: item.id },
              }),
            )
          }
        >
          <T>Not now</T>
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={disabled || chosen === undefined}
          onClick={() => {
            if (chosen === undefined) return;
            void answer(() =>
              start({
                environmentId: props.environmentId,
                input: {
                  threadId: item.threadId,
                  environmentId: chosen.environmentId,
                  turnItemId: item.id,
                },
              }),
            );
          }}
        >
          <T>Move</T>
        </Button>
      </div>
    </section>
  );
}
