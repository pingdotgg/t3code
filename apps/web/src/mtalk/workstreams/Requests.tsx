import { useState } from "react";
import { T, useGT } from "gt-react";
import type {
  WorkstreamThread,
  ProviderApprovalDecision,
  RuntimeRequestId,
} from "@t3tools/contracts";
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
  const detail = useQuietThreadProjection(ref);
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
          {loadError ? gt`Couldn't load the question. Open thread.` : gt`Loading…`}
        </p>
      ) : complex ? (
        <p className="text-sm">
          {shell?.hasActionableProposedPlan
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
