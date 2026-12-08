import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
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
  userInputDraftKey,
} from "@t3tools/client-runtime/state/thread-requests";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ForkBotQueueEntry,
  type ForkBotQuestion,
  type OrchestrationV2UserInputQuestion,
  ThreadId,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { ChevronRightIcon, CornerDownRightIcon } from "lucide-react";
import { useState } from "react";

import { isElectron } from "~/env";
import { m } from "../i18n/messages";
import { usePendingUserInputAnswers } from "../questionAttachments";
import { useThreadShell } from "../state/entities";
import { useEnvironmentScope } from "../state/session";
import { useForkBot, useForkBotQuestions } from "../state/forkBots";
import { threadEnvironment } from "../state/threads";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { buildThreadRouteParams } from "../threadRoutes";
import { cn, newMessageId } from "../lib/utils";
import ChatMarkdown from "./ChatMarkdown";
import { OptionRadio } from "./chat/ComposerPendingUserInputPanel";
import {
  buildForkBotCards,
  type ForkBotCard,
  forkBotItemAnswer,
  forkBotItemKey,
  forkBotRequestKey,
  markForkBotItemAnswered,
  markForkBotQuestionAnswered,
  recommendedFirst,
  useForkBotQuestionsSession,
} from "./ForkBotQuestions.logic";
import { ForkBotIcon } from "./Sidebar.forkBots";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { CheckboxMark } from "./ui/checkbox";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "./ui/collapsible";
import { ScrollArea } from "./ui/scroll-area";
import { SidebarInset } from "./ui/sidebar";
import { Spinner } from "./ui/spinner";
import { Textarea } from "./ui/textarea";
import { WorkspacePageContainer } from "./WorkspacePageContainer";
import { WorkspacePageHeader } from "./WorkspacePageHeader";

const NO_DRAFTS: Record<string, PendingUserInputDraftAnswer> = {};

type Card = ForkBotCard<
  ForkBotQuestion & { readonly environmentId: EnvironmentId },
  ForkBotQueueEntry & { readonly environmentId: EnvironmentId }
>;
type QuestionCard = Extract<Card, { readonly kind: "picker" }>;
type ItemCard = Extract<Card, { readonly kind: "item" }>;

/** Fork: one place to answer every bot's open pickers, which stream in while it is open. */
export function ForkBotQuestionsPage() {
  const gt = useGT();
  const { pending, questions, items, sidebarOrder } = useForkBotQuestions();
  const { answeredBots, answeredRequests, answeredItems } = useForkBotQuestionsSession();
  const cards = buildForkBotCards(
    questions.filter((question) => !answeredRequests.has(forkBotRequestKey(question))),
    items,
    { sidebarOrder, answeredBots, answeredItems },
  );
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        <WorkspacePageHeader electron={isElectron} className="border-b">
          <h1 className="min-w-0 flex-1 truncate text-sm font-medium">{gt`Bot questions`}</h1>
          {cards.length > 0 ? (
            <span className="text-xs text-muted-foreground tabular-nums">{cards.length}</span>
          ) : null}
        </WorkspacePageHeader>
        <ScrollArea className="min-h-0 flex-1" observeContent>
          <WorkspacePageContainer className="gap-4 px-3 sm:px-6">
            {cards.length === 0 ? (
              <p className="flex items-center gap-2 text-sm text-muted-foreground">
                {pending ? <Spinner size="xs" /> : null}
                {pending
                  ? gt`Loading bot questions…`
                  : gt`No bot is waiting on an answer. New questions appear here as bots ask them.`}
              </p>
            ) : (
              cards.map((card) =>
                card.kind === "picker" ? (
                  <ForkBotQuestionCard key={forkBotRequestKey(card)} card={card} />
                ) : (
                  <ForkBotItemCard key={forkBotItemKey(card)} card={card} />
                ),
              )
            )}
          </WorkspacePageContainer>
        </ScrollArea>
      </div>
    </SidebarInset>
  );
}

function ForkBotQuestionCard(props: { readonly card: QuestionCard }) {
  const { card } = props;
  const gt = useGT();
  const threadRef = scopeThreadRef(card.environmentId, card.threadId);
  const draftKey = userInputDraftKey(card.environmentId, card.threadId, card.requestId);
  const stored = usePendingUserInputAnswers((state) => state[draftKey] ?? NO_DRAFTS);
  const drafts = seedUserInputDraftAnswers(card.questions, stored);
  const answers = buildPendingUserInputAnswers(card.questions, drafts);
  const canOperate = useEnvironmentScope(card.environmentId, AuthOrchestrationOperateScope);
  const respond = useOrchestrationCommand(threadEnvironment.respondToUserInput, {
    reportFailure: false,
  });
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const answerable = card.responseCapability !== "not_resumable" && canOperate;

  const setDraft = (questionId: string, next: PendingUserInputDraftAnswer) =>
    usePendingUserInputAnswers.setState((state) => ({
      ...state,
      [draftKey]: { ...state[draftKey], [questionId]: next },
    }));

  const submit = async () => {
    if (answers === null || submitting) return;
    setSubmitting(true);
    setError(null);
    const result = await respond({
      environmentId: card.environmentId,
      input: { threadId: card.threadId, requestId: card.requestId, answers },
    });
    setSubmitting(false);
    if (result._tag === "Success") {
      markForkBotQuestionAnswered(card);
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      setError(
        thrownErrorMessage(squashAtomCommandFailure(result), m) ??
          gt`Failed to submit the answers.`,
      );
    }
  };

  return (
    <article
      data-testid="fork-bot-question-card"
      className="flex flex-col gap-3 rounded-xl border bg-card p-3 sm:p-4"
    >
      <CardHeader card={card} />
      {card.context.length > 0 ? (
        <Collapsible>
          <CollapsibleTrigger className="group flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
            <ChevronRightIcon className="size-3.5 transition-transform group-data-panel-open:rotate-90" />
            {card.context.length > 1
              ? gt`What the bot said before asking (${{ count: card.context.length }} messages)`
              : gt`What the bot said before asking`}
          </CollapsibleTrigger>
          <CollapsiblePanel>
            <div className="mt-2 flex flex-col divide-y rounded-lg bg-muted/40">
              {card.context.map((text) => (
                <ChatMarkdown
                  key={text}
                  text={text}
                  cwd={undefined}
                  threadRef={threadRef}
                  className="p-3 text-sm wrap-anywhere"
                />
              ))}
            </div>
          </CollapsiblePanel>
        </Collapsible>
      ) : null}
      {card.questions.map((question) => (
        <QuestionBlock
          key={question.id}
          question={question}
          draft={drafts[question.id]}
          disabled={!answerable || submitting}
          threadRef={threadRef}
          onChange={(next) => setDraft(question.id, next)}
        />
      ))}
      <footer className="flex flex-wrap items-center justify-end gap-2">
        {error === null ? null : (
          <p className="me-auto text-xs text-destructive-foreground">{error}</p>
        )}
        {card.responseCapability === "not_resumable" ? (
          <p className="me-auto text-xs text-muted-foreground">
            {gt`This question can no longer be answered here. Open the thread.`}
          </p>
        ) : null}
        <Button
          size="sm"
          disabled={!answerable || answers === null || submitting}
          onClick={() => void submit()}
        >
          {submitting ? <Spinner size="xs" /> : null}
          {card.questions.length > 1 ? gt`Submit answers` : gt`Submit answer`}
        </Button>
      </footer>
    </article>
  );
}

function CardHeader(props: { readonly card: Card }) {
  const { card } = props;
  const gt = useGT();
  const bot = useForkBot(card.environmentId, card.botId);
  return (
    <>
      <header className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <ForkBotIcon bot={bot} className="size-4" />
        <span className="min-w-0 truncate text-sm font-medium">{bot?.name ?? card.botId}</span>
        {card.due === null ? null : (
          <Badge variant="warning" size="sm">
            {gt`Due ${{ date: new Date(card.due).toLocaleDateString(undefined, { month: "short", day: "numeric" }) }}`}
          </Badge>
        )}
        <Link
          to="/$environmentId/$threadId"
          params={buildThreadRouteParams(
            scopeThreadRef(card.environmentId, ThreadId.make(card.threadId)),
          )}
          className="ms-auto shrink-0 text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
        >
          {gt`Open thread`}
        </Link>
      </header>
      {card.followUpTo === null ? null : (
        <p
          data-testid="fork-bot-question-follow-up"
          className="flex items-center gap-1.5 text-xs text-muted-foreground"
        >
          <CornerDownRightIcon className="size-3.5 shrink-0" />
          <span className="min-w-0 truncate">
            {card.followUpTo
              ? gt`Follow-up to “${{ header: card.followUpTo }}”`
              : gt`Follow-up to your answer`}
          </span>
        </p>
      )}
    </>
  );
}

/** A decision the bot logged in its report but has not asked with a picker: answered in words. */
function ForkBotItemCard(props: { readonly card: ItemCard }) {
  const { card } = props;
  const gt = useGT();
  const threadRef = scopeThreadRef(card.environmentId, ThreadId.make(card.threadId));
  const thread = useThreadShell(threadRef);
  const canOperate = useEnvironmentScope(card.environmentId, AuthOrchestrationOperateScope);
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  const [answer, setAnswer] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    if (answer.trim() === "" || submitting || thread === null) return;
    setSubmitting(true);
    setError(null);
    const result = await startTurn({
      environmentId: card.environmentId,
      input: {
        threadId: thread.id,
        message: {
          messageId: newMessageId(),
          role: "user",
          text: forkBotItemAnswer(card.item.id, answer),
          attachments: [],
        },
        runtimeMode: thread.runtimeMode,
        interactionMode: thread.interactionMode,
        dispatchMode: "auto",
      },
    });
    setSubmitting(false);
    if (result._tag === "Success") {
      markForkBotItemAnswered(card);
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      setError(
        thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Failed to send the answer.`,
      );
    }
  };

  return (
    <article
      data-testid="fork-bot-item-card"
      className="flex flex-col gap-3 rounded-xl border bg-card p-3 sm:p-4"
    >
      <CardHeader card={card} />
      <fieldset
        className="flex min-w-0 flex-col gap-1.5 border-t pt-3"
        disabled={!canOperate || submitting}
      >
        <Badge variant="outline" size="sm" className="self-start">
          {card.item.id}
        </Badge>
        <p className="text-sm text-foreground/85 wrap-anywhere">{card.item.summary}</p>
        <Textarea
          aria-label={gt`Answer for ${{ id: card.item.id }}`}
          placeholder={gt`Your answer`}
          value={answer}
          onChange={(event) => setAnswer(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) void submit();
          }}
          rows={2}
        />
      </fieldset>
      <footer className="flex flex-wrap items-center justify-end gap-2">
        {error === null ? null : (
          <p className="me-auto text-xs text-destructive-foreground">{error}</p>
        )}
        <Button
          size="sm"
          disabled={!canOperate || answer.trim() === "" || submitting || thread === null}
          onClick={() => void submit()}
        >
          {submitting ? <Spinner size="xs" /> : null}
          {gt`Send answer`}
        </Button>
      </footer>
    </article>
  );
}

function QuestionBlock(props: {
  readonly question: OrchestrationV2UserInputQuestion;
  readonly draft: PendingUserInputDraftAnswer | undefined;
  readonly disabled: boolean;
  readonly threadRef: ReturnType<typeof scopeThreadRef>;
  readonly onChange: (next: PendingUserInputDraftAnswer) => void;
}) {
  const { question, draft, disabled } = props;
  const gt = useGT();
  return (
    <fieldset className="flex min-w-0 flex-col gap-1.5 border-t pt-3" disabled={disabled}>
      <Badge variant="outline" size="sm" className="self-start">
        {question.header}
      </Badge>
      <ChatMarkdown
        text={question.question}
        cwd={undefined}
        threadRef={props.threadRef}
        lineBreaks
        className="text-sm text-foreground/85 wrap-anywhere"
      />
      <div className="-mx-1.5 flex flex-col">
        {recommendedFirst(question.options).map((option) => {
          const value = option.value ?? option.label;
          const selected = isPendingUserInputOptionSelected(question, draft, value);
          return (
            <button
              key={value}
              type="button"
              aria-pressed={selected}
              onClick={() =>
                props.onChange(togglePendingUserInputOptionSelection(question, draft, value))
              }
              className={cn(
                "flex w-full items-start gap-2.5 rounded-md px-1.5 py-2 text-start outline-none transition-colors focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-primary/25 disabled:cursor-not-allowed disabled:opacity-50",
                selected ? "text-foreground" : "text-foreground/70 hover:bg-muted/30",
              )}
            >
              <span className="pointer-events-none flex h-5 shrink-0 items-center">
                {question.multiSelect ? (
                  <CheckboxMark checked={selected} variant="contrast" />
                ) : (
                  <OptionRadio checked={selected} />
                )}
              </span>
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="text-sm font-medium wrap-anywhere">{option.label}</span>
                {option.description !== option.label ? (
                  <span className="text-2xs text-secondary-label wrap-anywhere">
                    {option.description}
                  </span>
                ) : null}
              </span>
            </button>
          );
        })}
      </div>
      {question.allowCustomAnswer === false ? null : (
        <Textarea
          aria-label={gt`Other answer for ${{ header: question.header }}`}
          placeholder={gt`Other: answer in your own words`}
          value={draft?.customAnswer ?? ""}
          onChange={(event) =>
            props.onChange(setPendingUserInputCustomAnswer(question, draft, event.target.value))
          }
          rows={1}
        />
      )}
    </fieldset>
  );
}
