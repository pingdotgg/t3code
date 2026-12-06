import { create } from "zustand";

interface OrderableQuestion {
  readonly environmentId: string;
  readonly threadId: string;
  readonly botId: string;
  readonly createdAt: string;
}

const key = (environmentId: string, id: string) => `${environmentId}\n${id}`;

/**
 * Bots with a due queue item first, soonest due first; then follow-ups to cards answered in this
 * view, oldest first; then the rest in sidebar order.
 */
export function orderForkBotQuestions<T extends OrderableQuestion>(
  questions: readonly T[],
  input: {
    readonly dueByBot: ReadonlyMap<string, number>;
    /** Bot threads keyed `environmentId\nthreadId`, in sidebar order. */
    readonly sidebarOrder: readonly string[];
    readonly answeredBots: ReadonlyMap<string, AnsweredBot>;
  },
): Array<T & { readonly followUpTo: string | null }> {
  const position = new Map(input.sidebarOrder.map((threadKey, index) => [threadKey, index]));
  const ranked = questions.map((question) => {
    const botKey = key(question.environmentId, question.botId);
    const due = input.dueByBot.get(botKey);
    const followUpTo = input.answeredBots.get(botKey)?.header ?? null;
    return {
      question: { ...question, followUpTo },
      tier: due !== undefined ? 0 : followUpTo !== null ? 1 : 2,
      due: due ?? 0,
      position: position.get(key(question.environmentId, question.threadId)) ?? Infinity,
    };
  });
  return ranked
    .toSorted(
      (left, right) =>
        left.tier - right.tier ||
        left.due - right.due ||
        (left.tier === 1 ? 0 : left.position - right.position) ||
        left.question.createdAt.localeCompare(right.question.createdAt),
    )
    .map(({ question }) => question);
}

/** An option the bot marked as its pick, which the card lists first. */
export function recommendedFirst<T extends { readonly label: string }>(options: readonly T[]) {
  const recommended = (option: T) => /\(recommended\)/i.test(option.label);
  return options.toSorted((left, right) => Number(recommended(right)) - Number(recommended(left)));
}

interface AnsweredBot {
  /** The answered card's first question header, which a follow-up names. */
  readonly header: string;
}

/** What this tab answered in the view, so a bot's next picker reads as a follow-up and the old card leaves at once. */
export const useForkBotQuestionsSession = create<{
  readonly answeredBots: ReadonlyMap<string, AnsweredBot>;
  readonly answeredRequests: ReadonlySet<string>;
}>(() => ({ answeredBots: new Map(), answeredRequests: new Set() }));

export function markForkBotQuestionAnswered(question: {
  readonly environmentId: string;
  readonly botId: string;
  readonly requestId: string;
  readonly questions: ReadonlyArray<{ readonly header: string }>;
}) {
  useForkBotQuestionsSession.setState((state) => ({
    answeredBots: new Map(state.answeredBots).set(key(question.environmentId, question.botId), {
      header: question.questions[0]?.header ?? "",
    }),
    answeredRequests: new Set(state.answeredRequests).add(
      key(question.environmentId, question.requestId),
    ),
  }));
}

export const forkBotRequestKey = (question: {
  readonly environmentId: string;
  readonly requestId: string;
}) => key(question.environmentId, question.requestId);
