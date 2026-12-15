import type { MessageId } from "@t3tools/contracts";
import { create } from "zustand";

import type { RoundAnswer } from "./questionRound";

interface QuestionRoundProgress {
  readonly index: number;
  readonly answers: Readonly<Record<string, RoundAnswer | undefined>>;
  /** Picked option indexes by question label, once they differ from the recommended ones. */
  readonly picks: Readonly<Record<string, ReadonlyArray<number>>>;
  /** Whether a question takes several options, when the user overrules the detected mode. */
  readonly multiple: Readonly<Record<string, boolean>>;
  /** The text of the "Other" option by question label. */
  readonly own: Readonly<Record<string, string>>;
  /** Open edits by question label and options, kept while the user looks at another one. */
  readonly drafts: Readonly<Record<string, string | undefined>>;
  readonly dismissed: boolean;
}

export const EMPTY_ROUND_PROGRESS: QuestionRoundProgress = {
  index: 0,
  answers: {},
  picks: {},
  multiple: {},
  own: {},
  drafts: {},
  dismissed: false,
};

interface QuestionRoundStore {
  readonly byMessageId: Readonly<Record<MessageId, QuestionRoundProgress>>;
  readonly update: (messageId: MessageId, patch: Partial<QuestionRoundProgress>) => void;
}

/** Answers given so far, kept outside the card so switching threads does not lose them. */
export const useQuestionRoundStore = create<QuestionRoundStore>()((set) => ({
  byMessageId: {},
  update: (messageId, patch) =>
    set((state) => ({
      byMessageId: {
        ...state.byMessageId,
        [messageId]: { ...(state.byMessageId[messageId] ?? EMPTY_ROUND_PROGRESS), ...patch },
      },
    })),
}));
