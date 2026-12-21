import { describe, expect, it } from "vite-plus/test";

import {
  pullRequestMergeMessageDraft,
  pullRequestMergeMessageDraftState,
} from "./pullRequestMergeMessage.ts";

describe("pullRequestMergeMessageDraftState", () => {
  const draft = pullRequestMergeMessageDraft(
    { title: "Ship it", body: "Why", headSha: "new-head" },
    "shown-head",
  );

  it("sends an edit only for the head the reader accepted", () => {
    expect(pullRequestMergeMessageDraftState(draft, "new-head")).toMatchObject({
      hasNewCommits: true,
      canSubmit: false,
    });
    expect(
      pullRequestMergeMessageDraftState({ ...draft, headSha: "new-head" }, "new-head"),
    ).toMatchObject({ hasNewCommits: false, canSubmit: true });
  });

  it("refuses a prefill the server would reject for its length", () => {
    const accepted = { ...draft, headSha: "new-head" };
    for (const long of [
      { ...accepted, title: "t".repeat(1025) },
      { ...accepted, body: "b".repeat(65_537) },
    ]) {
      const state = pullRequestMergeMessageDraftState(long, "new-head");
      expect(state.canSubmit).toBe(false);
      expect(state.error).not.toBeNull();
    }
  });
});
