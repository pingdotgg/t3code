import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  PUSH_HOOKS_APPROVAL_QUESTION,
  type ThreadPendingApproval,
} from "@t3tools/client-runtime/state/thread-requests";
import { AuthOrchestrationOperateScope, type ScopedThreadRef } from "@t3tools/contracts";
import { part, plural, T, useGT, useMessages, Var } from "gt-react";
import { BotIcon } from "lucide-react";
import { useState, type SyntheticEvent } from "react";
import { cn } from "~/lib/utils";
import { derivePendingApprovals } from "../../session-logic";
import { useEnvironmentScope } from "../../state/session";
import { childThreadApprovalsAtom, environmentThreadDetails } from "../../state/threads";
import { ApprovalText } from "../chat/ApprovalText";
import { APPROVAL_PRESENTATION } from "../chat/approvalPresentation";
import { ComposerPendingApprovalActions } from "../chat/ComposerPendingApprovalActions";
import { PushHooksApprovalDetails } from "../chat/PushHooksApprovalDetails";
import { useApprovalDecision } from "../chat/useApprovalDecision";
import { InlineButton } from "../ui/button";

// What a narrow row shows whole. Longer text starts collapsed, and nothing in it can be
// approved until it is shown in full: the part out of sight is the part that matters.
const ROW_TEXT_LIMIT = { characters: 160, lines: 4 };

function fitsSidebarRow(text: string): boolean {
  return (
    text.length <= ROW_TEXT_LIMIT.characters && text.split("\n").length <= ROW_TEXT_LIMIT.lines
  );
}

const NO_APPROVALS: ReadonlyArray<ThreadPendingApproval> = [];

// The block sits inside the row: its clicks, drags and double clicks (selecting a word of the
// command) must not open, drag or rename the thread.
const keepInBlock = (event: SyntheticEvent) => event.stopPropagation();

interface RowApprovalProps {
  threadRef: ScopedThreadRef;
  onOpenThread: () => void;
  className?: string;
}

/** The first approval a thread waits on, answerable from its sidebar row. */
export function SidebarThreadApproval(props: RowApprovalProps) {
  // Mounted only for rows whose shell says the thread waits on an approval, so only those
  // threads pay for a detail subscription.
  const pending = useAtomValue(environmentThreadDetails.pendingRequestsAtom(props.threadRef));
  const approvals = derivePendingApprovals(pending?.approvals ?? NO_APPROVALS);
  const approval = approvals[0];
  if (approval === undefined) return null;
  return (
    <SidebarApprovalCard
      // A new request starts collapsed, so an expanded long command never carries over.
      key={approval.requestId}
      thread={props.threadRef}
      approval={approval}
      from={null}
      remaining={approvals.length - 1}
      onOpenThread={props.onOpenThread}
      className={props.className}
    />
  );
}

/** The first approval a thread's subagents wait on, shown on the parent's row. */
export function SidebarSubagentApproval(props: RowApprovalProps) {
  const entries = useAtomValue(childThreadApprovalsAtom(props.threadRef));
  const entry = entries[0];
  if (entry === undefined) return null;
  return (
    <SidebarApprovalCard
      key={`${scopedThreadKey(entry.thread)}:${entry.approval.requestId}`}
      thread={entry.thread}
      approval={entry.approval}
      from={entry.title}
      remaining={entries.length - 1}
      onOpenThread={props.onOpenThread}
      className={props.className}
    />
  );
}

function SidebarApprovalCard(props: {
  /** The thread that asks, which is a subagent when `from` names one. */
  thread: ScopedThreadRef;
  approval: ThreadPendingApproval;
  from: string | null;
  remaining: number;
  onOpenThread: () => void;
  className?: string | undefined;
}) {
  const { approval, remaining } = props;
  const gt = useGT();
  const m = useMessages();
  const canOperate = useEnvironmentScope(props.thread.environmentId, AuthOrchestrationOperateScope);
  const { responding, error, decide } = useApprovalDecision(props.thread);
  const [expanded, setExpanded] = useState(false);
  const presentation = APPROVAL_PRESENTATION[approval.requestKind];
  const text = approval.detail || m(presentation.label);
  const shownWhole = expanded || approval.pushHooks !== undefined || fitsSidebarRow(text);
  const live = approval.responseCapability === "live";
  const moreLabel = gt`${plural(
    { count: remaining },
    {
      one: part`${{ count: remaining }} more approval`,
      other: part`${{ count: remaining }} more approvals`,
    },
  )}`;

  return (
    <div
      role="group"
      aria-label={m(presentation.label)}
      onClick={keepInBlock}
      onPointerDown={keepInBlock}
      onDoubleClick={keepInBlock}
      className={cn(
        "cursor-default rounded-md border border-warning/30 bg-warning-surface px-2 pt-1.5 pb-2 text-xs select-text",
        props.className,
      )}
    >
      <div className="mb-1 flex min-w-0 items-center gap-1 text-2xs font-medium text-warning-foreground">
        {props.from !== null ? <BotIcon aria-hidden className="size-3 shrink-0" /> : null}
        <span className="min-w-0 truncate">
          {props.from !== null ? (
            <T>
              Approval needed from <Var>{props.from}</Var>
            </T>
          ) : (
            m(presentation.detailLabel)
          )}
        </span>
        {remaining > 0 ? (
          <InlineButton
            tone="muted"
            className="ms-auto"
            aria-label={moreLabel}
            onClick={props.onOpenThread}
          >
            {`+${remaining}`}
          </InlineButton>
        ) : null}
      </div>
      {approval.pushHooks ? (
        <>
          <p className="mb-1 text-foreground">{m(PUSH_HOOKS_APPROVAL_QUESTION)}</p>
          <PushHooksApprovalDetails pushHooks={approval.pushHooks} />
        </>
      ) : (
        <ApprovalText text={text} label={m(presentation.detailLabel)} preview={!shownWhole} />
      )}
      {shownWhole ? null : (
        <InlineButton tone="muted" className="mt-1" onClick={() => setExpanded(true)}>
          <T>Show all to approve</T>
        </InlineButton>
      )}
      {approval.appName ? (
        <p className="mt-1 text-muted-foreground wrap-anywhere">{approval.appName}</p>
      ) : null}
      {approval.reason ? (
        <p className="mt-1 line-clamp-2 text-muted-foreground wrap-anywhere">{approval.reason}</p>
      ) : null}
      {live ? (
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          <ComposerPendingApprovalActions
            requestId={approval.requestId}
            isResponding={responding}
            canRespond={shownWhole}
            disabled={!canOperate}
            options={approval.options}
            onRespondToApproval={decide}
          />
        </div>
      ) : (
        <p className="mt-1.5 text-warning-foreground">
          <T>Provider process is gone. Interrupt or restart the run to respond.</T>
        </p>
      )}
      {error !== null ? (
        <p role="alert" className="mt-1.5 text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}
