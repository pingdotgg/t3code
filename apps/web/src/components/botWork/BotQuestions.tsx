import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  BOT_QUESTIONS_FILE,
  botAnswersTurnInput,
  botMessageSourceId,
  botQuestionAnswer,
  botQuestionAnswersSendingAtom,
  botQuestionDraftsAtom,
  botQuestionGroupsOf,
  botQuestionKey,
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
import { useId, useState } from "react";

import { jumpToBotMessage } from "../../botMessageJump";
import { cn, newMessageId } from "../../lib/utils";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { botWorkspaceRootAtom } from "../../state/bot";
import { useQuietThreadShell } from "../../state/entities";
import { projectEnvironment } from "../../state/projects";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { environmentThreadDetails, threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { revealThreadPopout } from "../../threadPopoutStore";
import { RelativeTimeLabel } from "../sidebar/SidebarThreadRow";
import { Button } from "../ui/button";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { Input } from "../ui/input";
import { Radio, RadioGroup } from "../ui/radio-group";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";

const NO_BOT_WORKSPACE_ROOT = Atom.make<string | null>(null);
const NO_QUESTIONS: ReadonlyArray<BotQuestion> = [];

/** The bot is the only writer of its folder's files, so they are read again when one of its runs ends. */
export function useBotFileRevision(botShell: EnvironmentThreadShell | null) {
  // A run that starts has no end yet, and keeps the last one.
  const runEndedAt = botShell?.latestRun?.completedAt ?? null;
  const [revision, setRevision] = useState(runEndedAt);
  if (runEndedAt !== null && runEndedAt !== revision) setRevision(runEndedAt);
  return revision;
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

/** Whether the bot's conversation shows question cards: while it has questions it has not closed. */
export function useBotQuestionCardsShown(botRef: ScopedThreadRef | null): boolean {
  return (useBotQuestionGroups(botRef).groups?.pending.length ?? 0) > 0;
}

/**
 * The owner's answers to the bot's open questions. Every view of them shares the picks, the
 * answers sent and a send in flight, so an answer reaches the bot once, whichever view sent it.
 */
export function useBotQuestionAnswers(input: {
  readonly botRef: ScopedThreadRef;
  readonly botShell: EnvironmentThreadShell | null;
  readonly pending: ReadonlyArray<BotQuestion>;
}) {
  const { botShell, pending } = input;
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
  const open = pending.filter((question) => !isSent(question));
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
    sent: pending.filter(isSent),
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
 * The bot's open questions in its conversation, above the composer. They are the questions tab's
 * rows over the same answers, so answering here or there is one answer. A question leaves once
 * the bot's list closes it; the tab keeps it under its closed questions.
 */
export function BotQuestionCards({
  botRef,
  floating = false,
}: {
  readonly botRef: ScopedThreadRef;
  /** In the floating bot's dock: its type size, on a glass island, and no link to the message, since its feed takes no jump. */
  readonly floating?: boolean;
}) {
  const gt = useGT();
  const botShell = useQuietThreadShell(botRef);
  const { groups } = useBotQuestionGroups(botRef);
  const answers = useBotQuestionAnswers({
    botRef,
    botShell,
    pending: groups?.pending ?? NO_QUESTIONS,
  });
  const messageLinkOf = useBotQuestionMessageLinks(botRef);
  // The floating bot's dock opens folded, so its conversation keeps the panel's room.
  const [expanded, setExpanded] = useState(!floating);
  const questions = [...answers.open, ...answers.sent];
  if (questions.length === 0) return null;
  const waiting = answers.open.length > 0;
  const title = waiting ? gt`Waiting for your answer` : gt`Sent to the bot`;
  const header = (
    <CollapsibleSectionHeader
      expanded={expanded}
      variant="panel"
      accessory={
        <span className="shrink-0 text-2xs tabular-nums">
          {waiting ? answers.open.length : answers.sent.length}
        </span>
      }
      onClick={() => setExpanded(!expanded)}
    >
      {title}
    </CollapsibleSectionHeader>
  );
  const rows = (
    <ul
      className={cn(
        "m-0 flex min-h-0 list-none flex-col divide-y divide-border/60 p-0",
        floating && "overflow-y-auto overscroll-contain",
      )}
    >
      {questions.map((question) => (
        <PendingQuestionRow
          key={botQuestionKey(question)}
          question={question}
          compact={floating}
          {...(floating ? {} : { messageLink: messageLinkOf(question) })}
          answers={answers}
        />
      ))}
    </ul>
  );
  const footer =
    answers.open.length === 0 ? null : (
      <div
        className={cn(
          "flex shrink-0 items-center gap-2 border-t border-border/60 px-2 pt-1",
          // The messages-only view scrolls its footer, the cards with it, so the send stays in view.
          !floating &&
            "in-data-[slot=bot-clean-feed]:sticky in-data-[slot=bot-clean-feed]:bottom-0 in-data-[slot=bot-clean-feed]:bg-card in-data-[slot=bot-clean-feed]:pb-1",
        )}
      >
        <span role="alert" className="min-w-0 flex-1 text-2xs text-destructive-foreground">
          {answers.failure}
        </span>
        <SendAnswersButton answers={answers} size={floating ? "xs" : "sm"} />
      </div>
    );
  if (floating) {
    return (
      <section
        aria-label={title}
        data-floating-glass-rect="pending"
        data-floating-glass-radius="12"
        // A short panel takes its room from the questions before the composer.
        className="floating-bot-glass-island floating-bot-pending-card pointer-events-auto flex max-h-56 min-h-0 shrink-[999] flex-col rounded-xl p-1 text-2xs"
      >
        {header}
        {expanded ? rows : null}
        {expanded ? footer : null}
      </section>
    );
  }
  return (
    <section aria-label={title} className="chat-content-lane my-1.5">
      <div className="flex min-w-0 flex-col rounded-xl border border-border/60 bg-card p-1">
        {header}
        {expanded ? rows : null}
        {expanded ? footer : null}
      </div>
    </section>
  );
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
  messageLink,
}: {
  readonly question: BotQuestion;
  readonly messageLink: QuestionMessageLink;
}) {
  const gt = useGT();
  const cancelled = question.status === "cancelled";
  const Icon = cancelled ? CircleXIcon : CircleCheckIcon;
  return (
    <li className="flex list-none items-start gap-2 px-2 py-1.5">
      <span className="flex h-5 shrink-0 items-center">
        <Icon aria-hidden className="size-3.5 text-muted-foreground/60" />
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="flex min-w-0 items-start gap-1">
          <span
            className={cn(
              "min-w-0 flex-1 text-sm text-muted-foreground wrap-anywhere",
              cancelled && "line-through",
            )}
          >
            <QuestionText question={question} />
          </span>
          <ShowMessageButton link={messageLink} />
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
