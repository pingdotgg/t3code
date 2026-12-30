import * as Result from "effect/Result";
import { describe, expect, it } from "vite-plus/test";

import {
  decodeItemContentJson,
  decodeIterationChangesJson,
  decodeIterationsJson,
  decodePolicyChecksJson,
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

    const withApiUrl = (url: string) =>
      expectSuccess(
        decodePullRequestJson(
          asJson(pullRequest({ repository: { name: "web", project: { name: "platform" }, url } })),
        ),
      )?.location;
    expect(withApiUrl("https://dev.azure.com/acme/p1/_apis/git/repositories/r1")).toEqual({
      project: "platform",
      repository: "web",
      apiUrl: "https://dev.azure.com/acme/p1/_apis/git/repositories/r1",
    });
    expect(withApiUrl("https://acme.visualstudio.com/p1/_apis/git/repositories/r1")).toEqual({
      project: "platform",
      repository: "web",
      apiUrl: "https://acme.visualstudio.com/p1/_apis/git/repositories/r1",
    });
    // Only Azure DevOps Services is sent an Entra token; anything else is read through az.
    for (const url of [
      "http://tfs.local/_apis/git/repositories/r1",
      "https://tfs.example.com/tfs/c/p1/_apis/git/repositories/r1",
      "https://attacker.example/p1/_apis/git/repositories/r1",
      "https://dev.azure.com.attacker.example/acme/_apis/git/repositories/r1",
      "https://dev.azure.com@attacker.example/acme/_apis/git/repositories/r1",
      "https://user@dev.azure.com/acme/p1/_apis/git/repositories/r1",
      "https://dev.azure.com:8443/acme/p1/_apis/git/repositories/r1",
      "https://dev.azure.com/acme/p1/_apis/git/repositories/r1?x=1",
      "https://dev.azure.com/acme/p1/_apis/git/repositories/r1#x",
    ]) {
      expect(withApiUrl(url)).toEqual({ project: "platform", repository: "web" });
    }
  });

  // An open pull request's `updatedAt` is its creation date, so a REST spelling that sorts after
  // az's would keep the older reading and hide a later draft or ready change.
  it("gives one moment the same text whether REST or az reported it", () => {
    const datesOf = (input: Record<string, unknown>) => {
      const detail = expectSuccess(decodePullRequestJson(asJson(pullRequest(input))));
      return [detail?.createdAt, detail?.updatedAt, detail?.closedAt];
    };

    const created = "2026-11-12T00:38:36.133Z";
    for (const creationDate of [
      "2026-11-12T00:38:36.1332071Z",
      "2026-11-12T00:38:36.133207+00:00",
    ]) {
      expect(datesOf({ creationDate, closedDate: null })).toEqual([created, created, null]);
    }

    const closed = "2026-11-13T04:05:06.789Z";
    for (const closedDate of ["2026-11-13T04:05:06.7891234Z", "2026-11-13T04:05:06.789123+00:00"]) {
      expect(datesOf({ status: "completed", creationDate: created, closedDate })).toEqual([
        created,
        closed,
        closed,
      ]);
    }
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

  const decodeOne = (value: unknown, isDraft = false) =>
    expectSuccess(decodePolicyChecksJson(asJson([value]), { isDraft })).checks[0];

  it.each([["approved", "success"]])("reads a build evaluation %s as %s", (status, expected) => {
    expect(decodeOne(evaluation(status, { buildId: 21959 }))?.status).toBe(expected);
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
      name: "a review gate, which waits on people",
      configuration: { type: { id: "fa4e907d-c16b-4a4c-9dfa-4906e5d171dd" } },
    },
  ])("leaves out $name but still counts the row for paging", ({ configuration }) => {
    const row = evaluation("queued", null, {}, configuration);
    expect(expectSuccess(decodePolicyChecksJson(asJson([row]), { isDraft: false }))).toEqual({
      checks: [],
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
