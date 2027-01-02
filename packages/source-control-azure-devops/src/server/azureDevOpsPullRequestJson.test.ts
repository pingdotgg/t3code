import * as Result from "effect/Result";
import { describe, expect, it } from "vite-plus/test";

import {
  decodeItemContentJson,
  decodeIterationChangesJson,
  decodeIterationsJson,
  decodePolicyChecksJson,
  joinPolicyCheckPages,
  decodePullRequestJson,
  decodePullRequestListJson,
  decodeThreadsJson,
} from "./azureDevOpsPullRequestJson.ts";

const REST_URL =
  "https://dev.azure.com/acme/_apis/git/repositories/6f9c9b7f-0000-0000-0000-000000000000/pullRequests/42";

function pullRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    pullRequestId: 42,
    title: "Add the change requests page",
    description: "Ships the page.",
    status: "active",
    isDraft: false,
    mergeStatus: "succeeded",
    createdBy: { displayName: "Bilal Hassan", uniqueName: "bilal@acme.dev" },
    sourceRefName: "refs/heads/feat/page",
    targetRefName: "refs/heads/main",
    creationDate: "2026-07-01T00:00:00Z",
    url: REST_URL,
    repository: { name: "web", project: { name: "platform" } },
    ...overrides,
  };
}

function expectSuccess<A>(result: Result.Result<A, unknown>): A {
  expect(Result.isSuccess(result)).toBe(true);
  if (!Result.isSuccess(result)) throw new Error("expected a successful decode");
  return result.success;
}

const asJson = (value: unknown) => JSON.stringify(value);

describe("decodePullRequestListJson", () => {
  it("reads a pull request as a change request", () => {
    const batch = expectSuccess(
      decodePullRequestListJson(
        asJson([
          pullRequest({
            labels: [{ id: "4f1c", name: "release-1.0", active: true, url: null }],
          }),
        ]),
      ),
    );

    expect(batch.items).toHaveLength(1);
    expect(batch.items[0]).toMatchObject({
      number: 42,
      title: "Add the change requests page",
      author: { login: "bilal@acme.dev", name: "Bilal Hassan" },
      headBranch: "feat/page",
      baseBranch: "main",
      state: "open",
      isDraft: false,
      mergeability: "mergeable",
      labels: [{ name: "release-1.0" }],
    });
  });

  it("assembles a browser url when Azure reports no web link", () => {
    const batch = expectSuccess(decodePullRequestListJson(asJson([pullRequest()])));

    expect(batch.items[0]?.url).toBe("https://dev.azure.com/acme/platform/_git/web/pullrequest/42");
  });
});

describe("decodePullRequestJson", () => {
  it("works out where the repository lives from what Azure returned", () => {
    const detail = expectSuccess(decodePullRequestJson(asJson(pullRequest())));

    expect(detail?.location).toEqual({ project: "platform", repository: "web" });
  });
});

describe("decodeThreadsJson", () => {
  it("takes every real comment of every thread, oldest first", () => {
    const comments = expectSuccess(
      decodeThreadsJson(
        asJson({
          value: [
            {
              id: 2,
              comments: [
                {
                  id: 1,
                  content: "Second remark.",
                  author: { displayName: "Julius", uniqueName: "julius@acme.dev" },
                  publishedDate: "2026-07-03T00:00:00Z",
                },
              ],
            },
            {
              id: 1,
              comments: [
                { id: 1, content: "Bilal voted", commentType: "system", publishedDate: "x" },
                {
                  id: 2,
                  content: "First remark.",
                  author: { displayName: "Bilal", uniqueName: "bilal@acme.dev" },
                  publishedDate: "2026-07-02T00:00:00Z",
                },
              ],
            },
          ],
        }),
      ),
    );

    expect(comments.map((comment) => comment.body)).toEqual(["First remark.", "Second remark."]);
    expect(comments[0]).toMatchObject({
      kind: "issue-comment",
      author: { login: "bilal@acme.dev" },
    });
  });

  it("reads a thread pinned to a file as a review comment on the path its diff uses", () => {
    const comments = expectSuccess(
      decodeThreadsJson(
        asJson({
          value: [
            {
              id: 3,
              threadContext: { filePath: "/src/app.ts" },
              comments: [{ id: 1, content: "Rename this.", publishedDate: "2026-07-02T00:00:00Z" }],
            },
          ],
        }),
      ),
    );

    expect(comments[0]).toMatchObject({ kind: "review-comment", path: "src/app.ts" });
  });
});

describe("decodeIterationsJson", () => {
  const iteration = (id: number, head: string, base: string) => ({
    id,
    sourceRefCommit: { commitId: head },
    commonRefCommit: { commitId: base },
    targetRefCommit: { commitId: base },
  });

  it("reads every push in order, oldest first", () => {
    const iterations = expectSuccess(
      decodeIterationsJson(
        asJson({ value: [iteration(2, "bbb", "base"), iteration(1, "aaa", "base")] }),
      ),
    );

    expect(iterations.map((entry) => entry.id)).toEqual([1, 2]);
    expect(iterations.at(-1)).toEqual({ id: 2, headCommit: "bbb", mergeBaseCommit: "base" });
  });
});

describe("decodeIterationChangesJson", () => {
  it("names each changed file without the slash Azure leads its paths with", () => {
    const page = expectSuccess(
      decodeIterationChangesJson(
        asJson({
          changeEntries: [
            { changeType: "add", item: { path: "/DEMO.md", objectId: "ec00" } },
            {
              changeType: "edit",
              item: { path: "/README.md", objectId: "8f80", originalObjectId: "0ca4" },
            },
            { changeType: "delete", item: { path: "/OLD.md", originalObjectId: "1111" } },
            // Azure names a deleted file only where it came from.
            {
              changeType: "delete",
              originalPath: "/GONE.md",
              item: { path: null, objectId: "2222", originalObjectId: "2222" },
            },
            { changeType: "delete", sourceServerItem: "/src/gone.ts", item: { objectId: null } },
            { changeType: "delete", item: { originalObjectId: "3333" } },
            { changeType: "edit", originalPath: "/LOST.md", item: { objectId: "4444" } },
          ],
        }),
      ),
    );

    expect(
      page.changes.map((change) => [
        change.path,
        change.oldPath,
        change.changeKind,
        change.objectId,
      ]),
    ).toEqual([
      ["DEMO.md", "DEMO.md", "new", "ec00"],
      ["README.md", "README.md", "change", "8f80"],
      ["OLD.md", "OLD.md", "deleted", null],
      ["GONE.md", "GONE.md", "deleted", null],
      ["src/gone.ts", "src/gone.ts", "deleted", null],
    ]);
  });

  it("reads a rename as one file that moved, and says whether it also changed", () => {
    const page = expectSuccess(
      decodeIterationChangesJson(
        asJson({
          changeEntries: [
            {
              changeType: "rename",
              sourceServerItem: "/docs/old.md",
              item: { path: "/docs/new.md", objectId: "aaaa", originalObjectId: "aaaa" },
            },
            {
              changeType: "edit, rename",
              sourceServerItem: "/src/old.ts",
              item: { path: "/src/new.ts", objectId: "bbbb", originalObjectId: "cccc" },
            },
          ],
        }),
      ),
    );

    expect(page.changes).toEqual([
      {
        path: "docs/new.md",
        oldPath: "docs/old.md",
        changeKind: "rename-pure",
        objectId: "aaaa",
        originalObjectId: "aaaa",
      },
      {
        path: "src/new.ts",
        oldPath: "src/old.ts",
        changeKind: "rename-changed",
        objectId: "bbbb",
        originalObjectId: "cccc",
      },
    ]);
  });

  it("drops the folders Azure lists alongside the files that changed", () => {
    const page = expectSuccess(
      decodeIterationChangesJson(
        asJson({
          changeEntries: [
            { changeType: "add", item: { path: "/docs", isFolder: true, gitObjectType: "tree" } },
            { changeType: "add", item: { path: "/docs/page.md", objectId: "dddd" } },
          ],
        }),
      ),
    );

    expect(page.changes.map((change) => change.path)).toEqual(["docs/page.md"]);
  });
});

describe("what az devops invoke answers with", () => {
  it("reads a text file whose content type Azure calls a stream", () => {
    expect(
      expectSuccess(
        decodeItemContentJson(
          asJson({
            path: "/README.md",
            objectId: "8f8047a49",
            gitObjectType: "blob",
            content: "# T3Demo\n",
            contentMetadata: {
              contentType: "application/octet-stream",
              encoding: 65001,
              extension: "md",
              fileName: "README.md",
            },
            continuation_token: null,
          }),
        ),
      ),
    ).toEqual({ contents: "# T3Demo\n", isBinary: false });
  });
});

describe("decodePolicyChecksJson", () => {
  const BUILD_TYPE = "0609b952-1397-4640-95ec-e00a01b2c241";
  const STATUS_TYPE = "cbdc66da-9728-4af8-aada-9a5a32e4a226";
  const CONFIGURATION_URL =
    "https://dev.azure.com/acme/6f9c9b7f-0000-0000-0000-000000000000/_apis/policy/configurations/54";

  const evaluation = (
    status: string,
    context: Record<string, unknown> | null,
    settings: Record<string, unknown> = { displayName: "PR validation" },
    configuration: Record<string, unknown> = {},
  ) => ({
    status,
    context,
    configuration: {
      url: CONFIGURATION_URL,
      isBlocking: true,
      type: { id: BUILD_TYPE, displayName: "Build" },
      settings,
      ...configuration,
    },
  });

  const decodePage = (values: ReadonlyArray<unknown>, isDraft = false) =>
    expectSuccess(decodePolicyChecksJson(asJson(values), { isDraft }));
  const decodeOne = (value: unknown, isDraft = false) => {
    const page = decodePage([value], isDraft);
    return [...page.checks, ...page.metPolicies][0];
  };

  it.each([["approved", "success"]])("reads a build evaluation %s as %s", (status, expected) => {
    expect(decodeOne(evaluation(status, { buildId: 21959 }))?.status).toBe(expected);
  });

  it("shows a blocking reviewer policy, required only while unmet", () => {
    const reviewers = (status: string, configuration: Record<string, unknown> = {}) =>
      evaluation(
        status,
        null,
        {},
        {
          type: { id: "fd2167ab-b0be-447a-8ec8-39368250530e", displayName: "Required reviewers" },
          ...configuration,
        },
      );
    expect(decodeOne(reviewers("queued"))).toMatchObject({
      name: "Required reviewers",
      status: "action-required",
      required: true,
    });
    expect(decodeOne(reviewers("rejected"))?.status).toBe("failure");
    // Dropping the row on approval would leave a watch holding on its name.
    expect(decodeOne(reviewers("approved"))).toMatchObject({ status: "success", required: false });
    expect(decodeOne(reviewers("notApplicable"))).toMatchObject({
      status: "skipped",
      required: false,
    });
    expect(decodeOne(reviewers("queued", { isBlocking: false }))).toBeUndefined();
  });

  it("lists a met reviewer policy only beside other checks", () => {
    const approved = evaluation(
      "approved",
      null,
      {},
      { type: { id: "c6a1889d-b943-4856-b76f-9e46bb6b0df2", displayName: "Comment requirements" } },
    );
    // Alone it would read as CI that passed before any build registered.
    expect(joinPolicyCheckPages([decodePage([approved])])).toEqual([]);
    expect(
      joinPolicyCheckPages([decodePage([evaluation("running", null)]), decodePage([approved])]).map(
        (check) => check.name,
      ),
    ).toEqual(["PR validation", "Comment requirements"]);
  });

  it("names a reviewer policy by its configuration id, so the name survives a sibling policy", () => {
    const reviewers = (id: number, status: string) =>
      evaluation(
        status,
        null,
        {},
        {
          id,
          type: { id: "fd2167ab-b0be-447a-8ec8-39368250530e", displayName: "Required reviewers" },
        },
      );
    const page = expectSuccess(
      decodePolicyChecksJson(asJson([reviewers(7, "rejected"), reviewers(9, "queued")]), {
        isDraft: false,
      }),
    );
    expect(page.checks.map((check) => check.name)).toEqual([
      "Required reviewers #7",
      "Required reviewers #9",
    ]);
    expect(decodeOne(reviewers(7, "rejected"))?.name).toBe("Required reviewers #7");
  });

  it("links a build to its results page, in the project the policy belongs to", () => {
    expect(decodeOne(evaluation("running", { buildId: 21959 }))).toEqual({
      name: "PR validation",
      status: "pending",
      description: null,
      url: "https://dev.azure.com/acme/6f9c9b7f-0000-0000-0000-000000000000/_build/results?buildId=21959",
      required: true,
    });
  });

  it("reads a status policy, which reports an external service's verdict", () => {
    expect(
      decodeOne(
        evaluation(
          "rejected",
          null,
          { defaultDisplayName: "SonarCloud", statusName: "gate" },
          {
            type: { id: STATUS_TYPE, displayName: "Status" },
          },
        ),
      ),
    ).toMatchObject({ name: "SonarCloud", status: "failure", url: null });
  });

  // Both arrive as `queued`; a spinner would never stop on either.
  it.each([
    {
      name: "an expired build",
      value: evaluation("queued", { buildId: 21919, isExpired: true }),
    },
  ])("asks for action on $name", ({ value }) => {
    const check = decodeOne(value);
    expect(check?.status).toBe("action-required");
    expect(check?.description).not.toBeNull();
  });

  it.each([
    {
      name: "a merge strategy policy",
      configuration: { type: { id: "fa4e907d-c16b-4a4c-9dfa-4916e5d171ab" } },
    },
  ])("leaves out $name but still counts the row for paging", ({ configuration }) => {
    const row = evaluation("queued", null, {}, configuration);
    expect(expectSuccess(decodePolicyChecksJson(asJson([row]), { isDraft: false }))).toEqual({
      checks: [],
      metPolicies: [],
      forbiddenMergeStrategies: [],
      rawCount: 1,
    });
  });

  it.each([
    {
      name: "a blocking policy",
      configuration: {},
      expected: ["noFastForward", "squash", "rebase"],
    },
    { name: "an optional policy", configuration: { isBlocking: false }, expected: [] },
  ])("reads the merge types $name forbids", ({ configuration, expected }) => {
    const row = evaluation(
      "rejected",
      null,
      { allowRebaseMerge: true },
      {
        type: { id: "fa4e907d-c16b-4a4c-9dfa-4916e5d171ab" },
        ...configuration,
      },
    );
    const page = expectSuccess(decodePolicyChecksJson(asJson([row]), { isDraft: false }));
    expect(page.forbiddenMergeStrategies).toEqual(expected);
    expect(page.checks).toEqual([]);
  });
});
