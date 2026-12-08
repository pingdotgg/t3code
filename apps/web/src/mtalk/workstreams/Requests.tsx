import { useAtomCommand } from "../../state/use-atom-command";
import { useStableCallback } from "../../hooks/useStableCallback";
import { pendingProjectionRead } from "./state";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts";
import { useEffect, useState } from "react";
import { T, useGT } from "gt-react";
import type {
  WorkstreamThread,
  ProviderApprovalDecision,
  RuntimeRequestId,
} from "@t3tools/contracts";
import { threadKey } from "@t3tools/client-runtime/mtalk/workstreams";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { derivePendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import { buildPendingUserInputAnswers } from "@t3tools/client-runtime/state/pending-user-input";
import {
  useQuietThreadProjection,
  useQuietThreadShell,
  useThreadError,
} from "../../state/entities";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { threadEnvironment } from "../../state/threads";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { ComposerPendingApprovalActions } from "../../components/chat/ComposerPendingApprovalActions";
import { ThreadLink } from "./Page";
import { useWorkstreamAvailability } from "./availability";
export function PendingRequest({ thread }: { thread: WorkstreamThread }) {
  const ref = scopeThreadRef(thread.environmentId, thread.threadId);
  const shell = useQuietThreadShell(ref);
  const streamed = useQuietThreadProjection(ref);
  const requestKey = `${threadKey(thread)}:${thread.pendingRequestId ?? ""}`;
  const [loaded, setLoaded] = useState<{
    key: string;
    projection: OrchestrationV2ThreadProjection;
  } | null>(null);
  const [timedOutKey, setTimedOutKey] = useState<string | null>(null);
  const timedOut = timedOutKey === requestKey;
  const read = useStableCallback(useAtomCommand(pendingProjectionRead, { reportFailure: false }));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetch the pending question explicitly; a stalled detail stream must not leave an endless loader
  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      setTimedOutKey(requestKey);
      controller.abort();
    }, 10_000);
    void read(
      { environmentId: thread.environmentId, input: { threadId: thread.threadId } },
      { signal: controller.signal },
    ).then((result) => {
      if (controller.signal.aborted) return;
      clearTimeout(timer);
      if (result._tag === "Success") setLoaded({ key: requestKey, projection: result.value });
      else setTimedOutKey(requestKey);
    });
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [thread.environmentId, thread.threadId, requestKey, read]);
  const currentStream =
    streamed &&
    (!thread.pendingRequestId ||
      streamed.projection.runtimeRequests.some(
        (r) => r.id === thread.pendingRequestId && r.status === "pending",
      ))
      ? streamed
      : null;
  const detail = currentStream ?? (loaded?.key === requestKey ? loaded : null);
  const loadError = useThreadError(ref);
  const availability = useWorkstreamAvailability(thread.environmentId);
  const answer = useOrchestrationCommand(threadEnvironment.respondToUserInput, {
    reportFailure: false,
  });
  const approve = useOrchestrationCommand(threadEnvironment.respondToApproval, {
    reportFailure: false,
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [custom, setCustom] = useState("");
  const gt = useGT();
  const pending = detail ? derivePendingThreadRequests(detail.projection) : null;
  const prompt = pending?.userInputs[0];
  const question = prompt?.questions[0];
  const approval = pending?.approvals[0];
  const open = (
    <ThreadLink thread={thread}>
      <T>Open thread</T>
    </ThreadLink>
  );
  const respond = async (requestId: RuntimeRequestId, decision: ProviderApprovalDecision) => {
    setBusy(true);
    const result = await approve({
      environmentId: thread.environmentId,
      input: { threadId: thread.threadId, requestId, decision },
    });
    setBusy(false);
    setError(result._tag !== "Success");
  };
  const sendAnswer = async (value: string, option: boolean) => {
    if (!prompt || !question) return;
    const answers = buildPendingUserInputAnswers([question], {
      [question.id]: option ? { selectedOptionValues: [value] } : { customAnswer: value },
    });
    if (!answers) return;
    setBusy(true);
    const result = await answer({
      environmentId: thread.environmentId,
      input: { threadId: thread.threadId, requestId: prompt.requestId, answers },
    });
    setBusy(false);
    setError(result._tag !== "Success");
  };
  const complex =
    shell?.pendingSubagentRequest ||
    shell?.hasActionableProposedPlan ||
    shell?.pendingGuestMessageCount ||
    (prompt &&
      (pending!.userInputs.length !== 1 ||
        prompt.questions.length !== 1 ||
        question?.multiSelect ||
        prompt.responseCapability === "not_resumable" ||
        prompt.responseMode === "message")) ||
    approval?.requestKind === "mcp-elicitation";
  return (
    <div className="space-y-2 rounded-md bg-secondary p-3">
      <div className="flex flex-wrap justify-between gap-2 text-sm">
        <ThreadLink thread={thread} />
        <span className="text-xs text-muted-foreground">{availability.label}</span>
      </div>
      {!detail ? (
        <p className="text-xs text-muted-foreground">
          {loadError || timedOut ? gt`Open thread` : gt`Loading…`}
        </p>
      ) : complex ? (
        <p className="text-sm">
          {prompt?.responseCapability === "not_resumable"
            ? gt`Can't be answered any more · Open thread`
            : shell?.hasActionableProposedPlan
              ? gt`Plan ready · Open thread`
              : shell?.pendingGuestMessageCount
                ? gt`Guest message · Open thread`
                : gt`Answer in thread`}
        </p>
      ) : prompt && question ? (
        <>
          <p className="whitespace-pre-wrap text-sm">{question.question}</p>
          {shell?.source.pendingRuntimeRequest?.blocking === false ? (
            <p className="text-xs text-muted-foreground">
              <T>Asked while it keeps working</T>
            </p>
          ) : null}
          <div className="flex flex-wrap gap-2">
            {question.options.map((o) => (
              <Button
                key={o.value ?? o.label}
                size="sm"
                variant="outline"
                disabled={busy || !availability.canOperate}
                title={o.description}
                onClick={() => {
                  void sendAnswer(o.value ?? o.label, true);
                }}
              >
                {o.label}
              </Button>
            ))}
          </div>
          {question.allowCustomAnswer !== false ? (
            <div className="flex gap-2">
              <Input
                aria-label={gt`Your answer`}
                placeholder={gt`Your answer…`}
                value={custom}
                onChange={(e) => setCustom(e.target.value)}
              />
              <Button
                disabled={busy || !availability.canOperate || !custom.trim()}
                size="sm"
                onClick={() => {
                  void sendAnswer(custom, false);
                }}
              >
                <T>Answer</T>
              </Button>
            </div>
          ) : null}
        </>
      ) : approval ? (
        <>
          <p className="whitespace-pre-wrap text-sm">{approval.detail ?? gt`Approval requested`}</p>
          <div className="flex flex-wrap gap-2">
            <ComposerPendingApprovalActions
              presentation="inline"
              requestId={approval.requestId}
              isResponding={busy}
              canRespond={availability.canOperate && approval.responseCapability === "live"}
              options={approval.options}
              onRespondToApproval={respond}
            />
          </div>
          {approval.responseCapability !== "live" ? (
            <p>
              <T>Can't be answered any more · Open thread</T>
            </p>
          ) : null}
        </>
      ) : (
        <p className="text-xs text-muted-foreground">
          <T>Answer in thread</T>
        </p>
      )}
      {error ? (
        <p role="alert" className="text-xs text-destructive">
          <T>The response could not resume this thread. Open it to check the request.</T>
        </p>
      ) : null}
      {availability.reason ? (
        <p className="text-xs text-muted-foreground">{availability.reason}</p>
      ) : null}
      <div className="text-xs">{open}</div>
    </div>
  );
}
