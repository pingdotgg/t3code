import {
  EnvironmentId,
  type GuestAction,
  type RuntimeRequestId,
  type ThreadId,
} from "@t3tools/contracts";
import { seedUserInputDraftAnswers } from "@t3tools/client-runtime/state/thread-requests";
import {
  buildPendingUserInputAnswers,
  setPendingUserInputCustomAnswer,
  togglePendingUserInputOptionSelection,
  type PendingUserInputDraftAnswer,
} from "@t3tools/client-runtime/state/pending-user-input";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { derivePendingUserInputProgress } from "~/pendingUserInput";
import type { PendingUserInput } from "~/session-logic";
import { ComposerPendingUserInputPanel } from "../chat/ComposerPendingUserInputPanel";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";

export function GuestQuestion({
  threadId,
  prompt,
  respondingRequestIds,
  onAction,
}: {
  readonly threadId: ThreadId;
  readonly prompt: PendingUserInput;
  readonly respondingRequestIds: RuntimeRequestId[];
  readonly onAction: (action: GuestAction) => void;
}) {
  const gt = useGT();
  const { requestId, questions } = prompt;
  const [answers, setAnswers] = useState<Record<string, PendingUserInputDraftAnswer>>(() =>
    seedUserInputDraftAnswers(questions, {}),
  );
  const [questionIndex, setQuestionIndex] = useState(0);
  const progress = derivePendingUserInputProgress(questions, answers, questionIndex);
  const question = progress.activeQuestion;
  if (!question) return null;
  const disabled = respondingRequestIds.includes(requestId);
  const advance = () => {
    if (disabled || !progress.canAdvance) return;
    if (!progress.isLastQuestion) {
      setQuestionIndex(progress.questionIndex + 1);
      return;
    }
    const response = buildPendingUserInputAnswers(questions, answers);
    if (response !== null) onAction({ type: "user_input.respond", requestId, answers: response });
  };
  return (
    <div className="rounded-3xl border border-border bg-card py-2 shadow-composer dark:shadow-composer-dark">
      <ComposerPendingUserInputPanel
        pendingUserInputs={[prompt]}
        threadRef={{ environmentId: EnvironmentId.make("guest"), threadId }}
        cwd={undefined}
        disabled={disabled}
        respondingRequestIds={respondingRequestIds}
        answers={answers}
        questionIndex={progress.questionIndex}
        onToggleOption={(id, value) => {
          if (disabled || id !== question.id) return false;
          setAnswers((current) => ({
            ...current,
            [id]: togglePendingUserInputOptionSelection(question, current[id], value),
          }));
          return true;
        }}
        onAdvance={advance}
        onDismiss={() => onAction({ type: "user_input.dismiss", requestId })}
      />
      <div className="space-y-2 px-4">
        {question.allowCustomAnswer !== false ? (
          <Textarea
            data-testid="composer-editor"
            aria-label={gt`Your answer`}
            placeholder={gt`Your answer`}
            rows={2}
            disabled={disabled}
            value={progress.customAnswer}
            onChange={(event) => {
              const value = event.target.value;
              setAnswers((current) => ({
                ...current,
                [question.id]: setPendingUserInputCustomAnswer(
                  question,
                  current[question.id],
                  value,
                ),
              }));
            }}
            onKeyDown={(event) => {
              if (
                event.key === "Enter" &&
                !event.shiftKey &&
                !event.altKey &&
                !event.nativeEvent.isComposing
              ) {
                event.preventDefault();
                if (!event.repeat) advance();
              }
            }}
          />
        ) : null}
        <div className="flex justify-end gap-2">
          {progress.questionIndex > 0 ? (
            <Button
              variant="ghost-muted"
              size="sm"
              disabled={disabled}
              onClick={() => setQuestionIndex(progress.questionIndex - 1)}
            >
              <T>Back</T>
            </Button>
          ) : null}
          <Button
            size="sm"
            disabled={
              disabled || !progress.canAdvance || (progress.isLastQuestion && !progress.isComplete)
            }
            onClick={advance}
          >
            {progress.isLastQuestion ? gt`Submit` : gt`Next`}
          </Button>
        </div>
      </div>
    </div>
  );
}
