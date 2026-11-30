import type { ScopedThreadRef } from "@t3tools/contracts";
import { resolveWorkEntryToolPresentation } from "@t3tools/client-runtime/work-log/presentation";
import {
  turnItemDetailRevision,
  turnItemOutputText,
} from "@t3tools/client-runtime/work-log/item-detail";
import * as DateTime from "effect/DateTime";
import { T, useGT, useMessages, Var } from "gt-react";
import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import { useState } from "react";

import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { cn } from "~/lib/utils";
import { useQuietThreadVisibleTurnItems } from "~/state/entities";
import { useTurnItemDetail } from "~/state/queries";
import { browserActionErrorText, browserActions, type BrowserAction } from "./browserActionLog";

// Fork: what the agent did in the preview browser, beside the live view. Read-only over the
// transcript's own tool calls, so it needs no server state of its own.

const STATUS_DOT: Record<BrowserAction["status"], string> = {
  inProgress: "bg-info",
  completed: "bg-success",
  failed: "bg-destructive",
  stopped: "bg-muted-foreground",
  declined: "bg-muted-foreground",
  idle: "bg-muted-foreground",
};

export function TandemBrowserActionLog({ threadRef }: { threadRef: ScopedThreadRef }) {
  const rows = useQuietThreadVisibleTurnItems(threadRef);
  const [open, setOpen] = useState(true);
  const actions = browserActions(rows);
  if (actions.length === 0) return null;

  return (
    <section className="shrink-0 border-t border-border bg-background text-xs">
      <button
        type="button"
        className="flex w-full items-center gap-1.5 px-3 py-1.5 font-medium text-muted-foreground hover:text-foreground"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        {open ? (
          <ChevronDownIcon aria-hidden className="size-3.5" />
        ) : (
          <ChevronRightIcon aria-hidden className="size-3.5" />
        )}
        <T>
          Agent actions <Var>{actions.length}</Var>
        </T>
      </button>
      {open ? (
        <ol className="max-h-40 overflow-y-auto pb-1.5">
          {actions.toReversed().map((action) => (
            <BrowserActionRow
              key={action.item.id}
              action={action}
              environmentId={threadRef.environmentId}
            />
          ))}
        </ol>
      ) : null}
    </section>
  );
}

function BrowserActionRow({
  action,
  environmentId,
}: {
  action: BrowserAction;
  environmentId: ScopedThreadRef["environmentId"];
}) {
  const m = useMessages();
  const [expanded, setExpanded] = useState(false);
  const failed = action.status === "failed";
  const label =
    resolveWorkEntryToolPresentation(
      { label: "", structuredPayload: action.item, toolLifecycleStatus: action.status },
      undefined,
      m,
    )?.displayName ?? action.item.toolName;
  const time = new Date(
    DateTime.toEpochMillis(action.item.startedAt ?? action.item.updatedAt),
  ).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });

  return (
    <li className="flex min-w-0 flex-col px-3">
      <div className="flex min-w-0 items-baseline gap-2 py-0.5">
        <span
          aria-hidden
          className={cn("size-1.5 shrink-0 self-center rounded-full", STATUS_DOT[action.status])}
        />
        <span className="shrink-0 tabular-nums text-muted-foreground">{time}</span>
        {failed ? (
          <button
            type="button"
            aria-expanded={expanded}
            className="shrink-0 text-destructive underline decoration-dotted underline-offset-2"
            onClick={() => setExpanded((value) => !value)}
          >
            {label}
          </button>
        ) : (
          <span className="shrink-0">{label}</span>
        )}
        {action.detail ? (
          <Tooltip>
            <TooltipTrigger render={<span className="min-w-0 truncate text-muted-foreground" />}>
              {action.detail}
            </TooltipTrigger>
            <TooltipPopup className="max-w-96 break-all whitespace-normal" side="top">
              {action.detail}
            </TooltipPopup>
          </Tooltip>
        ) : null}
      </div>
      {failed && expanded ? (
        <BrowserActionError action={action} environmentId={environmentId} />
      ) : null}
    </li>
  );
}

/** The wire drops tool output, so the error text is fetched only when a failed row is opened. */
function BrowserActionError({
  action,
  environmentId,
}: {
  action: BrowserAction;
  environmentId: ScopedThreadRef["environmentId"];
}) {
  const gt = useGT();
  const detail = useTurnItemDetail({
    environmentId,
    threadId: action.row.sourceThreadId,
    itemId: action.row.sourceItemId,
    revision: turnItemDetailRevision(action.item),
  });
  const item = detail.data?.item;
  const output = item ? turnItemOutputText(item) : null;
  const text = output === null ? null : browserActionErrorText(output);
  return (
    <pre className="mb-1 ml-3.5 max-h-24 overflow-auto whitespace-pre-wrap break-words rounded bg-destructive/8 px-2 py-1 text-destructive">
      {text ?? (detail.isPending ? gt("Loading…") : gt("No error details."))}
    </pre>
  );
}
