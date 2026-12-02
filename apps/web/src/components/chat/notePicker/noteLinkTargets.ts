import {
  IssueTrackerKind,
  threadIssueKeysEqual,
  type EnvironmentId,
  type ThreadIssueLink,
} from "@t3tools/contracts";

import { isNoteIssueLink, type SentNote } from "~/lib/noteContext";
import type { NoteLinkTarget } from "../../notes/notesSearch.logic";

const NOTES_TRACKER = IssueTrackerKind.make("notes");

export function sentNoteLinkTarget({
  environmentId,
  note,
  links,
}: {
  environmentId: EnvironmentId;
  note: Pick<SentNote, "host" | "scope" | "key">;
  links: ReadonlyArray<ThreadIssueLink>;
}): NoteLinkTarget | undefined {
  const { host, scope, key } = note;
  const identity = { tracker: NOTES_TRACKER, host, scope, key };
  const link = links.find((link) => isNoteIssueLink(link) && threadIssueKeysEqual(link, identity));
  return link ? { environmentId, projectId: link.projectId, key } : undefined;
}

export function threadNoteLinkTarget(
  environmentId: EnvironmentId,
  link: ThreadIssueLink,
): NoteLinkTarget {
  return { environmentId, projectId: link.projectId, key: link.key };
}
