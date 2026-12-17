import { useAtomValue } from "@effect/atom-react";
import {
  buildPendingUserInputAnswers,
  isPendingUserInputOptionSelected,
  setPendingUserInputCustomAnswer,
  togglePendingUserInputOptionSelection,
  type PendingUserInputDraftAnswer,
} from "@t3tools/client-runtime/state/pending-user-input";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  seedUserInputDraftAnswers,
  type ThreadPendingUserInput,
} from "@t3tools/client-runtime/state/thread-requests";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { environmentThreadDetails, threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";

function MissionUserInput(props: {
  threadRef: ScopedThreadRef;
  request: ThreadPendingUserInput;
  className?: string;
}) {
  const { threadRef, request } = props;
  const gt = useGT();
  const respond = useOrchestrationCommand(threadEnvironment.respondToUserInput, {
    reportFailure: false,
  });
  const [drafts, setDrafts] = useState<Record<string, PendingUserInputDraftAnswer>>(() =>
    seedUserInputDraftAnswers(request.questions, {}),
  );
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const answers = buildPendingUserInputAnswers(request.questions, drafts);
  const send = async () => {
    if (answers === null || sending) return;
    setSending(true);
    setError(null);
    const result = await respond({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, requestId: request.requestId, answers },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(failure instanceof Error ? failure.message : gt`Failed to submit user input.`);
    }
    setSending(false);
  };
  return (
    <div
      className={cn(
        "flex flex-col gap-2 border-t border-border px-3 py-2 text-xs",
        props.className,
      )}
    >
      {request.questions.map((question) => {
        const draft = drafts[question.id];
        return (
          <fieldset key={question.id} className="flex min-w-0 flex-col gap-1.5">
            <legend className="mb-1 font-medium">{question.question}</legend>
            {question.options.map((option) => {
              const value = option.value ?? option.label;
              const selected = isPendingUserInputOptionSelected(question, draft, value);
              return (
                <Button
                  key={value}
                  size="sm-multiline"
                  variant={selected ? "default" : "outline"}
                  aria-pressed={selected}
                  onClick={() =>
                    setDrafts((existing) => ({
                      ...existing,
                      [question.id]: togglePendingUserInputOptionSelection(
                        question,
                        existing[question.id],
                        value,
                      ),
                    }))
                  }
                >
                  {option.label}
                </Button>
              );
            })}
            {question.allowCustomAnswer === false ? null : (
              <Input
                size="compact"
                aria-label={gt`Your answer`}
                placeholder={gt`Your answer`}
                value={draft?.customAnswer ?? ""}
                onChange={(event) =>
                  setDrafts((existing) => ({
                    ...existing,
                    [question.id]: setPendingUserInputCustomAnswer(
                      question,
                      existing[question.id],
                      event.target.value,
                    ),
                  }))
                }
              />
            )}
          </fieldset>
        );
      })}
      <Button size="xs" disabled={answers === null || sending} onClick={() => void send()}>
        {gt`Send`}
      </Button>
      {error !== null ? (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}

// Mounted only for a thread that asks a question, so the others hold no detail subscription.
export function MissionUserInputs({
  threadRef,
  className,
}: {
  threadRef: ScopedThreadRef;
  className?: string;
}) {
  const pending = useAtomValue(environmentThreadDetails.pendingRequestsAtom(threadRef));
  return pending?.userInputs.map((request) =>
    request.responseCapability === "not_resumable" ? null : (
      <MissionUserInput
        key={request.requestId}
        threadRef={threadRef}
        request={request}
        {...(className === undefined ? {} : { className })}
      />
    ),
  );
}
