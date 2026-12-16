import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  buildPendingUserInputAnswers,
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
  type ChildThreadUserInput,
} from "@t3tools/client-runtime/state/thread-requests";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import {
  ArrowUpRightIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  ServerIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { cn } from "~/lib/utils";
import { derivePendingUserInputProgress } from "~/pendingUserInput";
import { useEnvironment } from "~/state/environments";
import { useEnvironmentScope } from "~/state/session";
import {
  childThreadUserInputsAtom,
  environmentThreadDetails,
  threadEnvironment,
} from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { markdownProseDirection, textDirection } from "~/textDirection";
import ChatMarkdown from "../ChatMarkdown";
import { Button } from "../ui/button";
import { CheckboxMark } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Spinner } from "../ui/spinner";

export interface ChildPendingThreadSource {
  readonly thread: ScopedThreadRef;
  readonly title: string;
  readonly hasPendingApprovals: boolean;
  readonly hasPendingUserInput: boolean;
}

const EMPTY_EXTRA_PENDING_THREADS: ReadonlyArray<ChildPendingThreadSource> = [];

function BubbledOptionRadio({ checked }: { readonly checked: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        "relative inline-flex size-4 shrink-0 items-center justify-center rounded-full border border-foreground/55 bg-background not-dark:bg-clip-padding dark:bg-input/32",
        checked ? "shadow-none" : "shadow-xs/5",
      )}
    >
      {checked ? (
        <span className="-inset-px absolute flex items-center justify-center rounded-full bg-primary before:size-1.5 before:rounded-full before:bg-primary-foreground forced-colors:bg-[Highlight]" />
      ) : null}
    </span>
  );
}

function ChildUserInputCard({
  entry,
  parentEnvironmentId,
  onInspectThread,
}: {
  readonly entry: ChildThreadUserInput;
  readonly parentEnvironmentId: EnvironmentId | null;
  readonly onInspectThread?: ((threadRef: ScopedThreadRef) => void) | undefined;
}) {
  const gt = useGT();
  const isRemote =
    parentEnvironmentId !== null && entry.thread.environmentId !== parentEnvironmentId;
  const remoteEnvironment = useEnvironment(isRemote ? entry.thread.environmentId : null);
  const canRespond = useEnvironmentScope(entry.thread.environmentId, AuthOrchestrationOperateScope);
  const respond = useAtomCommand(threadEnvironment.respondToUserInput, { reportFailure: false });
  const dismiss = useAtomCommand(threadEnvironment.dismissUserInput, { reportFailure: false });
  const { userInput } = entry;

  const [answers, setAnswers] = useState<Record<string, PendingUserInputDraftAnswer>>(() =>
    seedUserInputDraftAnswers(userInput.questions, {}),
  );
  const [questionIndex, setQuestionIndex] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const autoAdvanceTimerRef = useRef<number | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the single-select auto-advance timer on unmount
  useEffect(() => {
    return () => {
      if (autoAdvanceTimerRef.current !== null) {
        window.clearTimeout(autoAdvanceTimerRef.current);
        autoAdvanceTimerRef.current = null;
      }
    };
  }, []);

  const progress = derivePendingUserInputProgress(userInput.questions, answers, questionIndex);
  const activeQuestion = progress.activeQuestion;
  if (!activeQuestion) return null;

  const isAnswerable = userInput.responseCapability !== "not_resumable";
  const disabled = !canRespond || !isAnswerable || submitting;
  const customAnswerActive = progress.customAnswer.trim().length > 0;
  const totalQuestions = userInput.questions.length;
  const isLastQuestion = progress.questionIndex >= totalQuestions - 1;
  const allowCustomAnswer = activeQuestion.allowCustomAnswer !== false;

  const submitAnswers = async (drafts: Record<string, PendingUserInputDraftAnswer>) => {
    if (disabled) return;
    const resolved = buildPendingUserInputAnswers(userInput.questions, drafts);
    if (!resolved) return;
    setSubmitting(true);
    setError(null);
    const result = await respond({
      environmentId: entry.thread.environmentId,
      input: {
        threadId: entry.thread.threadId,
        requestId: userInput.requestId,
        answers: resolved,
      },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(failure instanceof Error ? failure.message : gt`Failed to submit user input.`);
    }
    setSubmitting(false);
  };

  const handleDismiss = async () => {
    if (!canRespond || submitting) return;
    setSubmitting(true);
    setError(null);
    const result = await dismiss({
      environmentId: entry.thread.environmentId,
      input: {
        threadId: entry.thread.threadId,
        requestId: userInput.requestId,
      },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(failure instanceof Error ? failure.message : gt`Failed to dismiss the question.`);
    }
    setSubmitting(false);
  };

  const handleOptionClick = (optionValue: string) => {
    if (disabled) return;
    const nextDraft = togglePendingUserInputOptionSelection(
      activeQuestion,
      answers[activeQuestion.id],
      optionValue,
    );
    const nextAnswers = { ...answers, [activeQuestion.id]: nextDraft };
    setAnswers(nextAnswers);
    setError(null);

    if (activeQuestion.multiSelect) return;

    if (autoAdvanceTimerRef.current !== null) {
      window.clearTimeout(autoAdvanceTimerRef.current);
    }
    autoAdvanceTimerRef.current = window.setTimeout(() => {
      autoAdvanceTimerRef.current = null;
      if (!isLastQuestion) {
        setQuestionIndex((current) => Math.min(totalQuestions - 1, current + 1));
      } else {
        void submitAnswers(nextAnswers);
      }
    }, 180);
  };

  const handleAdvanceOrSubmit = () => {
    if (disabled) return;
    if (!isLastQuestion) {
      if (progress.canAdvance) {
        setQuestionIndex((current) => Math.min(totalQuestions - 1, current + 1));
      }
      return;
    }
    void submitAnswers(answers);
  };

  const promptDirection = markdownProseDirection(
    [
      activeQuestion.header,
      activeQuestion.question,
      ...activeQuestion.options.flatMap((option) => [option.label, option.description ?? ""]),
    ].join(" "),
  );
  const textAlign = promptDirection === "rtl" ? "text-right" : "text-left";
  const canSubmitNow = buildPendingUserInputAnswers(userInput.questions, answers) !== null;
  const showFooterAction =
    activeQuestion.multiSelect ||
    customAnswerActive ||
    totalQuestions > 1 ||
    activeQuestion.options.length === 0;

  return (
    <section
      dir={promptDirection}
      aria-label={gt`Question from ${{ title: entry.title }}`}
      data-testid="child-thread-user-input-card"
      className="rounded-xl border border-warning/40 bg-card/95 p-3 text-xs shadow-xs"
    >
      <div className="mb-2 flex items-center gap-2">
        <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-warning" />
        <p className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
          <T>
            Question from <Var>{entry.title}</Var>
          </T>
        </p>
        {isRemote ? (
          <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-info/10 px-1.5 py-0.5 text-3xs font-medium text-info-foreground">
            <ServerIcon aria-hidden className="size-2.5 shrink-0" />
            <span className="max-w-24 truncate">
              {remoteEnvironment?.label ?? entry.thread.environmentId}
            </span>
          </span>
        ) : null}
        {totalQuestions > 1 ? (
          <span className="shrink-0 text-2xs tabular-nums text-muted-foreground">
            {progress.questionIndex + 1}/{totalQuestions}
          </span>
        ) : null}
        {onInspectThread ? (
          <Button size="micro" variant="ghost-muted" onClick={() => onInspectThread(entry.thread)}>
            <T>View thread</T>
            <ArrowUpRightIcon aria-hidden />
          </Button>
        ) : null}
        {userInput.dismissible ? (
          <Button
            size="icon-micro"
            variant="ghost-muted"
            aria-label={gt`Dismiss question without answering`}
            disabled={!canRespond || submitting}
            onClick={() => void handleDismiss()}
          >
            <XIcon aria-hidden />
          </Button>
        ) : null}
      </div>

      {activeQuestion.header ? (
        <p
          className="mb-1 text-2xs font-medium tracking-wide text-muted-foreground uppercase"
          dir={textDirection(activeQuestion.header)}
        >
          {activeQuestion.header}
        </p>
      ) : null}

      <ChatMarkdown
        text={activeQuestion.question}
        cwd={undefined}
        threadRef={entry.thread}
        lineBreaks
        className={cn("text-xs leading-relaxed text-foreground/90", textAlign)}
      />

      {!isAnswerable ? (
        <p className="mt-2 text-2xs text-warning-foreground">
          <T>Provider process is gone. Open the worker thread to continue.</T>
        </p>
      ) : null}

      {activeQuestion.options.length > 0 ? (
        <div className="mt-2 flex flex-col gap-1">
          {activeQuestion.options.map((option) => {
            const optionValue = option.value ?? option.label;
            const isSelected =
              !customAnswerActive && progress.selectedOptionValues.includes(optionValue);
            return (
              <div key={`${activeQuestion.id}:${optionValue}`}>
                <button
                  type="button"
                  aria-pressed={isSelected}
                  disabled={disabled}
                  onClick={() => handleOptionClick(optionValue)}
                  className={cn(
                    textAlign,
                    "flex w-full items-start gap-2.5 rounded-lg border px-2.5 py-2 outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                    isSelected
                      ? "border-primary/45 bg-accent/60 text-foreground"
                      : "border-border/60 bg-background/70 text-foreground/85 hover:border-border hover:bg-accent/40",
                    disabled ? "cursor-not-allowed opacity-55" : "cursor-pointer",
                  )}
                >
                  <span className="pointer-events-none mt-0.5 flex shrink-0 items-center">
                    {activeQuestion.multiSelect ? (
                      <CheckboxMark checked={isSelected} variant="contrast" />
                    ) : (
                      <BubbledOptionRadio checked={isSelected} />
                    )}
                  </span>
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="text-xs font-medium" dir={textDirection(option.label)}>
                      {option.label}
                    </span>
                    {option.description && option.description !== option.label ? (
                      <span
                        className="text-2xs leading-relaxed text-muted-foreground"
                        dir={textDirection(option.description)}
                      >
                        {option.description}
                      </span>
                    ) : null}
                  </span>
                </button>
                {option.preview ? (
                  <ChatMarkdown
                    text={option.preview}
                    cwd={undefined}
                    threadRef={entry.thread}
                    lineBreaks
                    className="ps-8 pe-2 pt-1 pb-1.5 text-2xs text-muted-foreground"
                  />
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}

      {allowCustomAnswer ? (
        <div className="mt-2 flex items-center gap-1.5">
          <div className="min-w-0 flex-1">
            <Input
              size="sm"
              disabled={disabled}
              placeholder={gt`Or type a custom answer…`}
              value={progress.customAnswer}
              onChange={(event) => {
                const nextValue = event.target.value;
                setAnswers((current) => ({
                  ...current,
                  [activeQuestion.id]: setPendingUserInputCustomAnswer(
                    activeQuestion,
                    current[activeQuestion.id],
                    nextValue,
                  ),
                }));
                setError(null);
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  handleAdvanceOrSubmit();
                }
              }}
            />
          </div>
          {!showFooterAction && customAnswerActive ? (
            <Button size="xs" disabled={disabled || !canSubmitNow} onClick={handleAdvanceOrSubmit}>
              {submitting ? <Spinner size="xs" /> : null}
              <T>Send</T>
            </Button>
          ) : null}
        </div>
      ) : null}

      {showFooterAction ? (
        <div className="mt-2.5 flex items-center justify-between gap-2">
          <div>
            {progress.questionIndex > 0 ? (
              <Button
                size="xs"
                variant="ghost"
                disabled={submitting}
                onClick={() => setQuestionIndex((current) => Math.max(0, current - 1))}
              >
                <ChevronLeftIcon aria-hidden />
                <T>Back</T>
              </Button>
            ) : null}
          </div>
          <Button
            size="xs"
            disabled={disabled || (isLastQuestion ? !canSubmitNow : !progress.canAdvance)}
            onClick={handleAdvanceOrSubmit}
          >
            {submitting ? <Spinner size="xs" /> : null}
            {isLastQuestion ? (
              <T>Submit answer</T>
            ) : (
              <>
                <T>Next</T>
                <ChevronRightIcon aria-hidden />
              </>
            )}
          </Button>
        </div>
      ) : null}

      {error !== null ? (
        <p role="alert" className="mt-2 text-2xs text-destructive">
          {error}
        </p>
      ) : null}
    </section>
  );
}

function ExtraThreadUserInputLoader({
  source,
  parentEnvironmentId,
  onInspectThread,
}: {
  readonly source: ChildPendingThreadSource;
  readonly parentEnvironmentId: EnvironmentId | null;
  readonly onInspectThread?: ((threadRef: ScopedThreadRef) => void) | undefined;
}) {
  const pending = useAtomValue(environmentThreadDetails.pendingRequestsAtom(source.thread));
  const userInputs = pending?.userInputs ?? [];
  if (userInputs.length === 0) return null;
  return (
    <>
      {userInputs.map((userInput) => (
        <ChildUserInputCard
          key={JSON.stringify([
            source.thread.environmentId,
            source.thread.threadId,
            userInput.requestId,
          ])}
          entry={{
            thread: source.thread,
            title: source.title,
            userInput,
          }}
          parentEnvironmentId={parentEnvironmentId}
          onInspectThread={onInspectThread}
        />
      ))}
    </>
  );
}

export function ChildThreadUserInputs({
  threadRef,
  extraPendingThreads = EMPTY_EXTRA_PENDING_THREADS,
  onInspectThread,
}: {
  readonly threadRef: ScopedThreadRef | null;
  readonly extraPendingThreads?: ReadonlyArray<ChildPendingThreadSource> | undefined;
  readonly onInspectThread?: ((threadRef: ScopedThreadRef) => void) | undefined;
}) {
  const childUserInputs = useAtomValue(childThreadUserInputsAtom(threadRef));
  const coveredThreadKeys = new Set(childUserInputs.map((entry) => scopedThreadKey(entry.thread)));
  const extraUserInputSources = extraPendingThreads.filter(
    (source) =>
      source.hasPendingUserInput && !coveredThreadKeys.has(scopedThreadKey(source.thread)),
  );

  if (childUserInputs.length === 0 && extraUserInputSources.length === 0) return null;

  return (
    <div className="mb-2 flex max-h-96 flex-col gap-2 overflow-auto">
      {childUserInputs.map((entry) => (
        <ChildUserInputCard
          key={JSON.stringify([
            entry.thread.environmentId,
            entry.thread.threadId,
            entry.userInput.requestId,
          ])}
          entry={entry}
          parentEnvironmentId={threadRef?.environmentId ?? null}
          onInspectThread={onInspectThread}
        />
      ))}
      {extraUserInputSources.map((source) => (
        <ExtraThreadUserInputLoader
          key={scopedThreadKey(source.thread)}
          source={source}
          parentEnvironmentId={threadRef?.environmentId ?? null}
          onInspectThread={onInspectThread}
        />
      ))}
    </div>
  );
}
