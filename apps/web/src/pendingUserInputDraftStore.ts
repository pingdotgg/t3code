import type { PendingUserInputDraftAnswer } from "@t3tools/client-runtime/state/pending-user-input";
import { makeSavedUserInputDrafts } from "@t3tools/client-runtime/state/saved-user-input-drafts";
import { create } from "zustand";

/** Edited question answers, keyed by `userInputDraftKey`; suggested answers are not stored. */
export const usePendingUserInputAnswers = create<
  Record<string, Record<string, PendingUserInputDraftAnswer>>
>(() => ({}));
export const usePendingUserInputQuestionIndex = create<Record<string, number>>(() => ({}));

const SAVED_ANSWERS_STORAGE_KEY = "t3code:question-answers:v1";

/** Open questions' answers and position, kept across a reload. Saved as the page is hidden. */
export const savedPendingUserInputDrafts = makeSavedUserInputDrafts({
  read: () => localStorage.getItem(SAVED_ANSWERS_STORAGE_KEY),
  write: (text) => localStorage.setItem(SAVED_ANSWERS_STORAGE_KEY, text),
  get: () => ({
    answers: usePendingUserInputAnswers.getState(),
    questionIndex: usePendingUserInputQuestionIndex.getState(),
  }),
  set: ({ answers, questionIndex }) => {
    usePendingUserInputAnswers.setState(answers, true);
    usePendingUserInputQuestionIndex.setState(questionIndex ?? {}, true);
  },
});

if (typeof window !== "undefined") {
  // A phone browser can discard a hidden tab without unloading it.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") void savedPendingUserInputDrafts.save();
  });
  window.addEventListener("pagehide", () => void savedPendingUserInputDrafts.save());
  window.addEventListener("beforeunload", () => void savedPendingUserInputDrafts.save());
}
