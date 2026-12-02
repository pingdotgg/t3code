import { kinFailureText } from "./kinAnswers.ts";

/** Settings → Company → Recommendations, the same words on web and phone. */
export const KIN_RECOMMENDATIONS_COPY = {
  title: "Recommendations",
  footer:
    "Avalon Flow recommends a change in Needs you when a setting would end a hold-up it keeps seeing.",
  empty:
    "No recommendations yet. When Avalon Flow sees the same hold-up again and again and a setting would fix it, it recommends the change here and in Needs you. Nothing changes until you tap.",
  loadFailed: "Couldn't load Avalon Flow's recommendations.",
  /** Web Settings' page line and empty card. */
  purpose: "Avalon Flow's recommendations for hold-ups that keep happening, and what you decided.",
  settingsEmpty: "No recommendations yet. A new one shows in Needs you first, then here.",
} as const;

/** What went wrong with a row's Ask again, in the host's words where it gave them. */
export function kinRecommendationProblem(cause: unknown): string {
  return kinFailureText(cause, "Couldn't ask again.", {
    gone: "That recommendation isn't there any more.",
  });
}
