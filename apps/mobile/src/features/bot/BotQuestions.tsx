import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { orderBotQuestionsForTimeline } from "@t3tools/client-runtime/state/bot-agents";
import {
  BOT_QUESTIONS_FILE,
  botAnswersTurnInput,
  botQuestionAnswer,
  botQuestionAnswersSendingAtom,
  botQuestionDraftsAtom,
  botQuestionGroupsOf,
  botQuestionKey,
  botQuestionsByMessage,
  botQuestionsWaiting,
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
  EMPTY_ENVIRONMENT_THREAD_STATE,
  type EnvironmentThreadState,
} from "@t3tools/client-runtime/state/threads";
import {
  AuthOrchestrationOperateScope,
  MessageId,
  type EnvironmentId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { part, plural, useGT, useMessages } from "gt-react-native";
import { useMemo, useState, type ReactNode } from "react";
import { Keyboard, Pressable, View } from "react-native";

import { RelativeTime } from "../../components/RelativeTime";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { cn } from "../../lib/cn";
import { uuidv4 } from "../../lib/uuid";
import { appAtomRegistry } from "../../state/atom-registry";
import { useEnvironmentServerConfig, useQuietThreadShell } from "../../state/entities";
import { projectEnvironment } from "../../state/projects";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { environmentThreadDetails, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useTimelineVisibleTurnItems } from "../../state/use-thread-detail";
import { BotQuestionsUnderRowContext } from "./BotQuestionsUnderRow";

const NO_QUESTIONS: ReadonlyArray<BotQuestion> = [];
const NO_QUESTIONS_BY_MESSAGE: ReadonlyMap<string, ReadonlyArray<BotQuestion>> = new Map();
const EMPTY_THREAD_HISTORY_ATOM = Atom.make<EnvironmentThreadState["history"]>(
  EMPTY_ENVIRONMENT_THREAD_STATE.history,
).pipe(Atom.withLabel("mobile-bot-questions-history:empty"));

const QUESTION_ICON = {
  open: ["questionmark.circle.fill", "accent-adaptive-amber-700-300"],
  sent: ["clock", "accent-adaptive-sky-600-400"],
  skipped: ["circle", "accent-icon-subtle"],
} as const;

/** The bot is the only writer of its folder's files, so they are read again when one of its runs ends. */
export function useBotFolderFile(
  environmentId: EnvironmentId | null,
  botShell: EnvironmentThreadShell | null,
  relativePath: string,
) {
  const botFolder = useEnvironmentServerConfig(environmentId)?.bot?.workspaceRoot ?? null;
  // A run that starts has no end yet, and keeps the last one.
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
  const revision =
    revisionState.environmentId === environmentId ? revisionState.revision : runEndedAt;
  return useEnvironmentQuery(
    environmentId === null || botFolder === null
      ? null
      : revisionedQuery(
          projectEnvironment.readFile({
            environmentId,
            input: { cwd: botFolder, relativePath, allowMissing: true },
          }),
          revision,
        ),
  );
}

/** The bot's questions, and how many still wait on the owner here. */
export function useBotQuestions(
  environmentId: EnvironmentId,
  botShell: EnvironmentThreadShell | null,
) {
  const file = useBotFolderFile(environmentId, botShell, BOT_QUESTIONS_FILE);
  const drafts = useAtomValue(botQuestionDraftsAtom(environmentId));
  const groups = file.data === null ? null : botQuestionGroupsOf(file.data);
  return { file, groups, drafts, waiting: botQuestionsWaiting(groups, drafts) };
}

/** The bot's questions, open and closed, by the turn item of the message each one shows under. */
export function useBotQuestionsByMessage(
  botRef: ScopedThreadRef | null,
): ReadonlyMap<string, ReadonlyArray<BotQuestion>> {
  const botShell = useQuietThreadShell(botRef);
  const file = useBotFolderFile(botRef?.environmentId ?? null, botShell, BOT_QUESTIONS_FILE);
  const rows = useTimelineVisibleTurnItems(botRef);
  const history = useAtomValue(
    botRef === null ? EMPTY_THREAD_HISTORY_ATOM : environmentThreadDetails.historyAtom(botRef),
  );
  const fileData = file.data;
  return useMemo(() => {
    const groups = fileData === null ? null : botQuestionGroupsOf(fileData);
    if (groups === null) return NO_QUESTIONS_BY_MESSAGE;
    return botQuestionsByMessage({
      questions: orderBotQuestionsForTimeline(groups),
      rows,
      history,
    });
  }, [fileData, rows, history]);
}

/**
 * The owner's answers to the bot's open questions. Every view of them shares the picks, the
 * answers sent, and a send in flight, so an answer reaches the bot once, whichever view sent it.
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
  const messages = useMessages();
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const drafts = useAtomValue(botQuestionDraftsAtom(environmentId));
  const setDrafts = useAtomSet(botQuestionDraftsAtom(environmentId));
  const sendingAtom = botQuestionAnswersSendingAtom(environmentId);
  const sending = useAtomValue(sendingAtom);
  const setSending = useAtomSet(sendingAtom);
  const startTurn = useAtomCommand(threadEnvironment.startTurn, { reportFailure: false });
  const [sendingHere, setSendingHere] = useState(false);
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
    if (
      !canOperate ||
      botShell === null ||
      answers.length === 0 ||
      appAtomRegistry.get(sendingAtom)
    ) {
      return;
    }
    Keyboard.dismiss();
    const batch = answers;
    // Locked before the request, so no view, not even one opened meanwhile, sends it twice.
    editDrafts((current) => withBotAnswersSent(current, batch));
    setSending(true);
    setSendingHere(true);
    setFailure(null);
    const result = await startTurn({
      environmentId,
      input: botAnswersTurnInput({
        shell: botShell,
        messageId: MessageId.make(uuidv4()),
        text: formatBotQuestionAnswers(batch),
      }),
    }).finally(() => {
      setSending(false);
      setSendingHere(false);
    });
    if (result._tag === "Success") return;
    unlock(batch.map(({ question }) => botQuestionKey(question)));
    if (!isAtomCommandInterrupted(result)) {
      setFailure(
        errorDisplayMessage(squashAtomCommandFailure(result), messages) ??
          gt`Could not send the answers.`,
      );
    }
  };

  return {
    drafts,
    open,
    sent: shown.filter(isSent),
    count: answers.length,
    sending,
    sendingHere,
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

export type BotQuestionAnswers = ReturnType<typeof useBotQuestionAnswers>;

export interface BotQuestionMessageLink {
  readonly locating: boolean;
  readonly missing: boolean;
  readonly onShowMessage: () => void;
}

/**
 * The bot's questions under the message that asked them, answered there: the Questions tab's rows
 * over the same picks and sent answers. A card sends only its own questions, and a closed one stays,
 * answered or cancelled, for as long as the bot's list keeps it.
 */
export function BotQuestionCard(props: {
  readonly botRef: ScopedThreadRef;
  readonly questions: ReadonlyArray<BotQuestion>;
}) {
  const { botRef, questions } = props;
  const botShell = useQuietThreadShell(botRef);
  const file = useBotFolderFile(botRef.environmentId, botShell, BOT_QUESTIONS_FILE);
  const groups = file.data === null ? null : botQuestionGroupsOf(file.data);
  const answers = useBotQuestionAnswers({
    botRef,
    botShell,
    pending: groups?.pending ?? NO_QUESTIONS,
    shown: questions.filter((question) => question.status === "pending"),
  });

  return (
    <View className="mb-4 rounded-[20px] border border-border bg-card-alt">
      {questions.map((question, index) => (
        <View
          key={botQuestionKey(question)}
          className={cn("px-3.5", index > 0 && "border-t border-border-subtle")}
        >
          {question.status === "pending" ? (
            <PendingBotQuestionRow question={question} answers={answers} inline />
          ) : (
            <ClosedBotQuestionRow question={question} inline />
          )}
        </View>
      ))}
      {answers.open.length === 0 ? null : (
        <View className="gap-2 border-t border-border-subtle px-3.5 py-3">
          {answers.failure === null ? null : (
            <Text textRole="label" className="text-danger-foreground">
              {answers.failure}
            </Text>
          )}
          <SendBotAnswersButton answers={answers} />
        </View>
      )}
    </View>
  );
}

/** Lets the bot's feed rows show the bot's questions under the messages that asked them. */
export function BotQuestionsInTimeline(props: {
  readonly botRef: ScopedThreadRef | null;
  readonly children: ReactNode;
}) {
  const environmentId = props.botRef?.environmentId ?? null;
  const threadId = props.botRef?.threadId ?? null;
  const stableBotRef = useMemo(
    () =>
      environmentId !== null && threadId !== null ? scopeThreadRef(environmentId, threadId) : null,
    [environmentId, threadId],
  );
  const byMessage = useBotQuestionsByMessage(stableBotRef);
  const render = useMemo(
    () =>
      stableBotRef === null || byMessage.size === 0
        ? null
        : (itemId: string) => {
            const questions = byMessage.get(itemId);
            return questions === undefined ? null : (
              <BotQuestionCard key={itemId} botRef={stableBotRef} questions={questions} />
            );
          },
    [stableBotRef, byMessage],
  );
  return <BotQuestionsUnderRowContext value={render}>{props.children}</BotQuestionsUnderRowContext>;
}

export function SendBotAnswersButton(props: { readonly answers: BotQuestionAnswers }) {
  const { answers } = props;
  const gt = useGT();
  const { count } = answers;
  return (
    <Button
      tone="primary"
      fullWidth
      loading={answers.sendingHere}
      disabled={!answers.canSend && !answers.sendingHere}
      label={
        count === 0
          ? gt`Send answers`
          : gt`${plural(
              { count },
              {
                one: part`Send ${{ count }} answer`,
                other: part`Send ${{ count }} answers`,
              },
            )}`
      }
      onPress={() => void answers.send()}
    />
  );
}

/** The bot's number for a question, which its messages cite (`#12`). */
function QuestionText(props: {
  readonly question: BotQuestion;
  readonly className?: string;
  readonly cancelled?: boolean;
  readonly numberOfLines?: number;
}) {
  return (
    <Text
      numberOfLines={props.numberOfLines}
      className={cn(props.className, props.cancelled && "line-through")}
    >
      <Text className={cn("tabular-nums text-foreground-muted", props.cancelled && "line-through")}>
        {`#${botQuestionKey(props.question)} `}
      </Text>
      {props.question.text}
    </Text>
  );
}

export function PendingBotQuestionRow(props: {
  readonly question: BotQuestion;
  readonly answers: BotQuestionAnswers;
  readonly inline?: boolean;
  readonly messageLink?: BotQuestionMessageLink;
}) {
  const { question, answers } = props;
  const gt = useGT();
  const key = botQuestionKey(question);
  const draft = answers.drafts.get(key);
  const { disabled } = answers;
  const onChange = (change: BotQuestionDraft) => answers.editDraft(question, change);
  const custom = draft?.custom ?? "";
  const picked = custom.trim().length > 0 ? null : (draft?.choice ?? question.recommended);
  const state = draft?.sent !== undefined ? "sent" : draft?.skipped ? "skipped" : "open";
  const [icon, tint] = QUESTION_ICON[state];

  return (
    <View className="flex-row gap-3 py-3">
      <View className="h-5 justify-center">
        <SymbolView name={icon} size={16} tintColorClassName={tint} />
      </View>
      <View className="min-w-0 flex-1 gap-2">
        <View className="flex-row items-start gap-2">
          <QuestionText
            question={question}
            className={cn(
              "min-w-0 flex-1 text-sm",
              state === "open" ? "text-foreground" : "text-foreground-muted",
            )}
          />
          {props.messageLink === undefined ? null : (
            <ShowMessageButton
              locating={props.messageLink.locating}
              onPress={props.messageLink.onShowMessage}
            />
          )}
        </View>
        {props.messageLink?.missing ? <MessageMissing /> : null}
        {question.reason === null ? null : (
          <Text textRole="label" className="text-foreground-muted">
            {question.reason}
          </Text>
        )}
        {state === "sent" ? (
          <>
            <Text textRole="label" className="text-foreground-muted">
              {gt`Sent “${{ answer: draft?.sent }}”, waiting for the bot to record it`}
            </Text>
            <Button
              tone="text"
              size="compact"
              label={gt`Answer again`}
              disabled={disabled}
              onPress={() => answers.unlock([key])}
            />
          </>
        ) : state === "skipped" ? (
          <>
            <Text textRole="label" className="text-foreground-muted">
              {gt`Left out of the next send`}
            </Text>
            <Button
              tone="text"
              size="compact"
              label={gt`Put back`}
              disabled={disabled}
              onPress={() => onChange({ skipped: false })}
            />
          </>
        ) : (
          <>
            {question.options.length > 0 ? (
              <View
                className={cn(
                  "overflow-hidden rounded-2xl",
                  props.inline && "border border-border-subtle",
                )}
              >
                {question.options.map((option, index) => (
                  <ListChoiceRow
                    key={option}
                    label={option}
                    selected={option === picked}
                    separated={index > 0}
                    disabled={disabled}
                    meta={
                      option === question.recommended ? (
                        <Text textRole="label" className="text-primary-text">
                          {gt({ context: "the answer the bot suggests" })`Recommended`}
                        </Text>
                      ) : undefined
                    }
                    onPress={() => onChange({ choice: option, custom: "" })}
                  />
                ))}
              </View>
            ) : null}
            <AppTextInput
              value={custom}
              editable={!disabled}
              placeholder={gt`Your own answer`}
              accessibilityLabel={gt`Your own answer`}
              onChangeText={(text) => onChange({ custom: text })}
            />
            <View className="flex-row items-center justify-between gap-2">
              <Text textRole="label" className="tabular-nums text-foreground-muted">
                <RelativeTime timestamp={question.askedAt} />
              </Text>
              <Button
                tone="text"
                size="compact"
                label={gt`Answer later`}
                disabled={disabled}
                onPress={() => onChange({ skipped: true })}
              />
            </View>
          </>
        )}
      </View>
    </View>
  );
}

export function ClosedBotQuestionRow(props: {
  readonly question: BotQuestion;
  readonly inline?: boolean;
  readonly messageLink?: BotQuestionMessageLink;
}) {
  const { question } = props;
  const gt = useGT();
  const cancelled = question.status === "cancelled";

  return (
    <View className="flex-row gap-3 py-3">
      <View className="h-5 justify-center">
        <SymbolView
          name={cancelled ? "slash.circle" : "checkmark.circle.fill"}
          size={16}
          tintColorClassName={cancelled ? "accent-icon-subtle" : "accent-adaptive-emerald-600-400"}
        />
      </View>
      <View className="min-w-0 flex-1 gap-1">
        <View className="flex-row items-start gap-2">
          <QuestionText
            question={question}
            cancelled={cancelled}
            numberOfLines={props.inline ? undefined : 4}
            className="min-w-0 flex-1 text-sm text-foreground-muted"
          />
          {props.messageLink === undefined ? null : (
            <ShowMessageButton
              locating={props.messageLink.locating}
              onPress={props.messageLink.onShowMessage}
            />
          )}
        </View>
        {props.messageLink?.missing ? <MessageMissing /> : null}
        <View className="flex-row items-start justify-between gap-2">
          <Text textRole="label" className="min-w-0 flex-1 text-foreground-muted">
            {cancelled
              ? question.closeReason === null
                ? gt`Cancelled`
                : gt`Cancelled: ${{ reason: question.closeReason }}`
              : question.answer === null
                ? gt`Answered`
                : gt`Answer: ${{ answer: question.answer }}`}
          </Text>
          <Text textRole="label" className="shrink-0 tabular-nums text-foreground-muted">
            <RelativeTime timestamp={question.resolvedAt ?? question.askedAt} />
          </Text>
        </View>
      </View>
    </View>
  );
}

/** Scrolls the bot's conversation to the message the question came from. */
function ShowMessageButton(props: { readonly locating: boolean; readonly onPress: () => void }) {
  const gt = useGT();
  // A 48dp target whose negative margins keep the question's line as tall as its text.
  return props.locating ? (
    <View className="-my-3.5 -mr-2 size-12 items-center justify-center">
      <AppActivityIndicator />
    </View>
  ) : (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={gt`Show in conversation`}
      onPress={props.onPress}
      className="-my-3.5 -mr-2 size-12 items-center justify-center rounded-full active:opacity-60"
    >
      <SymbolView name="text.bubble" size={16} tintColorClassName="accent-icon-muted" />
    </Pressable>
  );
}

function MessageMissing() {
  const gt = useGT();
  return (
    <Text textRole="label" className="text-danger-foreground">
      {gt`Could not find the message for this question`}
    </Text>
  );
}
