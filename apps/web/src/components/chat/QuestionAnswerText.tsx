import type { QuestionAnswerParts } from "@t3tools/client-runtime/work-log/user-input";
import { SavedSecretChip } from "./SavedSecretChip";

/** An answer as its row shows it, with each saved key as the chip a sent message uses. */
export function QuestionAnswerText({ parts }: { parts: QuestionAnswerParts }) {
  let offset = 0;
  return parts.map((part) => {
    const key = offset;
    offset += typeof part === "string" ? part.length : part.secret.length;
    return typeof part === "string" ? part : <SavedSecretChip key={key} name={part.secret} />;
  });
}
