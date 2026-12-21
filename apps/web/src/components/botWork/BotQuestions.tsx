import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { orderBotQuestionsForTimeline } from "@t3tools/client-runtime/state/bot-agents";
import {
  BOT_QUESTIONS_FILE,
  botAnswersTurnInput,
  botMessageSourceId,
  botQuestionAnswer,
  botQuestionAnswersSendingAtom,
  botQuestionDraftsAtom,
  botQuestionGroupsOf,
  botQuestionKey,
  botQuestionsByMessage,
  botQuestionsWaiting,
  findBotQuestionMessage,
  formatBotQuestionAnswers,
  withBotAnswersSent,
  withoutBotAnswersSent,
  type BotQuestion,
  type BotQuestionDraft,
  type BotQuestionDrafts,
} from "@t3tools/client-runtime/state/bot-work";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { revisionedQuery } from "@t3tools/client-runtime/state/revisionedQuery";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { part, plural, useGT, useMessages } from "gt-react";
import {
  CircleCheckIcon,
  CircleHelpIcon,
  CirclePauseIcon,
  CircleXIcon,
  MessageSquareTextIcon,
  SendIcon,
} from "lucide-react";
import { useId, useState, type ReactNode } from "react";

import { jumpToBotMessage } from "../../botMessageJump";
import { cn, newMessageId } from "../../lib/utils";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { botWorkspaceRootAtom } from "../../state/bot";
import {
  useQuietThreadShell,
  useThreadHistory,
  useTimelineVisibleTurnItems,
} from "../../state/entities";
import { projectEnvironment } from "../../state/projects";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { environmentThreadDetails, threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { revealThreadPopout } from "../../threadPopoutStore";
import { RelativeTimeLabel } from "../sidebar/SidebarThreadRow";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Radio, RadioGroup } from "../ui/radio-group";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { BotQuestionsUnderRowContext } from "./BotQuestionsUnderRow";

const NO_BOT_WORKSPACE_ROOT = Atom.make<string | null>(null);
const NO_QUESTIONS: ReadonlyArray<BotQuestion> = [];
const NO_QUESTIONS_BY_MESSAGE: ReadonlyMap<string, ReadonlyArray<BotQuestion>> = new Map();

/** The bot is the only writer of its folder's files, so they are read again when one of its runs ends. */
export function useBotFileRevision(botShell: EnvironmentThreadShell | null) {
  // A run that starts has no end yet, and keeps the last one. Reset when switching machines.
  const environmentId = botShell?.environmentId ?? null;
  const runEndedAt = botShell?.latestRun?.completedAt ?? null;
  const [revisionState, setRevisionState] = useState<{
    readonly environmentId: EnvironmentId | null;
    readonly revision: string | null;
  }>({ environmentId, revision: runEndedAt });
  if (revisionState.environmentId !== environmentId) {
    setRevisionState({ environmentId, revision: runEndedAt });
  } else if (runEndedAt !== null && runEndedAt !== revisionState.revision) {
    setRevisionState({ environmentId, revision: runEndedAt });
  }
  return revisionState.environmentId === environmentId ? revisionState.revision : runEndedAt;
}

/** A file in the bot folder of `environmentId`; nothing is read without one. */
export function useBotFolderFile(
  environmentId: EnvironmentId | null,
  relativePath: string,
  revision: string | null,
) {
  const workspaceRoot = useAtomValue(
    environmentId === null ? NO_BOT_WORKSPACE_ROOT : botWorkspaceRootAtom(environmentId),
  );
  return useEnvironmentQuery(
    environmentId === null || workspaceRoot === null
      ? null
      : revisionedQuery(
          projectEnvironment.readFile({
            environmentId,
            input: { cwd: workspaceRoot, relativePath, allowMissing: true },
          }),
          revision,
        ),
  );
}

/** The bot's question list. A null `botRef` reads nothing. */
function useBotQuestionGroups(botRef: ScopedThreadRef | null) {
  const revision = useBotFileRevision(useQuietThreadShell(botRef));
  const file = useBotFolderFile(botRef?.environmentId ?? null, BOT_QUESTIONS_FILE, revision);
  return { file, groups: file.data === null ? null : botQuestionGroupsOf(file.data) };
}

export function useBotQuestions(botRef: ScopedThreadRef) {
  const { file, groups } = useBotQuestionGroups(botRef);
  const drafts = useAtomValue(botQuestionDraftsAtom(botRef.environmentId));
  return { file, groups, waiting: botQuestionsWaiting(groups, drafts) };
}

/** The bot's questions, open and closed, by the turn item of the message each one shows under. */
export function useBotQuestionsByMessage(
  botRef: ScopedThreadRef | null,
): ReadonlyMap<string, ReadonlyArray<BotQuestion>> {
  const { groups } = useBotQuestionGroups(botRef);
  const rows = useTimelineVisibleTurnItems(botRef);
  const history = useThreadHistory(botRef);
  if (groups === null) return NO_QUESTIONS_BY_MESSAGE;
  return botQuestionsByMessage({
    questions: orderBotQuestionsForTimeline(groups),
    rows,
    history,
  });
}

/**
 * The owner's answers to the bot's open questions. Every view of them shares the picks, the
 * answers sent and a send in flight, so an answer reaches the bot once, whichever view sent it.
 */
export function useBotQuestionAnswers(input: {
  readonly botRef: ScopedThreadRef;
  readonly botShell: EnvironmentThreadShell | null;
  /** Every question the bot still waits on, so picks of questions shown elsewhere stay. */
  readonly pending: ReadonlyArray<BotQuestion>;
  /** The questions this view shows and sends, when it shows only some of `pending`. */
  readonly shown?: ReadonlyArray<BotQuestion>;
}) {
  const { botShell, pending } = input;
  const shown = input.shown ?? pending;
  const { environmentId } = input.botRef;
  const gt = useGT();
  const m = useMessages();
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const drafts = useAtomValue(botQuestionDraftsAtom(environmentId));
  const setDrafts = useAtomSet(botQuestionDraftsAtom(environmentId));
  const sending = useAtomValue(botQuestionAnswersSendingAtom(environmentId));
  const setSending = useAtomSet(botQuestionAnswersSendingAtom(environmentId));
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  const [failure, setFailure] = useState<string | null>(null);
  const isSent = (question: BotQuestion) =>
    drafts.get(botQuestionKey(question))?.sent !== undefined;
  const open = shown.filter((question) => !isSent(question));
  const answers = open.flatMap((question) => {
    const answer = botQuestionAnswer(question, drafts.get(botQuestionKey(question)));
    return answer === null ? [] : [{ question, answer }];
  });

  // Drafts of the questions the bot has closed go with the next change.
  const editDrafts = (edit: (current: BotQuestionDrafts) => BotQuestionDrafts) => {
    const pendingKeys = new Set(pending.map(botQuestionKey));
    setDrafts((current) => edit(new Map([...current].filter(([key]) => pendingKeys.has(key)))));
  };
  const unlock = (keys: ReadonlyArray<string>) =>
    setDrafts((current) => withoutBotAnswersSent(current, keys));
  const send = async () => {
    if (botShell === null || answers.length === 0) return;
    const batch = answers;
    // Locked before the request, so no view, not even one opened meanwhile, sends it twice.
    editDrafts((current) => withBotAnswersSent(current, batch));
    setSending(true);
    setFailure(null);
    const result = await startTurn({
      environmentId,
      input: botAnswersTurnInput({
        shell: botShell,
        messageId: newMessageId(),
        text: formatBotQuestionAnswers(batch),
      }),
    });
    setSending(false);
    if (result._tag === "Success") return;
    unlock(batch.map(({ question }) => botQuestionKey(question)));
    if (!isAtomCommandInterrupted(result)) {
      setFailure(
        thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Could not send the answers.`,
      );
    }
  };

  return {
    drafts,
    open,
    sent: shown.filter(isSent),
    count: answers.length,
    sending,
    failure,
    /** For every question's controls: a send in flight anywhere holds them all. */
    disabled: !canOperate || sending,
    canSend: canOperate && botShell !== null && answers.length > 0 && !sending,
    editDraft: (question: BotQuestion, change: BotQuestionDraft) =>
      editDrafts((current) => {
        const key = botQuestionKey(question);
        return new Map(current).set(key, { ...current.get(key), ...change });
      }),
    unlock,
    send,
  };
}

type BotQuestionAnswers = ReturnType<typeof useBotQuestionAnswers>;

interface QuestionMessageLink {
  readonly locating: boolean;
  readonly onShowMessage: () => void;
}

/** Links each question to the message it came from, which the bot's conversation scrolls to. */
export function useBotQuestionMessageLinks(botRef: ScopedThreadRef, beforeJump?: () => void) {
  const gt = useGT();
  const [locating, setLocating] = useState<string | null>(null);
  const showMessage = async (question: BotQuestion) => {
    const key = botQuestionKey(question);
    setLocating(key);
    const item = await findBotQuestionMessage({
      registry: appAtomRegistry,
      details: environmentThreadDetails,
      loadEarlier: threadEnvironment.loadEarlierHistory,
      thread: botRef,
      question,
    });
    setLocating((current) => (current === key ? null : current));
    if (item === null) {
      toastManager.add({
        type: "warning",
        title: gt`Could not find the message for this question`,
      });
      return;
    }
    beforeJump?.();
    revealThreadPopout(botRef);
    jumpToBotMessage({
      threadKey: scopedThreadKey(botRef),
      itemId: item.id,
      sourceId: botMessageSourceId(item),
    });
  };
  return (question: BotQuestion): QuestionMessageLink => ({
    locating: locating === botQuestionKey(question),
    onShowMessage: () => void showMessage(question),
  });
}

/**
 * The bot's questions under the message that asked them, answered there: the Questions tab's rows
 * over the same picks and sent answers. A card sends only its own questions, and a closed one stays,
 * answered, for as long as the bot's list keeps it.
 */
export function BotQuestionCard({
  botRef,
  questions,
  surface,
}: {
  readonly botRef: ScopedThreadRef;
  readonly questions: ReadonlyArray<BotQuestion>;
  /** Under a timeline row, as a bubble of the messages-only view, or on the floating bot's glass. */
  readonly surface: "timeline" | "pane" | "floating";
}) {
  const botShell = useQuietThreadShell(botRef);
  const { groups } = useBotQuestionGroups(botRef);
  const answers = useBotQuestionAnswers({
    botRef,
    botShell,
    pending: groups?.pending ?? NO_QUESTIONS,
    shown: questions.filter((question) => question.status === "pending"),
  });
  const compact = surface === "floating";
  const content = (
    <>
      <ul className="m-0 flex list-none flex-col divide-y divide-border/60 p-0">
        {questions.map((question) =>
          question.status === "pending" ? (
            <PendingQuestionRow
              key={botQuestionKey(question)}
              question={question}
              compact={compact}
              answers={answers}
            />
          ) : (
            <ClosedQuestionRow
              key={botQuestionKey(question)}
              question={question}
              compact={compact}
            />
          ),
        )}
      </ul>
      {answers.open.length === 0 ? null : (
        <div className="flex items-center gap-2 border-t border-border/60 px-2 pt-1">
          <span role="alert" className="min-w-0 flex-1 text-2xs text-destructive-foreground">
            {answers.failure}
          </span>
          <SendAnswersButton answers={answers} size={compact ? "xs" : "sm"} />
        </div>
      )}
    </>
  );
  if (surface === "timeline") {
    return (
      <div className="mb-4 flex min-w-0 flex-col rounded-xl border border-border/60 bg-card p-1">
        {content}
      </div>
    );
  }
  return (
    <div
      data-floating-glass-rect="bubble"
      data-floating-glass-radius="16"
      className="floating-bot-glass-island flex w-full max-w-[min(94%,calc(100%-1.5rem))] min-w-0 flex-col self-start rounded-2xl p-1"
    >
      {content}
    </div>
  );
}

/** Lets the timeline's rows show the bot's questions under the messages that asked them. */
export function BotQuestionsInTimeline({
  botRef,
  children,
}: {
  readonly botRef: ScopedThreadRef | null;
  readonly children: ReactNode;
}) {
  const byMessage = useBotQuestionsByMessage(botRef);
  const render =
    botRef === null
      ? null
      : (itemId: string) => {
          const questions = byMessage.get(itemId);
          return questions === undefined ? null : (
            <BotQuestionCard botRef={botRef} questions={questions} surface="timeline" />
          );
        };
  return <BotQuestionsUnderRowContext value={render}>{children}</BotQuestionsUnderRowContext>;
}

export function SendAnswersButton({
  answers,
  size,
  className,
}: {
  readonly answers: BotQuestionAnswers;
  readonly size: "xs" | "sm";
  readonly className?: string;
}) {
  const gt = useGT();
  const { count } = answers;
  return (
    <Button
      size={size}
      className={className}
      disabled={!answers.canSend}
      onClick={() => void answers.send()}
    >
      {answers.sending ? <Spinner size="xs" /> : <SendIcon />}
      {count === 0
        ? gt`Send answers`
        : gt`${plural(
            { count },
            {
              one: part`Send ${{ count }} answer`,
              other: part`Send ${{ count }} answers`,
            },
          )}`}
    </Button>
  );
}

/** Scrolls the bot's conversation to the message the question came from. */
function ShowMessageButton({ link }: { readonly link: QuestionMessageLink }) {
  const gt = useGT();
  const label = gt`Show in conversation`;
  return (
    <SharedTooltipTrigger
      label={label}
      side="left"
      render={
        <Button
          size="icon-xs"
          variant="ghost"
          className="-my-0.5 shrink-0"
          aria-label={label}
          disabled={link.locating}
          onClick={link.onShowMessage}
        />
      }
    >
      {link.locating ? <Spinner size="xs" tone="muted" /> : <MessageSquareTextIcon />}
    </SharedTooltipTrigger>
  );
}

/** The bot's number for a question, which its messages cite (`#12`). */
function QuestionText({ question }: { readonly question: BotQuestion }) {
  return (
    <>
      <span className="me-1.5 text-muted-foreground tabular-nums">#{botQuestionKey(question)}</span>
      {question.text}
    </>
  );
}

export function PendingQuestionRow({
  question,
  answers,
  compact = false,
  messageLink,
}: {
  readonly question: BotQuestion;
  readonly answers: BotQuestionAnswers;
  /** The floating bot's type size. */
  readonly compact?: boolean;
  readonly messageLink?: QuestionMessageLink;
}) {
  const gt = useGT();
  const textId = useId();
  const key = botQuestionKey(question);
  const draft = answers.drafts.get(key);
  const { disabled } = answers;
  const onChange = (change: BotQuestionDraft) => answers.editDraft(question, change);
  const custom = draft?.custom ?? "";
  const picked = custom.trim().length > 0 ? null : (draft?.choice ?? question.recommended);
  const state = draft?.sent !== undefined ? "sent" : draft?.skipped ? "skipped" : "open";
  const line = compact ? "h-4" : "h-5";
  return (
    <li className="flex list-none items-start gap-2 px-2 py-1.5">
      <span className={cn("flex shrink-0 items-center", line)}>
        {state === "sent" ? (
          <SendIcon aria-hidden className="size-3.5 text-info-foreground" />
        ) : state === "skipped" ? (
          <CirclePauseIcon aria-hidden className="size-3.5 text-muted-foreground/60" />
        ) : (
          <CircleHelpIcon aria-hidden className="size-3.5 text-warning-foreground" />
        )}
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="flex min-w-0 items-start gap-1">
          <span
            id={textId}
            className={cn(
              "min-w-0 flex-1 wrap-anywhere",
              compact ? "text-xs" : "text-sm",
              state === "open" ? "text-foreground" : "text-muted-foreground",
            )}
          >
            <QuestionText question={question} />
          </span>
          {messageLink === undefined ? null : <ShowMessageButton link={messageLink} />}
        </span>
        {question.reason === null ? null : (
          <span className="text-2xs text-muted-foreground wrap-anywhere">{question.reason}</span>
        )}
        {state === "sent" ? (
          <span className="flex items-start gap-1.5 text-2xs text-muted-foreground">
            <span className="min-w-0 flex-1 wrap-anywhere">
              {gt`Sent “${{ answer: draft?.sent }}”, waiting for the bot to record it`}
            </span>
            <Button
              size="xs"
              variant="ghost"
              disabled={disabled}
              onClick={() => answers.unlock([key])}
            >
              {gt`Answer again`}
            </Button>
          </span>
        ) : state === "skipped" ? (
          <span className="flex items-center gap-1.5 text-2xs text-muted-foreground">
            <span className="min-w-0 flex-1">{gt`Left out of the next send`}</span>
            <Button
              size="xs"
              variant="ghost"
              disabled={disabled}
              onClick={() => onChange({ skipped: false })}
            >
              {gt`Put back`}
            </Button>
          </span>
        ) : (
          <>
            <RadioGroup
              aria-labelledby={textId}
              disabled={disabled}
              value={picked}
              onValueChange={(value) => onChange({ choice: String(value), custom: "" })}
            >
              {question.options.map((option) => (
                <label
                  key={option}
                  className={cn(
                    "flex cursor-pointer items-start gap-2 text-foreground",
                    compact ? "text-xs" : "text-sm",
                  )}
                >
                  <span className={cn("flex shrink-0 items-center", line)}>
                    <Radio value={option} />
                  </span>
                  <span className="min-w-0 flex-1 wrap-anywhere">{option}</span>
                  {option === question.recommended ? (
                    <span
                      className={cn(
                        "shrink-0 text-2xs text-info-foreground",
                        compact ? "leading-4" : "leading-5",
                      )}
                    >
                      {gt({ context: "the answer the bot suggests" })`Recommended`}
                    </span>
                  ) : null}
                </label>
              ))}
            </RadioGroup>
            <Input
              size={compact ? "compact" : "sm"}
              value={custom}
              disabled={disabled}
              placeholder={gt`Your own answer`}
              aria-label={gt`Your own answer`}
              onChange={(event) => onChange({ custom: event.currentTarget.value })}
            />
            <span className="flex items-center gap-1.5">
              <span className="min-w-0 flex-1 text-2xs text-muted-foreground tabular-nums">
                <RelativeTimeLabel timestamp={question.askedAt} />
              </span>
              <Button
                size="xs"
                variant="ghost"
                disabled={disabled}
                onClick={() => onChange({ skipped: true })}
              >
                {gt`Answer later`}
              </Button>
            </span>
          </>
        )}
      </div>
    </li>
  );
}

export function ClosedQuestionRow({
  question,
  compact = false,
  messageLink,
}: {
  readonly question: BotQuestion;
  /** The floating bot's type size. */
  readonly compact?: boolean;
  readonly messageLink?: QuestionMessageLink;
}) {
  const gt = useGT();
  const cancelled = question.status === "cancelled";
  const Icon = cancelled ? CircleXIcon : CircleCheckIcon;
  return (
    <li className="flex list-none items-start gap-2 px-2 py-1.5">
      <span className={cn("flex shrink-0 items-center", compact ? "h-4" : "h-5")}>
        <Icon aria-hidden className="size-3.5 text-muted-foreground/60" />
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="flex min-w-0 items-start gap-1">
          <span
            className={cn(
              "min-w-0 flex-1 text-muted-foreground wrap-anywhere",
              compact ? "text-xs" : "text-sm",
              cancelled && "line-through",
            )}
          >
            <QuestionText question={question} />
          </span>
          {messageLink === undefined ? null : <ShowMessageButton link={messageLink} />}
        </span>
        <span className="flex min-w-0 items-start gap-1.5 text-2xs text-muted-foreground">
          <span className="min-w-0 flex-1 wrap-anywhere">
            {cancelled
              ? question.closeReason === null
                ? gt`Cancelled`
                : gt`Cancelled: ${{ reason: question.closeReason }}`
              : question.answer === null
                ? gt`Answered`
                : gt`Answer: ${{ answer: question.answer }}`}
          </span>
          <span className="shrink-0 tabular-nums">
            <RelativeTimeLabel timestamp={question.resolvedAt ?? question.askedAt} />
          </span>
        </span>
      </span>
    </li>
  );
}
