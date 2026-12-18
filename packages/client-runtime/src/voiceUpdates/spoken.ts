import { mFallback, msg } from "gt-i18n";
import type { M } from "gt-i18n";
import type { SpokenOutcome } from "@t3tools/shared/toolOutput";

const withoutTextNote = (reason: string) =>
  reason.replace(/\s*The message is shown as text in the thread\.$/, "");

/** One line under a spoken row: where it played, or why nothing did. */
export function spokenOutcomeLabel(outcome: SpokenOutcome, resolve: M = mFallback): string | null {
  switch (outcome.state) {
    case "waiting":
      return resolve(msg("Waiting…"));
    case "spoken":
      return resolve(msg`Spoken on ${{ device: outcome.device }}`);
    case "not_spoken":
      if (outcome.reason === undefined) return resolve(msg("Not spoken"));
      // The reason is written by the server, in English: the agent reads the same words.
      return outcome.reason.startsWith("Not spoken")
        ? withoutTextNote(outcome.reason)
        : resolve(msg`Not spoken: ${{ reason: withoutTextNote(outcome.reason) }}`);
    case "unknown":
      return null;
  }
}
