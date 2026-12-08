import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { Option, Schema } from "effect";
import { msg } from "gt-react";

import { useComposerDraftStore } from "~/composerDraftStore";
import type { NewThreadHandler } from "~/hooks/useHandleNewThread";
import { m } from "~/i18n/messages";

import { toastManager } from "../ui/toast";

const IssueThreadSource = Schema.Struct({
  environmentId: EnvironmentId,
  projectId: ProjectId,
  displayKey: Schema.String,
  title: Schema.String,
  url: Schema.String,
});
export type IssueThreadSource = typeof IssueThreadSource.Type;

export const ISSUE_DRAG_TYPE = "application/x-t3code-issue";

const IssueDragPayload = Schema.fromJsonString(IssueThreadSource);
const encodeIssueDragPayload = Schema.encodeSync(IssueDragPayload);
const decodeIssueDragPayload = Schema.decodeUnknownOption(IssueDragPayload);

export function writeIssueDrag(dataTransfer: DataTransfer, issue: IssueThreadSource) {
  const { environmentId, projectId, displayKey, title, url } = issue;
  dataTransfer.setData(
    ISSUE_DRAG_TYPE,
    encodeIssueDragPayload({ environmentId, projectId, displayKey, title, url }),
  );
  dataTransfer.effectAllowed = "copy";
}

export function readIssueDrag(dataTransfer: DataTransfer): IssueThreadSource | null {
  return Option.getOrNull(decodeIssueDragPayload(dataTransfer.getData(ISSUE_DRAG_TYPE)));
}

export async function startIssueThread(newThread: NewThreadHandler, issue: IssueThreadSource) {
  const opened = await newThread(scopeProjectRef(issue.environmentId, issue.projectId)).catch(
    () => null,
  );
  if (opened === null) {
    toastManager.add({ type: "error", title: m(msg("Could not open a new thread")) });
    return;
  }
  // The project's draft may already hold text; the issue joins it instead of replacing it.
  const store = useComposerDraftStore.getState();
  const draftPrompt = store.getComposerDraft(opened.draftId)?.prompt ?? "";
  if (draftPrompt.includes(issue.url)) return;
  const issuePrompt = `Work on issue ${issue.displayKey}: ${issue.title}\n${issue.url}`;
  store.setPrompt(
    opened.draftId,
    draftPrompt.trim() === "" ? issuePrompt : `${draftPrompt}\n\n${issuePrompt}`,
  );
}
