import { useAtomValue } from "@effect/atom-react";
import {
  handoffRequestDisplay,
  type HandoffRequestItem,
} from "@t3tools/client-runtime/handoff-request";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import { T, msg, useGT, useMessages } from "gt-react";
import { CheckIcon, LockIcon, MinusIcon, MonitorUpIcon } from "lucide-react";
import { useState } from "react";

import { threadHandoffEnvironment } from "~/state/threadHandoff";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { ThreadHandoffForm } from "./ThreadHandoffForm";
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
  const { environmentId, item } = props;
  const cancel = useAtomCommand(threadHandoffEnvironment.cancel, { reportFailure: false });
  const mayAnswer = useAtomValue(threadHandoffEnvironment.cancel.permissionAtom(environmentId));
  const [declining, setDeclining] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const decline = async () => {
    setDeclining(true);
    setError(null);
    const result = await cancel({
      environmentId,
      input: { threadId: item.threadId, turnItemId: item.id },
    });
    setDeclining(false);
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    const failure = squashAtomCommandFailure(result);
    setError(
      failure instanceof Error ? failure.message : gt`Could not answer the request. Try again.`,
    );
  };
  return (
    <section
      data-v2-item-type={item.type}
      aria-label={m(TITLE)}
      className="flex min-w-0 flex-col rounded-xl border border-border/60 bg-card p-1"
    >
      <div className="flex min-h-9 min-w-0 items-center gap-2 px-2.5 pb-1">
        <MonitorUpIcon aria-hidden className="size-4 shrink-0 text-icon-muted" />
        <h3 className="min-w-0 flex-1 text-sm font-medium text-foreground">
          <T>Move this thread to another machine?</T>
        </h3>
      </div>
      <div className="flex min-w-0 flex-col gap-2.5 rounded-lg border border-border bg-background px-3.5 pt-2 pb-2.5">
        <p className="min-w-0 text-xs text-muted-foreground">
          <T>
            It moves with its conversation and its code, uncommitted changes included. This copy
            becomes read-only.
          </T>
        </p>
        <ThreadHandoffForm
          threadRef={{ environmentId, threadId: item.threadId }}
          request={item}
          declining={declining}
        >
          {({ fields, submit, submitting }) => (
            <>
              {fields}
              {error === null ? null : (
                <p role="alert" className="text-destructive text-xs">
                  {error}
                </p>
              )}
              <div className="flex flex-wrap items-center justify-end gap-1">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost-muted"
                  disabled={submitting || declining || !mayAnswer}
                  onClick={() => void decline()}
                >
                  <T>Not now</T>
                </Button>
                {submit}
              </div>
            </>
          )}
        </ThreadHandoffForm>
      </div>
    </section>
  );
}
