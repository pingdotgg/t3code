import { useAtomValue } from "@effect/atom-react";
import type { PendingThreadRequestResponse } from "@t3tools/client-runtime/platform";
import type { PendingUserInputQuestion } from "@t3tools/client-runtime/state/pending-user-input";
import { withQueuedAnswerDrafts } from "@t3tools/client-runtime/state/thread-requests";
import type { EnvironmentId, RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react";

import { usePendingUserInputAnswers } from "~/questionAttachments";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";

/** The response to `requestId` that waits on this device for a connection. */
export function useQueuedRequestResponse(
  environmentId: EnvironmentId,
  requestId: RuntimeRequestId | undefined,
): PendingThreadRequestResponse | null {
  return useAtomValue(
    threadEnvironment.queuedRequestsAtom,
    (queued) =>
      queued.find(
        (entry) => entry.environmentId === environmentId && entry.requestId === requestId,
      ) ?? null,
  );
}

/** Stands in for a request's buttons while its response waits, with the way to take it back. */
export function QueuedRequestResponse({
  response,
  questions,
}: {
  readonly response: PendingThreadRequestResponse;
  /** The questions the response answers, whose drafts a cancel brings back. */
  readonly questions?: ReadonlyArray<PendingUserInputQuestion>;
}) {
  const gt = useGT();
  const cancel = useAtomCommand(threadEnvironment.cancelQueuedRequest, "cancel queued response");
  const { environmentId, threadId, requestId } = response;
  return (
    <div className="flex items-center gap-2 text-xs text-muted-foreground">
      <span>{gt`Queued to send on reconnect`}</span>
      {response.attempted ? null : (
        <Button
          size="sm"
          variant="outline"
          onPointerDown={(event) => event.preventDefault()}
          onClick={() => {
            if (questions) {
              usePendingUserInputAnswers.setState((drafts) =>
                withQueuedAnswerDrafts(drafts, response, questions),
              );
            }
            void cancel({ environmentId, input: { threadId, requestId } });
          }}
        >
          {gt`Cancel`}
        </Button>
      )}
    </div>
  );
}
