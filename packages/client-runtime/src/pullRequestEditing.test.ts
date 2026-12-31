import type {
  PullRequestActor,
  PullRequestCapabilities,
  PullRequestComment,
  PullRequestDetail,
  PullRequestViewerPermissions,
} from "@t3tools/contracts/pullRequest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import {
  canEditPullRequestChangeRequest,
  canEditPullRequestComment,
  clearUnsavedDescriptionEdits,
  closesDescriptionEditor,
  descriptionDraftInForce,
  keepUnsavedDescriptionEdit,
  settleDescriptionSave,
  startDescriptionSave,
  unsavedDescriptionEdit,
  unsavedDescriptionEditKey,
  type DescriptionDraft,
} from "./pullRequestEditing.ts";

type Subject = Pick<PullRequestDetail, "author" | "capabilities" | "viewer" | "viewerPermissions">;

function actor(login: string): PullRequestActor {
  return { login, name: null, avatarUrl: null };
}

function capabilities(edit?: PullRequestCapabilities["edit"]): PullRequestCapabilities {
  return {
    diff: true,
    comment: true,
    actions: [],
    mergeMethods: [],
    search: true,
    reactions: true,
    review: { inlineComment: true, reply: true, resolve: true, verdicts: [] },
    reviewers: { request: true, listCandidates: true },
    ...(edit === undefined ? {} : { edit }),
  };
}

function permissions(
  overrides: Partial<PullRequestViewerPermissions> = {},
): PullRequestViewerPermissions {
  return {
    actions: [],
    comment: true,
    resolve: true,
    verdicts: [],
    requestReviewers: true,
    ...overrides,
  };
}

function subject(overrides: Partial<Subject> = {}): Subject {
  return {
    author: actor("octocat"),
    capabilities: capabilities({ changeRequest: true, comment: true }),
    viewer: "octocat",
    viewerPermissions: permissions(),
    ...overrides,
  };
}

function comment(overrides: Partial<PullRequestComment> = {}): PullRequestComment {
  return {
    id: "c1",
    kind: "issue-comment",
    author: actor("octocat"),
    body: "words",
    createdAt: "2026-01-01T00:00:00.000Z",
    url: null,
    path: null,
    reviewState: null,
    ...overrides,
  };
}

describe("canEditPullRequestChangeRequest", () => {
  it("matches the author regardless of case", () => {
    expect(canEditPullRequestChangeRequest(subject({ viewer: "OctoCat" }))).toBe(true);
  });

  it("lets somebody who may merge rewrite a change request they did not write", () => {
    expect(
      canEditPullRequestChangeRequest(
        subject({
          author: actor("someone-else"),
          viewerPermissions: permissions({ actions: ["merge"] }),
        }),
      ),
    ).toBe(true);
  });

  it("follows the host's own answer about the reader over authorship and merge access", () => {
    expect(
      canEditPullRequestChangeRequest(
        subject({
          author: actor("someone-else"),
          viewerPermissions: permissions({ editChangeRequest: true }),
        }),
      ),
    ).toBe(true);
    expect(
      canEditPullRequestChangeRequest(
        subject({
          viewerPermissions: permissions({ actions: ["merge"], editChangeRequest: false }),
        }),
      ),
    ).toBe(false);
    expect(
      canEditPullRequestChangeRequest(
        subject({
          capabilities: capabilities({ changeRequest: false, comment: true }),
          viewerPermissions: permissions({ editChangeRequest: true }),
        }),
      ),
    ).toBe(false);
  });

  it("refuses a reader who neither wrote it nor may merge it", () => {
    expect(
      canEditPullRequestChangeRequest(
        subject({
          author: actor("someone-else"),
          viewerPermissions: permissions({ actions: ["close"] }),
        }),
      ),
    ).toBe(false);
  });
});

describe("canEditPullRequestComment", () => {
  it("lets the reader rewrite their own remark on a line", () => {
    expect(canEditPullRequestComment(subject(), comment({ kind: "review-comment" }))).toBe(true);
  });

  it("refuses somebody else's remark", () => {
    expect(canEditPullRequestComment(subject(), comment({ author: actor("someone-else") }))).toBe(
      false,
    );
  });

  it("follows the host's own answer about a remark over authorship", () => {
    expect(canEditPullRequestComment(subject(), comment({ canEdit: false }))).toBe(false);
    expect(
      canEditPullRequestComment(
        subject(),
        comment({ author: actor("someone-else"), canEdit: true }),
      ),
    ).toBe(true);
    expect(
      canEditPullRequestComment(
        subject({ capabilities: capabilities({ changeRequest: true, comment: false }) }),
        comment({ canEdit: true }),
      ),
    ).toBe(false);
  });
});

describe("description drafts", () => {
  const url = "https://github.com/owner/repo/pull/1";
  const unticked = "- [ ] Ship it";
  const ticked = "- [x] Ship it";

  it("hides readings taken during the saves and ends at the first one after them", () => {
    // Ticking and unticking the same box saves the host's own body last.
    let draft: DescriptionDraft | null = startDescriptionSave(null, { url, observedAt: 1 }, ticked);
    draft = startDescriptionSave(draft, { url, observedAt: 1 }, unticked);
    expect(descriptionDraftInForce(draft, url, 2)?.body).toBe(unticked);
    draft = descriptionDraftInForce(draft, url, 2);
    draft = settleDescriptionSave(draft, url, true);
    expect(descriptionDraftInForce(draft, url, 2)?.body).toBe(unticked);
    draft = settleDescriptionSave(draft, url, true);
    expect(descriptionDraftInForce(draft, url, 2)?.body).toBe(unticked);
    // The acknowledging reading ends the draft, so the host's later ticks show.
    expect(descriptionDraftInForce(draft, url, 3)).toBeNull();
  });

  it("belongs to one change request", () => {
    const draft = startDescriptionSave(null, { url, observedAt: 1 }, ticked);
    const other = "https://github.com/owner/repo/pull/2";
    expect(descriptionDraftInForce(draft, other, 1)).toBeNull();
    expect(settleDescriptionSave(draft, other, false)).toBe(draft);
    expect(startDescriptionSave(draft, { url: other, observedAt: 5 }, unticked).saves).toBe(1);
  });
});

describe("unsaved description edits", () => {
  const environment = EnvironmentId.make("environment-edits");
  const other = EnvironmentId.make("environment-other");
  const key = unsavedDescriptionEditKey({ repository: "acme/app", number: 7 });

  it("returns only text that differs from the body the editor opened from", () => {
    keepUnsavedDescriptionEdit(environment, key, { body: "Original", text: "Changed" });
    expect(unsavedDescriptionEdit(environment, key)).toEqual({ body: "Original", text: "Changed" });
    expect(unsavedDescriptionEdit(other, key)).toBeNull();

    keepUnsavedDescriptionEdit(environment, key, { body: "Original", text: "Original" });
    expect(unsavedDescriptionEdit(environment, key)).toBeNull();

    keepUnsavedDescriptionEdit(environment, key, { body: "Original", text: "Changed" });
    keepUnsavedDescriptionEdit(environment, key, null);
    expect(unsavedDescriptionEdit(environment, key)).toBeNull();
  });

  it("drops an environment's edits when it is removed", () => {
    keepUnsavedDescriptionEdit(environment, key, { body: "Original", text: "Changed" });
    keepUnsavedDescriptionEdit(other, key, { body: "Original", text: "Changed" });
    clearUnsavedDescriptionEdits(environment);
    expect(unsavedDescriptionEdit(environment, key)).toBeNull();
    expect(unsavedDescriptionEdit(other, key)?.text).toBe("Changed");
    clearUnsavedDescriptionEdits(other);
  });

  it("discards when the user closes the editor and keeps when a link replaces it", () => {
    expect(["POP", "GO_BACK"].map(closesDescriptionEditor)).toEqual([true, true]);
    expect(["RESET", "SHOW_DETAIL", "NAVIGATE"].map(closesDescriptionEditor)).toEqual([
      false,
      false,
      false,
    ]);
  });
});
