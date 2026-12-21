import {
  PULL_REQUEST_COMMIT_BODY_MAX_LENGTH,
  PULL_REQUEST_COMMIT_TITLE_MAX_LENGTH,
  type PullRequestCommitMessage,
  type PullRequestDetail,
  type PullRequestMergeMessage,
  type PullRequestMergeMethod,
  type PullRequestMessageMergeMethod,
} from "@t3tools/contracts/pullRequest";
import { mSource, msg, type M } from "gt-i18n";

export type PullRequestMergeMessageAction = "merge" | "enable-auto-merge";

export interface PullRequestMergeMessageScope {
  readonly method: PullRequestMessageMergeMethod;
  /** The first leads; a PR that can merge now may also wait for its checks instead. */
  readonly actions: ReadonlyArray<PullRequestMergeMessageAction>;
}

/** The merges that can carry an edited message, or null where none would write one. */
export function pullRequestMergeMessageScope(input: {
  readonly pr: Pick<PullRequestDetail, "mergeQueue"> & {
    readonly capabilities: Pick<PullRequestDetail["capabilities"], "mergeMessage">;
  };
  /** The environment's `pullRequestMergeMessage`; an older server would drop the message. */
  readonly environmentSupported: boolean | undefined;
  readonly method: PullRequestMergeMethod | undefined;
  readonly hasStack: boolean;
  readonly canMerge: boolean;
  readonly canEnableAutoMerge: boolean;
  readonly autoMergeLeads?: boolean;
}): PullRequestMergeMessageScope | null {
  const { method } = input;
  if (
    input.pr.capabilities.mergeMessage !== true ||
    input.environmentSupported !== true ||
    input.pr.mergeQueue !== undefined ||
    input.hasStack ||
    (method !== "merge" && method !== "squash")
  )
    return null;
  const merge = input.canMerge ? (["merge"] as const) : [];
  const autoMerge = input.canEnableAutoMerge ? (["enable-auto-merge"] as const) : [];
  const actions = input.autoMergeLeads ? [...autoMerge, ...merge] : [...merge, ...autoMerge];
  return actions.length === 0 ? null : { method, actions };
}

export interface PullRequestMergeMessageDraft extends PullRequestCommitMessage {
  /** The head the reader accepted, which the merge pins. */
  readonly headSha: string;
}

export function pullRequestMergeMessageDraft(
  message: PullRequestMergeMessage,
  shownHeadSha: string | undefined,
): PullRequestMergeMessageDraft {
  return { title: message.title, body: message.body, headSha: shownHeadSha ?? message.headSha };
}

export function pullRequestMergeMessageDraftState(
  draft: PullRequestMergeMessageDraft | null,
  latestHeadSha: string | undefined,
  resolve: M = mSource,
) {
  if (draft === null) return { hasNewCommits: false, error: null, canSubmit: false };
  const title = draft.title.trim();
  const hasNewCommits = latestHeadSha !== undefined && latestHeadSha !== draft.headSha;
  const error =
    title.length > PULL_REQUEST_COMMIT_TITLE_MAX_LENGTH
      ? resolve(
          msg`Shorten the title to ${{ max: PULL_REQUEST_COMMIT_TITLE_MAX_LENGTH }} characters or fewer.`,
        )
      : draft.body.length > PULL_REQUEST_COMMIT_BODY_MAX_LENGTH
        ? resolve(
            msg`Shorten the description to ${{ max: PULL_REQUEST_COMMIT_BODY_MAX_LENGTH }} characters or fewer.`,
          )
        : null;
  return { hasNewCommits, error, canSubmit: title !== "" && error === null && !hasNewCommits };
}
