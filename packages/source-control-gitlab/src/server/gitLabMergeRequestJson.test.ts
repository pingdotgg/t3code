import * as Result from "effect/Result";
import { describe, expect, it } from "vite-plus/test";

import {
  decodeAwardEmojiJson,
  decodeLabelPermissionJson,
  mergeReviewerStates,
  decodeGraphqlListSupportJson,
  decodeMergeRequestGraphqlListJson,
  decodeMergeRequestDetailJson,
  decodeMergeRequestDiffsJson,
  decodeMergeRequestListJson,
  decodeMergeRequestWatchFingerprintJson,
  decodeReferenceCandidatesJson,
  decodeNotesJson,
  decodeListStatesJson,
  decodePipelineStageChecksJson,
} from "./gitLabMergeRequestJson.ts";

function listJson(entries: ReadonlyArray<Record<string, unknown>>): string {
  return JSON.stringify(
    entries.map((entry) => ({
      iid: 1,
      title: "Add the merge requests page",
      web_url: "https://gitlab.com/acme/web/-/merge_requests/1",
      source_branch: "feat/page",
      target_branch: "main",
      created_at: "2026-07-01T00:00:00Z",
      updated_at: "2026-07-02T00:00:00Z",
      ...entry,
    })),
  );
}

function detailJson(entry: Record<string, unknown>): string {
  return JSON.stringify({
    iid: 1,
    title: "Add the merge requests page",
    web_url: "https://gitlab.com/acme/web/-/merge_requests/1",
    source_branch: "feat/page",
    target_branch: "main",
    created_at: "2026-07-01T00:00:00Z",
    updated_at: "2026-07-02T00:00:00Z",
    ...entry,
  });
}

function expectSuccess<A>(result: Result.Result<A, unknown>): A {
  expect(Result.isSuccess(result)).toBe(true);
  if (!Result.isSuccess(result)) throw new Error("expected a successful decode");
  return result.success;
}

describe("mergeReviewerStates", () => {
  it("keeps REST assignment when GraphQL only knows the reviewer as an approver", () => {
    const ada = { login: "ada", name: null, avatarUrl: null };
    for (const enriched of [
      undefined,
      [],
      [{ ...ada, isRequested: false, state: "approved" as const }],
    ]) {
      const merged = mergeReviewerStates([ada], enriched);
      expect(merged).toEqual([
        { ...ada, isRequested: true, ...(enriched?.length ? { state: "approved" } : {}) },
      ]);
    }
  });
});

describe("decodeMergeRequestListJson", () => {
  it("reads a merge request as a change request", () => {
    const batch = expectSuccess(
      decodeMergeRequestListJson(
        listJson([
          {
            iid: 42,
            author: { username: "bilal", name: "Bilal" },
            state: "opened",
            merge_status: "can_be_merged",
            draft: false,
            reviewers: [{ username: "julius" }],
            labels: ["backend", "  "],
          },
          {
            iid: 43,
            labels: [
              { name: "bug", color: "#E24329", description: "Something is broken" },
              { name: " ", color: "#000000" },
            ],
          },
        ]),
      ),
    );

    expect(batch.items).toHaveLength(2);
    expect(batch.items[0]).toMatchObject({
      number: 42,
      author: { login: "bilal", name: "Bilal" },
      headBranch: "feat/page",
      baseBranch: "main",
      state: "open",
      isDraft: false,
      mergeability: "mergeable",
      reviewRequestLogins: ["julius"],
      labels: [{ name: "backend", color: null }],
    });
    expect(batch.items[1]?.labels).toEqual([
      { name: "bug", color: "#E24329", description: "Something is broken" },
    ]);
  });
});

describe("decodeMergeRequestDetailJson", () => {
  it("preserves a required rebase while CI is running or successful", () => {
    for (const status of ["running", "success"]) {
      const detail = expectSuccess(
        decodeMergeRequestDetailJson(
          detailJson({
            merge_status: "can_be_merged",
            detailed_merge_status: "need_rebase",
            has_conflicts: false,
            head_pipeline: { status },
          }),
        ),
      );
      expect(detail.rebaseRequired).toBe(true);
      expect(detail.mergeability).toBe("mergeable");
    }
  });

  it("reads the description, file count and pipeline", () => {
    const detail = expectSuccess(
      decodeMergeRequestDetailJson(
        detailJson({
          description: "Ships the page.",
          changes_count: "3",
          reviewers: [{ username: "julius", name: "Julius" }],
          head_pipeline: {
            status: "success",
            web_url: "https://gitlab.com/acme/web/-/pipelines/9",
            source: "merge_request_event",
          },
        }),
      ),
    );

    expect(detail.body).toBe("Ships the page.");
    expect(detail.changedFiles).toBe(3);
    expect(detail.reviewers).toEqual([{ login: "julius", name: "Julius", avatarUrl: null }]);
    expect(detail.checks).toEqual([
      {
        name: "Pipeline",
        status: "success",
        description: "merge_request_event",
        url: "https://gitlab.com/acme/web/-/pipelines/9",
      },
    ]);
  });

  it("reads either auto-merge field, and says nothing where GitLab named neither", () => {
    const armed = (entry: Record<string, unknown>) =>
      expectSuccess(decodeMergeRequestDetailJson(detailJson(entry))).autoMergeEnabled;

    expect(armed({ merge_when_pipeline_succeeds: true })).toBe(true);
    expect(armed({ auto_merge_enabled: true })).toBe(true);
    expect(armed({ merge_when_pipeline_succeeds: false })).toBe(false);
    expect(armed({})).toBeUndefined();
  });
});

describe("decodePipelineStageChecksJson", () => {
  function stagesJson(
    stages: ReadonlyArray<Record<string, unknown> | null> | null,
    hasNextPage = false,
    projectId?: string,
  ): string {
    return JSON.stringify({
      data: {
        project: {
          mergeRequest: {
            headPipeline:
              stages === null
                ? null
                : {
                    path: "/fork/web/-/pipelines/9",
                    ...(projectId === undefined ? {} : { project: { id: projectId } }),
                    stages: { nodes: stages, pageInfo: { hasNextPage } },
                  },
          },
        },
      },
    });
  }

  it("shows every job under its stage", () => {
    const checks = expectSuccess(
      decodePipelineStageChecksJson(
        stagesJson([
          {
            name: "build",
            status: "success",
            jobs: {
              nodes: [
                { name: "compile", status: "FAILED", retried: true, webPath: "/acme/web/-/jobs/1" },
                {
                  name: "compile",
                  status: "SUCCESS",
                  detailedStatus: { label: "passed" },
                  webPath: "/acme/web/-/jobs/2",
                },
              ],
            },
          },
          {
            name: "test",
            status: "failed",
            jobs: {
              nodes: [
                {
                  name: "unit",
                  status: "FAILED",
                  allowFailure: false,
                  webPath: "/acme/web/-/jobs/3",
                },
                {
                  name: "lint",
                  status: "FAILED",
                  allowFailure: true,
                  webPath: "/acme/web/-/jobs/4",
                },
                { name: "slow", status: "CANCELED", webPath: "/acme/web/-/jobs/5" },
                {
                  name: "flaky",
                  status: "CANCELED",
                  allowFailure: true,
                  webPath: "/acme/web/-/jobs/8",
                },
                { name: "e2e", status: "RUNNING", webPath: "/acme/web/-/jobs/6" },
              ],
            },
          },
          {
            name: "deploy",
            status: "manual",
            jobs: { nodes: [{ name: "release", status: "MANUAL", webPath: "/acme/web/-/jobs/7" }] },
          },
        ]),
        "https://gitlab.example.com",
      ),
    );

    expect(checks?.map((check) => [check.name, check.status, check.url])).toEqual([
      ["build / compile", "success", "https://gitlab.example.com/acme/web/-/jobs/2"],
      ["test / unit", "failure", "https://gitlab.example.com/acme/web/-/jobs/3"],
      ["test / lint", "neutral", "https://gitlab.example.com/acme/web/-/jobs/4"],
      ["test / slow", "cancelled", "https://gitlab.example.com/acme/web/-/jobs/5"],
      ["test / flaky", "neutral", "https://gitlab.example.com/acme/web/-/jobs/8"],
      ["test / e2e", "pending", "https://gitlab.example.com/acme/web/-/jobs/6"],
      ["deploy / release", "neutral", "https://gitlab.example.com/acme/web/-/jobs/7"],
    ]);
    expect(checks?.[0]?.description).toBe("passed");
  });
});

describe("decodeNotesJson", () => {
  it("keeps comments and drops GitLab's own activity notes", () => {
    const notes = expectSuccess(
      decodeNotesJson(
        JSON.stringify([
          {
            id: 1,
            body: "assigned to @bilal",
            system: true,
            created_at: "2026-07-01T00:00:00Z",
          },
          {
            id: 2,
            body: "Looks good.",
            author: { username: "julius" },
            created_at: "2026-07-02T00:00:00Z",
          },
          { id: 3, body: "   ", created_at: "2026-07-03T00:00:00Z" },
        ]),
      ),
    );

    expect(notes.comments).toHaveLength(1);
    expect(notes.comments[0]).toMatchObject({
      id: "2",
      kind: "issue-comment",
      body: "Looks good.",
    });
    expect(notes.rawCount).toBe(3);
  });

  it("reads a line note as a review comment on its file", () => {
    const notes = expectSuccess(
      decodeNotesJson(
        JSON.stringify([
          {
            id: 7,
            type: "DiffNote",
            body: "Rename this.",
            created_at: "2026-07-02T00:00:00Z",
            position: { new_path: "src/app.ts", old_path: "src/old.ts" },
          },
        ]),
      ),
    );

    expect(notes.comments[0]).toMatchObject({ kind: "review-comment", path: "src/app.ts" });
  });
});

describe("decodeMergeRequestDiffsJson", () => {
  it("assembles a unified patch GitLab does not return", () => {
    const result = expectSuccess(
      decodeMergeRequestDiffsJson(
        JSON.stringify([
          {
            old_path: "src/app.ts",
            new_path: "src/app.ts",
            diff: "@@ -1 +1 @@\n-old\n+new\n",
          },
        ]),
      ),
    );

    expect(result.patch).toBe(
      [
        "diff --git a/src/app.ts b/src/app.ts",
        "--- a/src/app.ts",
        "+++ b/src/app.ts",
        "@@ -1 +1 @@",
        "-old",
        "+new",
        "",
      ].join("\n"),
    );
    expect(result.truncated).toBe(false);
  });

  it("points a new file at /dev/null on the left and a deleted file on the right", () => {
    const result = expectSuccess(
      decodeMergeRequestDiffsJson(
        JSON.stringify([
          {
            old_path: "src/new.ts",
            new_path: "src/new.ts",
            new_file: true,
            b_mode: "100755",
            diff: "@@ -0,0 +1 @@\n+hello\n",
          },
          {
            old_path: "src/gone.ts",
            new_path: "src/gone.ts",
            deleted_file: true,
            diff: "@@ -1 +0,0 @@\n-bye\n",
          },
        ]),
      ),
    );

    expect(result.patch).toContain("new file mode 100755");
    expect(result.patch).toContain("--- /dev/null");
    expect(result.patch).toContain("deleted file mode 100644");
    expect(result.patch).toContain("+++ /dev/null");
  });
});

describe("decodeAwardEmojiJson", () => {
  it("reads MR-level awards, keys per-note awards by the REST id inside their gid, ignores an award outside the eight, and collects bot note authors", () => {
    const result = expectSuccess(
      decodeAwardEmojiJson(
        JSON.stringify({
          data: {
            currentUser: { username: "bilal" },
            project: {
              mergeRequest: {
                awardEmoji: {
                  nodes: [
                    { name: "thumbsup", user: { username: "bilal" } },
                    { name: "thumbsup", user: { username: "julius" } },
                  ],
                },
                notes: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [
                    {
                      id: "gid://gitlab/DiffNote/42",
                      author: { username: "julius", bot: false },
                      awardEmoji: { nodes: [{ name: "heart", user: { username: "julius" } }] },
                    },
                    {
                      id: "gid://gitlab/Note/7",
                      author: { username: "project_278964_bot_89f97e2c", bot: true },
                      awardEmoji: {
                        nodes: [{ name: "partyparrot", user: { username: "bilal" } }],
                      },
                    },
                  ],
                },
              },
            },
          },
        }),
      ),
    );

    expect(result.reactions).toEqual([
      { content: "thumbs-up", count: 2, actors: ["julius"], viewerHasReacted: true },
    ]);
    expect([...result.reactionsByNoteId]).toEqual([
      ["42", [{ content: "heart", count: 1, actors: ["julius"], viewerHasReacted: false }]],
    ]);
    expect([...result.botLogins]).toEqual(["project_278964_bot_89f97e2c"]);
    expect(result.nextCursor).toBeNull();
  });
});

describe("decodeListStatesJson", () => {
  const statesOf = (enterprise: boolean | null, nodes: ReadonlyArray<unknown>) =>
    expectSuccess(
      decodeListStatesJson(
        JSON.stringify({
          data: {
            metadata: enterprise === null ? null : { enterprise },
            project: { mergeRequests: { nodes } },
          },
        }),
      ),
    );
  const approvedBy = (...usernames: ReadonlyArray<string>) => ({
    nodes: usernames.map((username) => ({ username })),
  });
  const reviewers = (...reviewStates: ReadonlyArray<string>) => ({
    nodes: reviewStates.map((reviewState) => ({ mergeRequestInteraction: { reviewState } })),
  });

  it.each([
    {
      reading: "an approval short of Enterprise approval rules",
      enterprise: true,
      approval: { approved: false, approvedBy: approvedBy("GitLabDuo") },
      decision: "review-required",
    },
    {
      reading: "Enterprise approval rules met",
      enterprise: true,
      approval: { approved: true, approvedBy: approvedBy("julius") },
      decision: "approved",
    },
    {
      reading: "Enterprise without approval rules or approvals",
      enterprise: true,
      approval: { approved: true, approvedBy: approvedBy() },
      decision: null,
    },
    {
      reading: "Community Edition without approvals",
      enterprise: false,
      approval: { approved: false, approvedBy: approvedBy() },
      decision: null,
    },
    {
      reading: "a reviewer requesting changes after another approved",
      enterprise: true,
      approval: {
        approved: true,
        approvedBy: approvedBy("julius"),
        reviewers: reviewers("APPROVED", "REQUESTED_CHANGES"),
      },
      decision: "changes-requested",
    },
  ])("reads $reading as $decision", ({ enterprise, approval, decision }) => {
    expect([...statesOf(enterprise, [{ iid: "7", ...approval }])]).toEqual([
      [7, { reviewDecision: decision, checksState: null }],
    ]);
  });

  it.each([
    { pipeline: { status: "SUCCESS" }, checksState: "passing" },
    { pipeline: { status: "FAILED" }, checksState: "failing" },
    { pipeline: { status: "RUNNING" }, checksState: "pending" },
    { pipeline: { status: "MANUAL" }, checksState: null },
  ])(
    "reads a $pipeline.status head pipeline as $checksState checks",
    ({ pipeline, checksState }) => {
      expect([
        ...statesOf(false, [
          { iid: "7", approved: false, approvedBy: approvedBy(), headPipeline: pipeline },
        ]),
      ]).toEqual([[7, { reviewDecision: null, checksState }]]);
    },
  );
});

describe("decodeReferenceCandidatesJson", () => {
  it("prefixes merge requests with ! and skips malformed entries", () => {
    const raw = JSON.stringify([
      { iid: 5, title: "Ship it", state: "merged" },
      { iid: 6, title: "Draft", state: "opened" },
      { iid: 7, title: "Locked", state: "locked" },
      { title: "No iid", state: "opened" },
    ]);
    const decoded = decodeReferenceCandidatesJson(raw, "change-request");
    expect(Result.isSuccess(decoded) && decoded.success).toEqual({
      items: [
        { reference: "!5", kind: "change-request", number: 5, title: "Ship it", state: "merged" },
        { reference: "!6", kind: "change-request", number: 6, title: "Draft", state: "open" },
        { reference: "!7", kind: "change-request", number: 7, title: "Locked", state: "closed" },
      ],
      rawCount: 4,
    });
    const issues = decodeReferenceCandidatesJson(raw, "issue");
    expect(Result.isSuccess(issues) && issues.success.items[0]?.reference).toBe("#5");
  });
});

describe("decodeMergeRequestGraphqlListJson", () => {
  it("reads a row and its review state in one page, counting rows it cannot read", () => {
    const page = expectSuccess(
      decodeMergeRequestGraphqlListJson(
        JSON.stringify({
          data: {
            metadata: { enterprise: false },
            project: {
              mergeRequests: {
                pageInfo: { hasNextPage: true, endCursor: "eyJpZCI6IjcifQ" },
                nodes: [
                  {
                    iid: "7",
                    title: "Add the merge requests page",
                    webUrl: "https://gitlab.com/acme/web/-/merge_requests/7",
                    state: "opened",
                    draft: true,
                    createdAt: "2026-07-01T00:00:00Z",
                    updatedAt: "2026-07-02T00:00:00Z",
                    sourceBranch: "feat/page",
                    targetBranch: "main",
                    conflicts: true,
                    mergeStatusEnum: "CHECKING",
                    author: {
                      username: "bilal",
                      name: "Bilal",
                      avatarUrl: "/uploads/-/system/user/avatar/42/avatar.png?v=1",
                    },
                    labels: { nodes: [{ title: "bug", color: "#E24329", description: null }] },
                    approved: false,
                    approvedBy: { nodes: [] },
                    reviewers: {
                      nodes: [
                        {
                          username: "julius",
                          mergeRequestInteraction: { reviewState: "REQUESTED_CHANGES" },
                        },
                      ],
                    },
                    headPipeline: { status: "FAILED" },
                  },
                  { iid: "8" },
                ],
              },
            },
          },
        }),
      ),
    );

    expect(page.items).toEqual([
      expect.objectContaining({
        number: 7,
        author: {
          login: "bilal",
          name: "Bilal",
          avatarUrl: "https://gitlab.com/uploads/-/system/user/avatar/42/avatar.png?v=1",
        },
        state: "open",
        isDraft: true,
        mergeability: "conflicting",
        reviewRequestLogins: ["julius"],
        labels: [{ name: "bug", color: "#E24329", description: null }],
      }),
    ]);
    expect([...page.states]).toEqual([
      [7, { reviewDecision: "changes-requested", checksState: "failing" }],
    ]);
    expect(page).toMatchObject({ rawCount: 2, hasNextPage: true, endCursor: "eyJpZCI6IjcifQ" });
  });
});

describe("decodeGraphqlListSupportJson", () => {
  it.each([
    { version: "17.8.4", supported: false },
    { version: "17.9.0", supported: true },
    { version: "19.6.0-pre", supported: true },
  ])("reads GitLab $version as supported: $supported", ({ version, supported }) => {
    expect(
      expectSuccess(
        decodeGraphqlListSupportJson(JSON.stringify({ data: { metadata: { version } } })),
      ),
    ).toBe(supported);
  });
});

describe("decodeMergeRequestWatchFingerprintJson", () => {
  const pipeline = (status: string, downstream: string, failed = 0, moreBridges = false) => ({
    id: "gid://gitlab/Ci::Pipeline/9",
    status,
    succeeded: { count: 3 },
    failed: { count: failed },
    stopped: { count: 0 },
    jobs: {
      pageInfo: { hasNextPage: moreBridges },
      nodes: [
        {
          name: "deploy",
          status,
          downstreamPipeline: { id: "gid://gitlab/Ci::Pipeline/10", status: downstream },
        },
      ],
    },
  });
  const edit = (at: string, resolved = false) => ({
    lastEditedAt: at,
    lastEditedBy: { username: "reviewer" },
    resolved,
  });
  const read = (overrides: Record<string, unknown>) =>
    expectSuccess(
      decodeMergeRequestWatchFingerprintJson(
        JSON.stringify({
          data: {
            project: {
              mergeRequest: {
                state: "opened",
                mergeStatusEnum: "CAN_BE_MERGED",
                detailedMergeStatus: "MERGEABLE",
                conflicts: false,
                diffHeadSha: "a".repeat(40),
                userPermissions: { updateMergeRequest: true },
                headPipeline: pipeline("RUNNING", "RUNNING"),
                userNotesCount: 2,
                notes: {
                  nodes: [
                    edit("2026-07-02T00:00:00Z"),
                    { lastEditedAt: null, lastEditedBy: null, resolved: null },
                    edit("2026-07-01T00:00:00Z"),
                  ],
                },
                ...overrides,
              },
            },
          },
        }),
      ),
    );

  // A remarks change makes the watch reread every comment, so pipeline progress must not touch it.
  it("moves pipeline progress into status and comment edits into remarks", () => {
    const base = read({});
    const passed = read({ headPipeline: pipeline("SUCCESS", "RUNNING") });
    const downstreamPassed = read({ headPipeline: pipeline("SUCCESS", "SUCCESS") });
    const jobFailed = read({ headPipeline: pipeline("RUNNING", "RUNNING", 1) });
    const edited = read({ notes: { nodes: [edit("2026-07-03T00:00:00Z")] } });
    // Resolving a thread restamps its notes without an edit, so it must not reread comments.
    const resolved = read({
      notes: { nodes: [edit("2026-07-02T00:00:00Z"), edit("2026-07-03T00:00:00Z", true)] },
    });

    const reviewing = read({
      reviewers: {
        nodes: [
          {
            id: "gid://gitlab/User/5",
            username: "duo",
            mergeRequestInteraction: { reviewState: "REVIEW_STARTED" },
          },
        ],
      },
    });
    const approved = read({
      approvedBy: { nodes: [{ id: "gid://gitlab/User/5", username: "duo" }] },
    });
    const assignedApprover = read({
      reviewers: { nodes: [{ id: "gid://gitlab/User/5", username: "duo" }] },
      approvedBy: { nodes: [{ id: "gid://gitlab/User/5", username: "duo" }] },
    });
    expect(reviewing?.status).not.toBe(base?.status);
    expect(reviewing?.remarks).not.toBe(base?.remarks);
    expect(approved?.status).not.toBe(base?.status);
    expect(assignedApprover?.status).not.toBe(approved?.status);
    expect(assignedApprover?.remarks).not.toBe(approved?.remarks);
    expect(base?.remarks).toBe("2 2026-07-02T00:00:00Z");
    expect(passed?.status).not.toBe(base?.status);
    expect(downstreamPassed?.status).not.toBe(passed?.status);
    expect(jobFailed?.status).not.toBe(base?.status);
    expect(passed?.remarks).toBe(base?.remarks);
    expect(edited?.status).toBe(base?.status);
    expect(edited?.remarks).not.toBe(base?.remarks);
    expect(resolved?.remarks).toBe(base?.remarks);
    expect(read({ userNotesCount: 3 })?.remarks).not.toBe(base?.remarks);
    // A target branch moving on leaves merge_status at can_be_merged on fast-forward projects.
    expect(read({ detailedMergeStatus: "NEED_REBASE" })?.status).not.toBe(base?.status);
  });
});

it("resolves relative reviewer avatars against the merge request URL", () => {
  const result = expectSuccess(
    decodeLabelPermissionJson(
      JSON.stringify({
        data: {
          project: {
            mergeRequest: {
              userPermissions: { adminMergeRequest: true },
              reviewers: { nodes: [{ username: "ada", avatarUrl: "/uploads/ada.png" }] },
              approvedBy: { nodes: [{ username: "linus", avatarUrl: " /uploads/linus.png " }] },
            },
          },
        },
      }),
      "https://gitlab.example.com/acme/web/-/merge_requests/7",
    ),
  );
  expect(result.reviewers?.map((reviewer) => reviewer.avatarUrl)).toEqual([
    "https://gitlab.example.com/uploads/ada.png",
    "https://gitlab.example.com/uploads/linus.png",
  ]);
});

it("reads current approvals and active Duo reviews with stable reviewer identities", () => {
  const result = expectSuccess(
    decodeLabelPermissionJson(
      JSON.stringify({
        data: {
          project: {
            mergeRequest: {
              userPermissions: { adminMergeRequest: true },
              reviewers: {
                nodes: [
                  {
                    id: "gid://gitlab/User/5",
                    username: "duo",
                    name: "GitLab Duo",
                    bot: true,
                    mergeRequestInteraction: { reviewState: "REVIEW_STARTED" },
                  },
                  {
                    id: "gid://gitlab/User/6",
                    username: "ada",
                    mergeRequestInteraction: { reviewState: "APPROVED" },
                  },
                  {
                    id: "gid://gitlab/User/7",
                    username: "grace",
                    mergeRequestInteraction: { reviewState: "REQUESTED_CHANGES" },
                  },
                ],
              },
              approvedBy: {
                nodes: [
                  { id: "gid://gitlab/User/6", username: "Ada" },
                  { id: "gid://gitlab/User/8", username: "linus" },
                ],
              },
            },
          },
        },
      }),
    ),
  );
  expect(result.reviewers).toMatchObject([
    { id: "5", login: "duo", isBot: true, isRequested: true, state: "reviewing" },
    { id: "6", login: "ada", isRequested: true, state: "approved" },
    { id: "7", login: "grace", isRequested: true, state: "changes-requested" },
    { id: "8", login: "linus", isRequested: false, state: "approved" },
  ]);
});
