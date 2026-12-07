import type { IssueTrackerKind } from "@t3tools/contracts";
import { LINEAR_KIND } from "@t3tools/issue-tracker-linear/shared/issueUrl";
import { linearUploadMediaUrl } from "@t3tools/issue-tracker-linear/shared/mediaUrl";

/** The file `url` names when it is one of `tracker`'s own uploads, which only its key can read. */
export function issueTrackerMediaUrl(tracker: IssueTrackerKind, url: string) {
  if (tracker !== LINEAR_KIND || !URL.canParse(url)) return null;
  return linearUploadMediaUrl(new URL(url));
}
