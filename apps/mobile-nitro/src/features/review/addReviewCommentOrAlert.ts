import type { ScopedThreadRef } from "@t3tools/contracts";
import type { ReviewCommentTarget } from "@t3tools/shared/reviewCommentFormat";
import { msg } from "gt-i18n";

import { m } from "../../i18n/messages.ts";
import { addReviewComment } from "../../state/reviewComments.ts";
import { alert } from "../../ui/uikit.ts";

/** False, after saying why, when the comment was not added; the caller keeps its selection. */
export function addReviewCommentOrAlert(
  ref: ScopedThreadRef,
  target: ReviewCommentTarget,
  comment: string,
): boolean {
  const outcome = addReviewComment(ref, target, comment);
  if (outcome === "added") return true;
  if (outcome === "saving") alert(m(msg("Could not add quote")), m(msg("Try again.")));
  else {
    alert(
      m(msg("Too many context items")),
      m(msg("Remove some context from the draft and try again.")),
    );
  }
  return false;
}
