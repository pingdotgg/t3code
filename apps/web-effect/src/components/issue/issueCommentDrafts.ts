import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { IssueCommentAudience } from "@t3tools/contracts/issue";

/** apps/web's commentDrafts atom: in memory, per issue, for as long as the app runs. */
export const commentDrafts = new Map<
  string,
  { readonly body: string; readonly audience: IssueCommentAudience }
>();

/** A key in `commentDrafts`: the issue on its machine. */
export const commentDraftKey = (environmentId: EnvironmentId, issueKey: string) =>
  `${environmentId}:${issueKey}`;

/** apps/web's clearIssueCommentDraftsEnvironment: a removed machine's unsent comments go too. */
export const clearIssueCommentDraftsEnvironment = (environmentId: EnvironmentId): void => {
  const prefix = commentDraftKey(environmentId, "");
  for (const key of commentDrafts.keys()) {
    if (key.startsWith(prefix)) commentDrafts.delete(key);
  }
};
