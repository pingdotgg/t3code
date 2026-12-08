import { forkBotItemDueMs } from "@t3tools/contracts";
import { create } from "zustand";

interface CardSource {
  readonly environmentId: string;
  readonly threadId: string;
  readonly botId: string;
}

interface PickerSource extends CardSource {
  readonly createdAt: string;
  readonly questions: ReadonlyArray<{ readonly header: string; readonly question: string }>;
}

/** A queue item a bot reported, with its thread. */
export interface ForkBotLoggedItem extends CardSource {
  readonly item: {
    readonly id: string;
    readonly kind: "decide" | "do";
    readonly summary: string;
    readonly due?: string | undefined;
  };
}

export type ForkBotCard<P extends PickerSource, I extends ForkBotLoggedItem> =
  | (P & {
      readonly kind: "picker";
      readonly due: number | null;
      readonly followUpTo: string | null;
    })
  | (I & {
      readonly kind: "item";
      readonly due: number | null;
      readonly followUpTo: string | null;
    });

const key = (environmentId: string, id: string) => `${environmentId}\n${id}`;

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Whether a picker names the item by id, so "ADS-3" matches "ADS-3: ship it?" but not "ADS-30". */
export function pickerNamesItem(picker: PickerSource, id: string): boolean {
  const pattern = new RegExp(`(^|[^A-Za-z0-9])${escapeRegExp(id)}(?![A-Za-z0-9])`);
  return picker.questions.some(
    (question) => pattern.test(question.header) || pattern.test(question.question),
  );
}

/**
 * One card per open picker and per logged ask no picker names yet. Cards with a due date come
 * first, soonest first, each by its own item; then follow-ups to answers given in this view; then
 * the rest in sidebar order.
 */
export function buildForkBotCards<P extends PickerSource, I extends ForkBotLoggedItem>(
  pickers: readonly P[],
  items: readonly I[],
  input: {
    /** Bot threads keyed `environmentId\nthreadId`, in sidebar order. */
    readonly sidebarOrder: readonly string[];
    readonly answeredBots: ReadonlyMap<string, AnsweredBot>;
    readonly answeredItems: ReadonlySet<string>;
  },
): Array<ForkBotCard<P, I>> {
  const sameThread = (left: CardSource, right: CardSource) =>
    left.environmentId === right.environmentId && left.threadId === right.threadId;
  const dueOf = (item: I["item"]) => (item.due === undefined ? null : forkBotItemDueMs(item.due));
  const followUpTo = (source: CardSource) =>
    input.answeredBots.get(key(source.environmentId, source.botId))?.header ?? null;

  const pickerCards = pickers.map((picker) => {
    const named = items.filter(
      (entry) => sameThread(entry, picker) && pickerNamesItem(picker, entry.item.id),
    );
    const dues = named.flatMap((entry) => dueOf(entry.item) ?? []);
    return {
      ...picker,
      kind: "picker" as const,
      due: dues.length > 0 ? Math.min(...dues) : null,
      followUpTo: followUpTo(picker),
    };
  });
  const itemCards = items
    .filter(
      (entry) =>
        entry.item.kind === "decide" &&
        !input.answeredItems.has(forkBotItemKey(entry)) &&
        !pickers.some(
          (picker) => sameThread(entry, picker) && pickerNamesItem(picker, entry.item.id),
        ),
    )
    .map((entry) => ({
      ...entry,
      kind: "item" as const,
      due: dueOf(entry.item),
      followUpTo: followUpTo(entry),
    }));

  const position = new Map(input.sidebarOrder.map((threadKey, index) => [threadKey, index]));
  return [...pickerCards, ...itemCards]
    .map((card) => ({
      card,
      tier: card.due !== null ? 0 : card.followUpTo !== null ? 1 : 2,
      position: position.get(key(card.environmentId, card.threadId)) ?? Infinity,
      createdAt: card.kind === "picker" ? card.createdAt : "",
    }))
    .toSorted(
      (left, right) =>
        left.tier - right.tier ||
        (left.card.due ?? 0) - (right.card.due ?? 0) ||
        (left.tier === 1 ? 0 : left.position - right.position) ||
        left.createdAt.localeCompare(right.createdAt),
    )
    .map(({ card }) => card as ForkBotCard<P, I>);
}

/** An option the bot marked as its pick, which the card lists first. */
export function recommendedFirst<T extends { readonly label: string }>(options: readonly T[]) {
  const recommended = (option: T) => /\(recommended\)/i.test(option.label);
  return options.toSorted((left, right) => Number(recommended(right)) - Number(recommended(left)));
}

/** The message that answers a logged ask: the bot reads which item it settles from the id. */
export const forkBotItemAnswer = (id: string, answer: string) => `${id}: ${answer.trim()}`;

interface AnsweredBot {
  /** The answered card's first question header, or the item id, which a follow-up names. */
  readonly header: string;
}

/** What this tab answered in the view, so a bot's next picker reads as a follow-up and the old card leaves at once. */
export const useForkBotQuestionsSession = create<{
  readonly answeredBots: ReadonlyMap<string, AnsweredBot>;
  readonly answeredRequests: ReadonlySet<string>;
  readonly answeredItems: ReadonlySet<string>;
}>(() => ({ answeredBots: new Map(), answeredRequests: new Set(), answeredItems: new Set() }));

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

export function markForkBotItemAnswered(entry: ForkBotLoggedItem) {
  useForkBotQuestionsSession.setState((state) => ({
    answeredBots: new Map(state.answeredBots).set(key(entry.environmentId, entry.botId), {
      header: entry.item.id,
    }),
    answeredItems: new Set(state.answeredItems).add(forkBotItemKey(entry)),
  }));
}

export const forkBotRequestKey = (question: {
  readonly environmentId: string;
  readonly requestId: string;
}) => key(question.environmentId, question.requestId);

export const forkBotItemKey = (entry: ForkBotLoggedItem) =>
  `${key(entry.environmentId, entry.threadId)}\n${entry.item.id}`;
