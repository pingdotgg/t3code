import {
  LAN_GROUP_RETURN_REASON_MAX_LENGTH,
  type LanGroupCommand,
  type LanGroupId,
  type LanGroupJobQuestion,
  type LanGroupJobRequest,
  type LanGroupMemberId,
  type LanGroupSnapshot,
} from "@t3tools/contracts";
import { T, useGT, useLocale } from "gt-react";
import { CheckIcon, MessageCircleQuestionIcon, ShieldQuestionIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Textarea } from "../../components/ui/textarea";
import { cn } from "../../lib/utils";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { isMyAi } from "../board/lanGroupBoard.logic";
import { getLanGroupClient, sendLanGroupCommand } from "../client/hooks";
import { memberName } from "./cards.logic";
import { answersOf, canSettle, type QuestionDraft, requestOfCard } from "./jobRequests.logic";

/**
 * An AI at work needs a person: a command or action to approve, or questions to answer. Those
 * who may settle it (the AI's owner, and the task's requester unless the owner said no) do it
 * here; everyone sees who did and when.
 */
export function LanGroupJobRequestCard({
  groupId,
  card,
  snapshot,
}: {
  readonly groupId: LanGroupId;
  readonly card: { readonly jobId: string; readonly requestId: string };
  readonly snapshot: LanGroupSnapshot;
}) {
  const gt = useGT();
  const request = requestOfCard(snapshot, card);
  if (request === null) {
    return (
      <p className="text-xs text-muted-foreground">
        <T>This card is no longer available.</T>
      </p>
    );
  }
  const task = snapshot.tasks.find((entry) => entry.id === request.taskId);
  const nameOf = (memberId: LanGroupMemberId) =>
    memberName(snapshot.members, memberId) ?? gt("A former member");
  const aiName =
    task === undefined || task.assignee.type === "group-ai"
      ? gt("Group AI")
      : gt("{name}'s AI", { name: nameOf(task.assignee.memberId) });
  const isQuestion = request.kind === "question";
  return (
    <div className="flex w-full max-w-xl min-w-0 flex-col overflow-hidden rounded-xl border border-border/60 bg-card">
      <div className="flex min-w-0 items-center gap-2 border-b border-border/60 bg-muted/40 px-3.5 py-2 text-sm">
        <span className="flex shrink-0 text-primary [&_svg]:size-4">
          {isQuestion ? <MessageCircleQuestionIcon /> : <ShieldQuestionIcon />}
        </span>
        <span className="min-w-0 truncate font-medium text-foreground">
          {isQuestion
            ? gt("{ai} has a question", { ai: aiName })
            : gt("{ai} asks to go ahead", { ai: aiName })}
        </span>
        <span className="flex-1" />
        <StatusBadge request={request} />
      </div>
      <div className="flex min-w-0 flex-col gap-3 px-3.5 py-3">
        {task === undefined ? null : (
          <p className="truncate text-xs text-muted-foreground">
            {gt("For the task “{title}”", { title: task.title })}
          </p>
        )}
        {isQuestion ? null : (
          <>
            <pre className="max-h-40 overflow-auto rounded-md bg-muted px-2.5 py-1.5 font-mono text-xs whitespace-pre-wrap text-foreground">
              {request.title}
            </pre>
            {request.detail.trim() === "" ? null : (
              <p className="text-sm whitespace-pre-wrap text-foreground">{request.detail}</p>
            )}
          </>
        )}
        {request.status === "pending" ? (
          <PendingActions groupId={groupId} request={request} snapshot={snapshot} nameOf={nameOf} />
        ) : (
          <Settled request={request} nameOf={nameOf} />
        )}
      </div>
    </div>
  );
}

function StatusBadge({ request }: { readonly request: LanGroupJobRequest }) {
  const gt = useGT();
  switch (request.status) {
    case "pending":
      return (
        <Badge variant="warning">
          {gt("Waiting", { $context: "an AI's request no one settled yet" })}
        </Badge>
      );
    case "approved":
      return <Badge variant="success">{gt("Approved")}</Badge>;
    case "declined":
      return (
        <Badge variant="secondary">
          {gt("Declined", { $context: "an AI's request was refused" })}
        </Badge>
      );
    case "answered":
      return <Badge variant="success">{gt("Answered")}</Badge>;
    case "closed":
      return (
        <Badge variant="secondary">
          {gt("Closed", { $context: "an AI's request settled elsewhere" })}
        </Badge>
      );
  }
}

function Settled({
  request,
  nameOf,
}: {
  readonly request: LanGroupJobRequest;
  readonly nameOf: (memberId: LanGroupMemberId) => string;
}) {
  const gt = useGT();
  const when = formatRelativeTimeLabel(request.updatedAt);
  const who = request.resolvedBy === null ? null : nameOf(request.resolvedBy);
  const line =
    request.status === "closed" || who === null
      ? gt("Settled in the AI's own thread, {when}", { when })
      : request.status === "approved"
        ? gt("{name} approved it, {when}", { name: who, when })
        : request.status === "declined"
          ? gt("{name} declined it, {when}", { name: who, when })
          : gt("{name} answered, {when}", { name: who, when });
  return (
    <div className="flex flex-col gap-1.5 text-xs text-muted-foreground">
      <p>{line}</p>
      {request.status === "declined" && request.reason !== null && request.reason !== "" ? (
        <p className="whitespace-pre-wrap">{gt("Reason: {reason}", { reason: request.reason })}</p>
      ) : null}
      {request.status === "answered"
        ? request.questions.map((question) => (
            <p key={question.id} className="whitespace-pre-wrap">
              <span className="text-foreground">{question.question}</span>{" "}
              {(request.answers[question.id] ?? []).join(", ")}
            </p>
          ))
        : null}
    </div>
  );
}

function PendingActions({
  groupId,
  request,
  snapshot,
  nameOf,
}: {
  readonly groupId: LanGroupId;
  readonly request: LanGroupJobRequest;
  readonly snapshot: LanGroupSnapshot;
  readonly nameOf: (memberId: LanGroupMemberId) => string;
}) {
  const gt = useGT();
  const locale = useLocale();
  const [declining, setDeclining] = useState(false);
  const [reason, setReason] = useState("");
  const [drafts, setDrafts] = useState<Record<string, QuestionDraft>>({});
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const mine = canSettle(request, snapshot.me);
  const answers = answersOf(request.questions, drafts);
  // My own AI's request: my machine answers its thread itself; the group only relays others.
  const task = snapshot.tasks.find((entry) => entry.id === request.taskId);
  const myAi = task !== undefined && isMyAi(task, snapshot.me, snapshot.group.ownerMemberId);

  const send = async (
    decision: "approve" | "decline" | "answer",
    fields: Pick<Extract<LanGroupCommand, { type: "job-request.answer" }>, "reason" | "answers">,
  ) => {
    setSending(true);
    setFailure(null);
    try {
      const answer = { jobId: request.jobId, requestId: request.requestId, decision, ...fields };
      await (myAi
        ? getLanGroupClient().answerPersonalAi(answer)
        : sendLanGroupCommand(groupId, { type: "job-request.answer", ...answer }));
      setSent(true);
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error));
    } finally {
      setSending(false);
    }
  };

  if (!mine) {
    return (
      <p className="text-xs text-muted-foreground">
        {gt("Waiting for {names}", {
          names: new Intl.ListFormat(locale, { type: "disjunction" }).format(
            request.deciders.map(nameOf),
          ),
        })}
      </p>
    );
  }
  if (sent) {
    return (
      <p role="status" className="text-xs text-primary">
        {gt("Sent. The AI takes it in its thread.")}
      </p>
    );
  }
  return (
    <div className="flex flex-col gap-2.5">
      {request.kind === "question"
        ? request.questions.map((question) => (
            <QuestionField
              key={question.id}
              question={question}
              draft={drafts[question.id] ?? { picked: [], typed: "" }}
              onChange={(draft) => setDrafts({ ...drafts, [question.id]: draft })}
            />
          ))
        : null}
      {request.kind === "approval" && declining ? (
        <form
          className="flex flex-col gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            const text = reason.trim();
            void send("decline", { reason: text === "" ? null : text, answers: {} });
          }}
        >
          <label className="flex flex-col gap-1 text-xs text-muted-foreground">
            {gt("Why not (optional, the AI reads it)")}
            <Textarea
              autoFocus
              rows={2}
              maxLength={LAN_GROUP_RETURN_REASON_MAX_LENGTH}
              value={reason}
              onChange={(event) => setReason(event.target.value)}
            />
          </label>
          <div className="flex items-center gap-1.5">
            <Button type="submit" size="xs" variant="destructive-outline" disabled={sending}>
              <XIcon aria-hidden />
              {gt("Decline", { $context: "refuse what an AI asks to do" })}
            </Button>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={sending}
              onClick={() => setDeclining(false)}
            >
              {gt("Cancel")}
            </Button>
          </div>
        </form>
      ) : null}
      {request.kind === "approval" && !declining ? (
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            size="xs"
            disabled={sending}
            onClick={() => void send("approve", { reason: null, answers: {} })}
          >
            <CheckIcon aria-hidden />
            {gt("Approve", { $context: "let an AI do what it asks" })}
          </Button>
          <Button size="xs" variant="outline" disabled={sending} onClick={() => setDeclining(true)}>
            <XIcon aria-hidden />
            {gt("Decline…", { $context: "refuse what an AI asks, then give a reason" })}
          </Button>
        </div>
      ) : null}
      {request.kind === "question" ? (
        <div>
          <Button
            size="xs"
            disabled={sending || answers === null}
            onClick={() => answers !== null && void send("answer", { reason: null, answers })}
          >
            <CheckIcon aria-hidden />
            {gt("Send answer")}
          </Button>
        </div>
      ) : null}
      {failure !== null ? (
        <p role="alert" className="text-xs text-destructive-foreground">
          {failure}
        </p>
      ) : null}
    </div>
  );
}

function QuestionField({
  question,
  draft,
  onChange,
}: {
  readonly question: LanGroupJobQuestion;
  readonly draft: QuestionDraft;
  readonly onChange: (draft: QuestionDraft) => void;
}) {
  const gt = useGT();
  const toggle = (option: string) => {
    const picked = draft.picked.includes(option)
      ? draft.picked.filter((entry) => entry !== option)
      : question.multiSelect
        ? [...draft.picked, option]
        : [option];
    onChange({ picked, typed: question.multiSelect ? draft.typed : "" });
  };
  return (
    <fieldset className="flex min-w-0 flex-col gap-1.5">
      <legend className="mb-1 text-sm text-foreground">{question.question}</legend>
      {question.options.length > 0 ? (
        <div className="flex flex-wrap gap-1.5">
          {question.options.map((option) => (
            <button
              key={option}
              type="button"
              aria-pressed={draft.picked.includes(option)}
              onClick={() => toggle(option)}
              className={cn(
                "cursor-pointer rounded-full border border-border px-2.5 py-0.5 text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                draft.picked.includes(option) && "border-primary bg-primary/10 text-foreground",
              )}
            >
              {option}
            </button>
          ))}
        </div>
      ) : null}
      {question.allowCustom ? (
        <Input
          size="sm"
          value={draft.typed}
          aria-label={gt("Your answer to: {question}", { question: question.question })}
          placeholder={gt("Type an answer")}
          onChange={(event) =>
            onChange({
              picked: question.multiSelect ? draft.picked : [],
              typed: event.target.value,
            })
          }
        />
      ) : null}
    </fieldset>
  );
}
