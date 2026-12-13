import {
  handoffRequestDisplay,
  type HandoffRequestItem,
} from "@t3tools/client-runtime/handoff-request";
import type { EnvironmentId, OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts";
import { msg, useMessages } from "gt-react";
import { CheckIcon, LockIcon, MinusIcon } from "lucide-react";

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
    return (
      <ThreadHandoffForm
        threadRef={{ environmentId: props.environmentId, threadId: props.item.threadId }}
        request={props.item}
      />
    );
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
