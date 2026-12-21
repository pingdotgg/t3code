import {
  botQuestionKey,
  findBotQuestionMessage,
  type BotQuestion,
} from "@t3tools/client-runtime/state/bot-work";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentThreadDetails, threadEnvironment } from "../../state/threads";
import {
  ClosedQuestionRow,
  PendingQuestionRow,
  SendAnswersButton,
  useBotQuestionAnswers,
  type useBotQuestions,
} from "../botWork/BotQuestions";
import { Spinner } from "../ui/spinner";
import {
  FLOATING_BOT_WORK_CLOSED_LIMIT,
  FloatingBotWorkCollapsibleHeader,
  FloatingBotWorkNote,
  FloatingBotWorkSectionHeader,
  FloatingBotWorkShowMore,
} from "./floatingBotWorkPrimitives";

/**
 * Modeled on mobile's `BotQuestionsPage`: Waiting / Sent / collapsible Closed sections, jumping to
 * the originating bubble inside the floating conversation, and a sticky bottom send footer.
 */
export function FloatingBotWorkQuestionsTab({
  botRef,
  botShell,
  questions,
  onJumpToMessage,
}: {
  readonly botRef: ScopedThreadRef;
  readonly botShell: EnvironmentThreadShell | null;
  readonly questions: ReturnType<typeof useBotQuestions>;
  readonly onJumpToMessage: (itemId: string) => void;
}) {
  const gt = useGT();
  const { file, groups, waiting } = questions;
  const pending = groups?.pending ?? [];
  const closed = groups?.closed ?? [];
  const answers = useBotQuestionAnswers({ botRef, botShell, pending });
  const [closedShown, setClosedShown] = useState(0);
  const [locating, setLocating] = useState<string | null>(null);
  const [missing, setMissing] = useState<string | null>(null);

  const showMessage = async (question: BotQuestion) => {
    const key = botQuestionKey(question);
    setLocating(key);
    setMissing(null);
    const item = await findBotQuestionMessage({
      registry: appAtomRegistry,
      details: environmentThreadDetails,
      loadEarlier: threadEnvironment.loadEarlierHistory,
      thread: botRef,
      question,
    });
    setLocating((current) => (current === key ? null : current));
    if (item === null) {
      setMissing(key);
      return;
    }
    onJumpToMessage(item.id);
  };

  const messageLinkOf = (question: BotQuestion) => {
    const key = botQuestionKey(question);
    return {
      locating: locating === key,
      onShowMessage: () => void showMessage(question),
    };
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="floating-bot-work-scroll flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain px-3 pb-3">
        {answers.open.length > 0 ? (
          <>
            <FloatingBotWorkSectionHeader
              title={gt`Waiting for your answer`}
              count={answers.open.length}
            />
            <ul className="m-0 flex list-none flex-col divide-y divide-border/50 p-0">
              {answers.open.map((question) => {
                const key = botQuestionKey(question);
                return (
                  <div key={key} className="flex flex-col">
                    <PendingQuestionRow
                      question={question}
                      answers={answers}
                      compact
                      messageLink={messageLinkOf(question)}
                    />
                    {missing === key ? (
                      <p className="px-7 pb-1.5 text-3xs text-muted-foreground">
                        {gt`Could not find the message for this question`}
                      </p>
                    ) : null}
                  </div>
                );
              })}
            </ul>
          </>
        ) : null}

        {answers.sent.length > 0 ? (
          <>
            <FloatingBotWorkSectionHeader title={gt`Sent to the bot`} count={answers.sent.length} />
            <ul className="m-0 flex list-none flex-col divide-y divide-border/50 p-0">
              {answers.sent.map((question) => {
                const key = botQuestionKey(question);
                return (
                  <div key={key} className="flex flex-col">
                    <PendingQuestionRow
                      question={question}
                      answers={answers}
                      compact
                      messageLink={messageLinkOf(question)}
                    />
                    {missing === key ? (
                      <p className="px-7 pb-1.5 text-3xs text-muted-foreground">
                        {gt`Could not find the message for this question`}
                      </p>
                    ) : null}
                  </div>
                );
              })}
            </ul>
          </>
        ) : null}

        {closed.length > 0 ? (
          <>
            <FloatingBotWorkCollapsibleHeader
              title={gt`Closed questions`}
              count={closed.length}
              expanded={closedShown > 0}
              onToggle={() => setClosedShown(closedShown > 0 ? 0 : FLOATING_BOT_WORK_CLOSED_LIMIT)}
            />
            {closedShown > 0 ? (
              <>
                <ul className="m-0 flex list-none flex-col divide-y divide-border/50 p-0">
                  {closed.slice(0, closedShown).map((question) => {
                    const key = botQuestionKey(question);
                    return (
                      <div key={key} className="flex flex-col">
                        <ClosedQuestionRow
                          question={question}
                          compact
                          messageLink={messageLinkOf(question)}
                        />
                        {missing === key ? (
                          <p className="px-7 pb-1.5 text-3xs text-muted-foreground">
                            {gt`Could not find the message for this question`}
                          </p>
                        ) : null}
                      </div>
                    );
                  })}
                </ul>
                {closed.length - closedShown > 0 ? (
                  <FloatingBotWorkShowMore
                    count={Math.min(closed.length - closedShown, FLOATING_BOT_WORK_CLOSED_LIMIT)}
                    onPress={() => setClosedShown(closedShown + FLOATING_BOT_WORK_CLOSED_LIMIT)}
                  />
                ) : null}
              </>
            ) : null}
          </>
        ) : null}

        {file.data === null ? (
          file.error !== null ? (
            <FloatingBotWorkNote>{gt`Could not read the questions.`}</FloatingBotWorkNote>
          ) : file.isPending ? (
            <div className="py-3">
              <Spinner size="xs" tone="muted" />
            </div>
          ) : null
        ) : groups === null ? (
          <FloatingBotWorkNote>
            {gt`The question list has a format this version cannot read.`}
          </FloatingBotWorkNote>
        ) : pending.length + closed.length === 0 ? (
          <FloatingBotWorkNote>{gt`The bot has no questions for you.`}</FloatingBotWorkNote>
        ) : null}
      </div>

      {waiting > 0 ? (
        <div className="flex shrink-0 flex-col gap-1.5 border-t border-border/50 px-3 py-2.5">
          {answers.failure !== null ? (
            <p role="alert" className="text-3xs text-destructive-foreground">
              {answers.failure}
            </p>
          ) : null}
          <SendAnswersButton answers={answers} size="sm" className="w-full" />
        </div>
      ) : null}
    </div>
  );
}
