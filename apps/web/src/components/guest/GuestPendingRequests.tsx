import type { GuestRespondRequest, OrchestrationV2ThreadProjection } from "@t3tools/contracts";
import {
  buildPendingUserInputAnswers,
  isPendingUserInputOptionSelected,
  type PendingUserInputDraftAnswer,
  setPendingUserInputCustomAnswer,
  togglePendingUserInputOptionSelection,
} from "@t3tools/client-runtime/state/pending-user-input";
import {
  derivePendingThreadRequests,
  seedUserInputDraftAnswers,
  type ThreadPendingApproval,
  type ThreadPendingUserInput,
} from "@t3tools/client-runtime/state/thread-requests";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { ApprovalText } from "../chat/ApprovalText";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";

export type GuestRespond = (body: Omit<GuestRespondRequest, "shareId">) => Promise<string | null>;

const CARD = "flex flex-col gap-2 rounded-2xl border border-border bg-card p-3 text-sm";
const GUEST_DECISIONS = ["accept", "decline"] as const;

/**
 * The agent's open approvals and questions, for a full-access guest to answer as the owner
 * would. The server refuses the ones that stay the owner's; their cards say so.
 */
export function GuestPendingRequests({
  projection,
  respond,
}: {
  readonly projection: OrchestrationV2ThreadProjection;
  readonly respond: GuestRespond;
}) {
  // A compact snapshot keeps visible items only in their rows, so both are searched.
  const { approvals, userInputs } = derivePendingThreadRequests({
    runtimeRequests: projection.runtimeRequests,
    turnItems: [...projection.turnItems, ...projection.visibleTurnItems.map((row) => row.item)],
  });
  if (approvals.length === 0 && userInputs.length === 0) return null;
  return (
    <div className="flex max-h-[min(24rem,40dvh)] min-w-0 flex-col gap-2 overflow-y-auto overscroll-contain">
      {approvals.map((approval) => (
        <GuestApprovalCard key={approval.requestId} approval={approval} respond={respond} />
      ))}
      {userInputs.map((input) => (
        <GuestQuestionCard key={input.requestId} input={input} respond={respond} />
      ))}
    </div>
  );
}

function GuestApprovalCard({
  approval,
  respond,
}: {
  readonly approval: ThreadPendingApproval;
  readonly respond: GuestRespond;
}) {
  const gt = useGT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Matches the server's check: a provider that lists its choices must offer both of the guest's.
  const ownerOnly =
    approval.fullAccessOverride !== undefined ||
    approval.pushHooks !== undefined ||
    approval.responseCapability !== "live" ||
    (approval.options !== undefined &&
      !GUEST_DECISIONS.every((decision) =>
        approval.options?.some((option) => option.decision === decision),
      ));
  const answer = async (decision: "accept" | "decline") => {
    setBusy(true);
    setError(await respond({ requestId: approval.requestId, decision }));
    setBusy(false);
  };
  return (
    <section className={CARD} aria-label={gt`The agent asks for approval`}>
      <p className="font-medium">
        <T>The agent asks for approval</T>
      </p>
      {approval.detail ? <ApprovalText text={approval.detail} /> : null}
      {approval.reason ? (
        <p className="text-muted-foreground text-xs [overflow-wrap:anywhere]">{approval.reason}</p>
      ) : null}
      {ownerOnly ? (
        <p className="text-muted-foreground text-xs">
          <T>Only the owner can answer this request.</T>
        </p>
      ) : (
        <div className="flex flex-wrap items-center justify-end gap-1">
          {error !== null ? (
            <p role="alert" className="min-w-0 flex-1 text-destructive text-xs">
              {error}
            </p>
          ) : null}
          <Button
            size="xs"
            variant="ghost-muted"
            disabled={busy}
            onClick={() => void answer("decline")}
          >
            <T context="verb, decline an approval">Decline</T>
          </Button>
          <Button size="xs" disabled={busy} onClick={() => void answer("accept")}>
            <T context="verb, approve once">Approve</T>
          </Button>
        </div>
      )}
    </section>
  );
}

function GuestQuestionCard({
  input,
  respond,
}: {
  readonly input: ThreadPendingUserInput;
  readonly respond: GuestRespond;
}) {
  const gt = useGT();
  const [drafts, setDrafts] = useState<Record<string, PendingUserInputDraftAnswer>>(() =>
    seedUserInputDraftAnswers(input.questions, {}),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const answers = buildPendingUserInputAnswers(input.questions, drafts);
  const submit = async () => {
    if (answers === null) return;
    setBusy(true);
    setError(await respond({ requestId: input.requestId, answers }));
    setBusy(false);
  };
  const update = (questionId: string, draft: PendingUserInputDraftAnswer) =>
    setDrafts((current) => ({ ...current, [questionId]: draft }));
  return (
    <section className={CARD} aria-label={gt`The agent asks a question`}>
      {input.questions.map((question) => (
        <div key={question.id} className="flex flex-col gap-1.5">
          <p className="font-medium">{question.header}</p>
          <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{question.question}</p>
          {question.options.length > 0 ? (
            <div className="flex flex-wrap gap-1.5">
              {question.options.map((option) => {
                const value = option.value ?? option.label;
                const selected = isPendingUserInputOptionSelected(
                  question,
                  drafts[question.id],
                  value,
                );
                return (
                  <Button
                    key={value}
                    size="xs"
                    variant={selected ? "default" : "outline"}
                    aria-pressed={selected}
                    title={option.description}
                    disabled={busy}
                    onClick={() =>
                      update(
                        question.id,
                        togglePendingUserInputOptionSelection(question, drafts[question.id], value),
                      )
                    }
                  >
                    {option.label}
                  </Button>
                );
              })}
            </div>
          ) : null}
          {question.allowCustomAnswer === false ? null : (
            <CustomAnswerField
              multiline={question.initialAnswer !== undefined}
              aria-label={gt`Your answer to ${{ question: question.header }}`}
              placeholder={gt`Your answer`}
              disabled={busy}
              value={drafts[question.id]?.customAnswer ?? ""}
              onValue={(value) =>
                update(
                  question.id,
                  setPendingUserInputCustomAnswer(question, drafts[question.id], value),
                )
              }
            />
          )}
        </div>
      ))}
      <div className="flex flex-wrap items-center justify-end gap-1">
        {error !== null ? (
          <p role="alert" className="min-w-0 flex-1 text-destructive text-xs">
            {error}
          </p>
        ) : null}
        <Button size="xs" disabled={busy || answers === null} onClick={() => void submit()}>
          <T context="verb, submit answers to the agent's question">Answer</T>
        </Button>
      </div>
    </section>
  );
}

/** A seeded answer is literal text that may span lines, which a one-line input would drop. */
function CustomAnswerField({
  multiline,
  onValue,
  ...props
}: {
  readonly multiline: boolean;
  readonly "aria-label": string;
  readonly placeholder: string;
  readonly disabled: boolean;
  readonly value: string;
  readonly onValue: (value: string) => void;
}) {
  return multiline ? (
    <Textarea size="sm" {...props} onChange={(event) => onValue(event.target.value)} />
  ) : (
    <Input size="sm" {...props} onChange={(event) => onValue(event.target.value)} />
  );
}
