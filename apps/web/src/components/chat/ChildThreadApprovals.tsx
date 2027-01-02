import { Confirmation } from "../ui/confirmation";
import { ItemTitle, ItemContent, ItemActions, ItemDescription } from "../ui/item";
import { textDirection } from "~/textDirection";
import { useAtomValue } from "@effect/atom-react";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ChildThreadApproval } from "@t3tools/client-runtime/state/thread-requests";
import {
  fullAccessOverrideExplanation,
  PUSH_HOOKS_APPROVAL_QUESTION,
} from "@t3tools/client-runtime/state/thread-requests";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { T, useGT, useMessages, Var } from "gt-react";
import { useState, type ReactNode } from "react";
import { useEnvironmentScope } from "../../state/session";
import { childThreadApprovalsAtom, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { ApprovalText } from "./ApprovalText";
import { InlineButton } from "../ui/button";
import { ComposerPendingApprovalActions } from "./ComposerPendingApprovalActions";
import { PushHooksApprovalDetails } from "./PushHooksApprovalDetails";

function useChildApprovalResponse(entry: Pick<ChildThreadApproval, "thread" | "approval">) {
  const canRespond = useEnvironmentScope(entry.thread.environmentId, AuthOrchestrationOperateScope);
  const respond = useAtomCommand(threadEnvironment.respondToApproval, { reportFailure: false });
  const gt = useGT();
  const [responding, setResponding] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const onRespondToApproval = async (
    requestId: ChildThreadApproval["approval"]["requestId"],
    decision: Parameters<
      Parameters<typeof ComposerPendingApprovalActions>[0]["onRespondToApproval"]
    >[1],
  ) => {
    if (!canRespond || responding) return;
    setResponding(true);
    setError(null);
    const result = await respond({
      environmentId: entry.thread.environmentId,
      input: { threadId: entry.thread.threadId, requestId, decision },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(
        failure instanceof Error ? failure.message : gt`Failed to submit approval decision.`,
      );
    }
    setResponding(false);
    return result;
  };

  return { canRespond, responding, error, onRespondToApproval };
}

/** What a child asks to do and the answers to it, without saying which child. */
export function ChildApprovalBody({
  entry,
  staleNote,
}: {
  entry: Pick<ChildThreadApproval, "thread" | "approval">;
  /** What to do when the session that asked is gone. */
  staleNote?: ReactNode;
}) {
  const messages = useMessages();
  const { canRespond, responding, error, onRespondToApproval } = useChildApprovalResponse(entry);
  const { approval } = entry;
  return (
    <>
      {approval.pushHooks ? (
        <>
          <p className="mb-1">{messages(PUSH_HOOKS_APPROVAL_QUESTION)}</p>
          <PushHooksApprovalDetails pushHooks={approval.pushHooks} />
        </>
      ) : (
        <ApprovalText text={approval.detail || approval.requestKind} />
      )}
      {approval.appName ? (
        <p className="mt-2 text-muted-foreground" dir="auto">
          {approval.appName}
        </p>
      ) : null}
      {approval.responseCapability !== "live" ? (
        <p className="mt-2 text-warning">
          {staleNote ?? (
            <T>Provider process is gone. Interrupt or restart the child thread to respond.</T>
          )}
        </p>
      ) : null}
      {approval.reason ? (
        <p className="mt-2 text-muted-foreground" dir={textDirection(approval.reason)}>
          {approval.reason}
        </p>
      ) : null}
      {approval.fullAccessOverride ? (
        <p className="mt-2 text-muted-foreground">
          {fullAccessOverrideExplanation(approval.fullAccessOverride, messages)}
        </p>
      ) : null}
      <div className="mt-2 flex flex-wrap gap-2">
        <ComposerPendingApprovalActions
          environmentId={entry.thread.environmentId}
          requestId={approval.requestId}
          isResponding={responding}
          canRespond={approval.responseCapability === "live"}
          disabled={!canRespond}
          options={approval.options}
          onRespondToApproval={onRespondToApproval}
        />
      </div>
      {error !== null ? (
        <p role="alert" className="w-full text-destructive">
          {error}
        </p>
      ) : null}
    </>
  );
}

function ChildApproval({
  entry,
  onOpenThread,
}: {
  entry: ChildThreadApproval;
  onOpenThread: (threadId: ThreadId, environmentId?: EnvironmentId) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { canRespond, responding, error, onRespondToApproval } = useChildApprovalResponse(entry);
  const { approval } = entry;
  const childLink = (
    <InlineButton onClick={() => onOpenThread(entry.thread.threadId, entry.thread.environmentId)}>
      <bdi dir={textDirection(entry.title)}>{entry.title}</bdi>
    </InlineButton>
  );
  return (
    <Confirmation
      command={approval.requestKind === "command"}
      role="region"
      aria-label={gt`Approval from ${{ title: entry.title }}`}
    >
      <ItemContent>
        <ItemTitle>
          <span>
            <T>
              Approval needed from <Var>{childLink}</Var>
            </T>
          </span>
        </ItemTitle>
        {approval.pushHooks ? (
          <>
            <p>{messages(PUSH_HOOKS_APPROVAL_QUESTION)}</p>
            <PushHooksApprovalDetails pushHooks={approval.pushHooks} />
          </>
        ) : (
          <ApprovalText text={approval.detail || approval.requestKind} />
        )}
        {approval.appName ? (
          <p className="text-muted-foreground" dir="auto">
            {approval.appName}
          </p>
        ) : null}
        {approval.responseCapability !== "live" ? (
          <p className="text-warning">
            <T>Provider process is gone. Interrupt or restart the child thread to respond.</T>
          </p>
        ) : null}
        {approval.reason ? (
          <ItemDescription dir={textDirection(approval.reason)}>{approval.reason}</ItemDescription>
        ) : null}
        {approval.fullAccessOverride ? (
          <p className="text-muted-foreground">
            {fullAccessOverrideExplanation(approval.fullAccessOverride, messages)}
          </p>
        ) : null}
      </ItemContent>
      <ItemActions>
        <ComposerPendingApprovalActions
          environmentId={entry.thread.environmentId}
          requestId={approval.requestId}
          isResponding={responding}
          canRespond={approval.responseCapability === "live"}
          disabled={!canRespond}
          options={approval.options}
          onRespondToApproval={onRespondToApproval}
        />
      </ItemActions>
      {error !== null ? (
        <p role="alert" className="w-full text-destructive">
          {error}
        </p>
      ) : null}
    </Confirmation>
  );
}

export function ChildThreadApprovals({
  threadRef,
  onOpenThread,
}: {
  threadRef: ScopedThreadRef | null;
  onOpenThread: (threadId: ThreadId, environmentId?: EnvironmentId) => void;
}) {
  const approvals = useAtomValue(childThreadApprovalsAtom(threadRef));
  if (approvals.length === 0) return null;
  return (
    <div className="mb-2 flex max-h-80 flex-col gap-2 overflow-auto">
      {approvals.map((entry) => (
        <ChildApproval
          key={JSON.stringify([
            entry.thread.environmentId,
            entry.thread.threadId,
            entry.approval.requestId,
          ])}
          entry={entry}
          onOpenThread={onOpenThread}
        />
      ))}
    </div>
  );
}
