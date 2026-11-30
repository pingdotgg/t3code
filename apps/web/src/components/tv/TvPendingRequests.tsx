import type { ScopedThreadRef } from "@t3tools/contracts";
import type {
  ThreadPendingApproval,
  ThreadPendingUserInput,
} from "@t3tools/client-runtime/state/thread-requests";
import {
  buildPendingUserInputAnswers,
  type PendingUserInputDraftAnswer,
} from "@t3tools/client-runtime/state/pending-user-input";
import { T, useGT } from "gt-react";
import { ShieldAlertIcon } from "lucide-react";
import { useState } from "react";
import { cn } from "~/lib/utils";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { TV_FIELD, TV_GLASS, TV_MUTED, TvButton } from "./TvControls";

export function TvApprovalCard({
  thread,
  request,
  canOperate,
}: {
  thread: ScopedThreadRef;
  request: ThreadPendingApproval;
  canOperate: boolean;
}) {
  const gt = useGT();
  const respond = useOrchestrationCommand(threadEnvironment.respondToApproval);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState("");
  const options = request.options?.length
    ? request.options
    : [
        { decision: "accept" as const, label: gt("Allow execution") },
        { decision: "decline" as const, label: gt("Deny", { $context: "approval decision" }) },
      ];
  return (
    <section
      className={`${TV_GLASS} border-(--silk-selection-edge) bg-(image:--silk-effort-hint-bg) p-3`}
    >
      <h2 className="mb-2 flex items-center gap-2 font-semibold text-(--silk-amber)">
        <ShieldAlertIcon className="size-5" />
        <T>Approval required</T>
      </h2>
      {request.reason ? <p className="mb-2 break-words">{request.reason}</p> : null}
      {request.detail ? (
        <pre className="max-h-24 overflow-auto rounded-lg bg-(--silk-surface-deep) p-2 font-mono text-tv-small break-all whitespace-pre-wrap">
          {request.detail}
        </pre>
      ) : null}
      {request.responseCapability !== "live" ? (
        <p className={TV_MUTED}>
          <T>This approval can no longer be answered.</T>
        </p>
      ) : null}
      {request.supportsFeedback && canOperate && request.responseCapability === "live" ? (
        <input
          className={`${TV_FIELD} mt-2 w-full`}
          aria-label={gt("Optional approval feedback")}
          placeholder={gt("Optional approval feedback")}
          value={feedback}
          onChange={(event) => setFeedback(event.currentTarget.value)}
        />
      ) : null}
      <div
        className={cn(
          "mt-2 grid gap-2",
          options.length === 2
            ? "grid-cols-[minmax(0,1.45fr)_minmax(0,1fr)]"
            : "grid-cols-[repeat(auto-fit,minmax(8rem,1fr))]",
        )}
      >
        {options.map((option) => (
          <TvButton
            key={option.decision}
            silk={option.decision === "accept"}
            className="min-h-14 flex-col rounded-full"
            disabled={!canOperate || busy || request.responseCapability !== "live"}
            onClick={async () => {
              setBusy(true);
              const result = await respond({
                environmentId: thread.environmentId,
                input: {
                  threadId: thread.threadId,
                  requestId: request.requestId,
                  decision: option.decision,
                  ...(feedback.trim() ? { feedback: feedback.trim() } : {}),
                },
              });
              if (result._tag === "Failure") setBusy(false);
            }}
          >
            {option.label}
            {"warning" in option && option.warning ? (
              <span className="text-sm">{option.warning}</span>
            ) : null}
          </TvButton>
        ))}
      </div>
    </section>
  );
}

export function TvQuestionCard({
  thread,
  request,
  canOperate,
}: {
  thread: ScopedThreadRef;
  request: ThreadPendingUserInput;
  canOperate: boolean;
}) {
  const gt = useGT();
  const respond = useOrchestrationCommand(threadEnvironment.respondToUserInput);
  const dismiss = useAtomCommand(threadEnvironment.dismissUserInput);
  const [answers, setAnswers] = useState<Record<string, PendingUserInputDraftAnswer>>(() =>
    Object.fromEntries(
      request.questions.flatMap((question) =>
        question.initialAnswer === undefined
          ? []
          : [[question.id, { customAnswer: question.initialAnswer }]],
      ),
    ),
  );
  const [busy, setBusy] = useState(false);
  const canAnswer = canOperate && !busy && request.responseCapability !== "not_resumable";
  const preparedAnswers = buildPendingUserInputAnswers(request.questions, answers);
  return (
    <section
      className={`${TV_GLASS} max-h-[36dvh] overflow-auto border-(--silk-selection-edge) p-3`}
    >
      <h2 className="mb-2 font-semibold text-(--silk-cyan)">
        <T>Input requested</T>
      </h2>
      {request.questions.map((question) => {
        const draft = answers[question.id];
        const selected = draft?.selectedOptionValues ?? [];
        return (
          <fieldset key={question.id} className="mb-3 space-y-2">
            <legend className="font-semibold">{question.question}</legend>
            <div className="flex flex-wrap gap-2">
              {question.options.map((option) => {
                const value = option.value ?? option.label;
                return (
                  <TvButton
                    key={value}
                    aria-description={option.description}
                    aria-pressed={selected.includes(value)}
                    disabled={!canAnswer}
                    onClick={() => {
                      const next = question.multiSelect
                        ? selected.includes(value)
                          ? selected.filter((item) => item !== value)
                          : [...selected, value]
                        : [value];
                      setAnswers({ ...answers, [question.id]: { selectedOptionValues: next } });
                    }}
                  >
                    {option.label}
                  </TvButton>
                );
              })}
            </div>
            {question.allowCustomAnswer !== false ? (
              <input
                className={`${TV_FIELD} w-full`}
                aria-label={gt("Custom answer")}
                placeholder={gt("Custom answer")}
                disabled={!canAnswer}
                value={draft?.customAnswer ?? ""}
                onChange={(event) =>
                  setAnswers({
                    ...answers,
                    [question.id]: { customAnswer: event.currentTarget.value },
                  })
                }
              />
            ) : null}
          </fieldset>
        );
      })}
      <div className="flex flex-wrap gap-2">
        {request.dismissible ? (
          <TvButton
            disabled={!canOperate || busy}
            onClick={async () => {
              setBusy(true);
              const result = await dismiss({
                environmentId: thread.environmentId,
                input: { threadId: thread.threadId, requestId: request.requestId },
              });
              if (result._tag !== "Success") setBusy(false);
            }}
          >
            <T>Dismiss</T>
          </TvButton>
        ) : null}
        <TvButton
          silk
          disabled={!canAnswer || preparedAnswers === null}
          onClick={async () => {
            if (!canAnswer || preparedAnswers === null) return;
            setBusy(true);
            const result = await respond({
              environmentId: thread.environmentId,
              input: {
                threadId: thread.threadId,
                requestId: request.requestId,
                answers: preparedAnswers,
              },
            });
            if (result._tag === "Failure") setBusy(false);
          }}
        >
          <T>Send answers</T>
        </TvButton>
      </div>
    </section>
  );
}
