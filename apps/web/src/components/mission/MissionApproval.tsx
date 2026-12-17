import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ThreadPendingApproval } from "@t3tools/client-runtime/state/thread-requests";
import { AuthOrchestrationOperateScope, type ScopedThreadRef } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { useEnvironmentScope } from "../../state/session";
import { environmentThreadDetails, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { ApprovalText } from "../chat/ApprovalText";
import { ComposerPendingApprovalActions } from "../chat/ComposerPendingApprovalActions";
import { Button } from "../ui/button";

export function MissionApproval(props: {
  threadRef: ScopedThreadRef;
  approval: ThreadPendingApproval;
  className?: string;
}) {
  const { threadRef, approval } = props;
  const gt = useGT();
  const canRespond = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const respond = useAtomCommand(threadEnvironment.respondToApproval, { reportFailure: false });
  const [responding, setResponding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <div
      className={cn(
        "flex flex-col gap-2 border-t border-border px-3 py-2 text-xs",
        props.className,
      )}
    >
      <ApprovalText text={approval.detail || approval.requestKind} />
      <div className="flex flex-wrap gap-2">
        {canRespond && approval.responseCapability === "live" ? (
          <ComposerPendingApprovalActions
            environmentId={threadRef.environmentId}
            requestId={approval.requestId}
            isResponding={responding}
            canRespond
            options={approval.options}
            onRespondToApproval={async (requestId, decision) => {
              if (responding) return;
              setResponding(true);
              setError(null);
              const result = await respond({
                environmentId: threadRef.environmentId,
                input: { threadId: threadRef.threadId, requestId, decision },
              });
              if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
                const failure = squashAtomCommandFailure(result);
                setError(
                  failure instanceof Error
                    ? failure.message
                    : gt`Failed to submit approval decision.`,
                );
              }
              setResponding(false);
              return result;
            }}
          />
        ) : (
          <Button
            variant="outline"
            size="xs"
            render={
              <Link
                to="/$environmentId/$threadId"
                params={{ environmentId: threadRef.environmentId, threadId: threadRef.threadId }}
              />
            }
          >
            <T>Open thread</T>
          </Button>
        )}
      </div>
      {error !== null ? (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}

// Mounted only for a thread that asks for approval, so the others hold no detail subscription.
export function MissionApprovals({
  threadRef,
  className,
}: {
  threadRef: ScopedThreadRef;
  className?: string;
}) {
  const pending = useAtomValue(environmentThreadDetails.pendingRequestsAtom(threadRef));
  return pending?.approvals.map((approval) => (
    <MissionApproval
      key={approval.requestId}
      threadRef={threadRef}
      approval={approval}
      {...(className === undefined ? {} : { className })}
    />
  ));
}
