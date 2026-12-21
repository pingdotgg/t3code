import {
  ReviewDraftDocument,
  type ReviewDraft,
} from "@t3tools/client-runtime/pull-request-review-drafts";
import * as Schema from "effect/Schema";

const decodeDocument = Schema.decodeUnknownSync(Schema.fromJsonString(ReviewDraftDocument));

/** Decodes saved review drafts; missing files start empty and corrupt or unknown files throw. */
export function decodeReviewDrafts(raw: string | undefined): Readonly<Record<string, ReviewDraft>> {
  return raw === undefined ? {} : decodeDocument(raw).drafts;
}
