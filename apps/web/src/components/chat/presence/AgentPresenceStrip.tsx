import { part, plural, T, useGT } from "gt-react";
import { CircleDashedIcon, CircleStopIcon, ShieldQuestionIcon } from "lucide-react";
import type { ReactNode } from "react";

import { cn } from "~/lib/utils";
import { InlineButton } from "../../ui/button";
import { presenceSummaryText, type PresenceState } from "./presenceState";

export interface AgentPresenceStripProps {
  readonly state: PresenceState;
  /** Offered only while the agent is working and the run is interruptible. */
  readonly onInterrupt?: () => void;
  /** Offered only while waiting; scrolls/focuses the pending approvals. */
  readonly onJumpToApproval?: () => void;
  readonly className?: string;
}

function Separator() {
  return (
    <span aria-hidden="true" className="text-muted-foreground/60">
      ·
    </span>
  );
}

function StatusIcon({ state }: { readonly state: PresenceState }): ReactNode {
  if (state.kind === "working") {
    return <CircleDashedIcon className="text-info-foreground" aria-hidden />;
  }
  if (state.kind === "waiting") {
    return <ShieldQuestionIcon className="text-warning-foreground" aria-hidden />;
  }
  return <CircleStopIcon aria-hidden />;
}

function WorkingDetail({ state }: { readonly state: Extract<PresenceState, { kind: "working" }> }) {
  const gt = useGT();
  return (
    <>
      <span className="font-medium text-foreground">
        <T context="agent presence: actively working">Working</T>
      </span>
      {state.editedFileCount > 0 ? (
        <>
          <Separator />
          <span>
            {gt`${plural(
              { count: state.editedFileCount },
              {
                one: part`editing ${{ count: state.editedFileCount }} file`,
                other: part`editing ${{ count: state.editedFileCount }} files`,
              },
            )}`}
          </span>
        </>
      ) : null}
      {state.worktreeLabel !== null ? (
        <>
          <Separator />
          <span className="truncate">{gt`in worktree ${{ worktree: state.worktreeLabel }}`}</span>
        </>
      ) : null}
      {state.turnNumber !== null ? (
        <>
          <Separator />
          <span>{gt`turn ${{ turn: state.turnNumber }}`}</span>
        </>
      ) : null}
    </>
  );
}

function WaitingDetail({ state }: { readonly state: Extract<PresenceState, { kind: "waiting" }> }) {
  const gt = useGT();
  return (
    <>
      <span className="font-medium text-warning-foreground">
        <T context="agent presence: blocked on the user">Waiting on you</T>
      </span>
      {state.approvalCount > 0 ? (
        <>
          <Separator />
          <span>
            {gt`${plural(
              { count: state.approvalCount },
              {
                one: part`${{ count: state.approvalCount }} approval`,
                other: part`${{ count: state.approvalCount }} approvals`,
              },
            )}`}
          </span>
        </>
      ) : null}
      {state.userInputCount > 0 ? (
        <>
          <Separator />
          <span>
            {gt`${plural(
              { count: state.userInputCount },
              {
                one: part`${{ count: state.userInputCount }} question`,
                other: part`${{ count: state.userInputCount }} questions`,
              },
            )}`}
          </span>
        </>
      ) : null}
    </>
  );
}

/**
 * Always-visible "whose turn is it" strip. Purely presentational: it maps a
 * `PresenceState` to the working / waiting / idle affordances and delegates the
 * actions to the caller.
 */
export function AgentPresenceStrip(props: AgentPresenceStripProps) {
  const { state } = props;
  const summary = presenceSummaryText(state);
  return (
    <div
      role="status"
      aria-live="polite"
      aria-label={summary}
      data-agent-presence={state.kind}
      data-agent-presence-summary={summary}
      className={cn(
        "mx-auto flex w-full min-w-0 max-w-(--chat-content-max-width) flex-col gap-0.5 px-1 text-xs text-muted-foreground [&_svg]:size-3.5 [&_svg]:shrink-0",
        props.className,
      )}
    >
      <div className="flex min-w-0 items-center gap-1.5">
        <StatusIcon state={state} />
        <div className="flex min-w-0 items-center gap-1.5">
          {state.kind === "working" ? <WorkingDetail state={state} /> : null}
          {state.kind === "waiting" ? <WaitingDetail state={state} /> : null}
          {state.kind === "idle" ? (
            <span className="font-medium">
              <T context="agent presence: no run">Idle</T>
            </span>
          ) : null}
        </div>
        {state.kind === "working" && state.canInterrupt && props.onInterrupt ? (
          <>
            <Separator />
            <InlineButton onClick={props.onInterrupt} tone="muted">
              <T context="interrupt the active agent turn">Interrupt</T>
            </InlineButton>
          </>
        ) : null}
        {state.kind === "waiting" && state.canJump && props.onJumpToApproval ? (
          <>
            <Separator />
            <InlineButton onClick={props.onJumpToApproval}>
              {state.approvalCount > 0 ? (
                <T context="jump to pending approvals">Jump to approvals</T>
              ) : (
                <T context="jump to pending questions">Jump to questions</T>
              )}
            </InlineButton>
          </>
        ) : null}
      </div>
      {state.kind === "working" ? (
        <div className="ps-[calc(var(--spacing)*5)] text-muted-foreground/80">
          <T>You can type to steer the agent or queue the next message.</T>
        </div>
      ) : null}
    </div>
  );
}
