import { afterEach, assert, expect, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { SourceControlProviderKind } from "@t3tools/contracts";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";

import * as BitbucketApi from "./BitbucketApi.ts";
import * as BitbucketPullRequestApi from "./BitbucketPullRequestApi.ts";

const mockedRequest = vi.fn<BitbucketApi.BitbucketApi["Service"]["request"]>();

const layer = it.layer(
  BitbucketPullRequestApi.layer.pipe(
    Layer.provide(
      Layer.mock(BitbucketApi.BitbucketApi)({
        request: mockedRequest,
      }),
    ),
  ),
);

function response(body: string) {
  return { body, truncated: false };
}

function page(count: number, firstNumber: number, next?: string): string {
  return JSON.stringify({
    pagelen: 50,
    size: count,
    values: Array.from({ length: count }, (_, index) => ({
      id: firstNumber + index,
      title: `Pull request ${firstNumber + index}`,
      state: "OPEN",
      created_on: "2026-06-16T05:04:32+00:00",
      updated_on: "2026-06-16T05:04:33+00:00",
      source: { branch: { name: "feat/page" } },
      destination: { branch: { name: "master" } },
      links: { html: { href: `https://bitbucket.org/acme/web/pull-requests/${firstNumber}` } },
    })),
    ...(next === undefined ? {} : { next }),
  });
}

function valuePage(values: ReadonlyArray<unknown>, next?: string): string {
  return JSON.stringify({ values, ...(next === undefined ? {} : { next }) });
}

const bilal = { uuid: "{bilal}", nickname: "bilal" };
const octocat = { uuid: "{octocat}", nickname: "octocat" };
const hubot = { uuid: "{hubot}", nickname: "hubot", account_id: "557058:hubot" };

function pullRequestJson(overrides: Record<string, unknown>): string {
  return JSON.stringify({
    id: 7,
    title: "Pull request 7",
    state: "OPEN",
    author: bilal,
    created_on: "2026-06-16T05:04:32+00:00",
    updated_on: "2026-06-16T05:04:33+00:00",
    source: { branch: { name: "feat/page" } },
    destination: { branch: { name: "master" } },
    links: { html: { href: "https://bitbucket.org/acme/web/pull-requests/7" } },
    ...overrides,
  });
}

function callAt(index: number) {
  const call = mockedRequest.mock.calls[index];
  assert.isDefined(call);
  return call[0];
}

function filterOfCall(index: number): string | null {
  const url = callAt(index).url;
  return new URLSearchParams(url.slice(url.indexOf("?") + 1)).get("q");
}

afterEach(() => {
  mockedRequest.mockReset();
});

layer("BitbucketPullRequestApi.layer", (it) => {
  it.effect("follows the cursor Bitbucket sends rather than counting offsets", () =>
    Effect.gen(function* () {
      const next = "https://api.bitbucket.org/2.0/repositories/acme/web/pullrequests?page=2";
      mockedRequest
        .mockReturnValueOnce(Effect.succeed(response(page(50, 1, next))))
        .mockReturnValueOnce(Effect.succeed(response(page(50, 51))));
      const api = yield* BitbucketPullRequestApi.BitbucketPullRequestApi;

      const batch = yield* api.listPullRequests({
        repository: "acme/web",
        state: "open",
        limit: 100,
      });

      assert.strictEqual(batch.items.length, 100);
      assert.isFalse(batch.truncated);
      assert.strictEqual(callAt(1).url, next);
    }),
  );

  it.effect("counts the rows it walked past as more to come", () =>
    Effect.gen(function* () {
      const next = "https://api.bitbucket.org/2.0/repositories/acme/web/pullrequests?page=2";
      mockedRequest
        .mockReturnValueOnce(Effect.succeed(response(page(50, 1, next))))
        .mockReturnValueOnce(Effect.succeed(response(page(50, 51))));
      const api = yield* BitbucketPullRequestApi.BitbucketPullRequestApi;

      const batch = yield* api.listPullRequests({
        repository: "acme/web",
        state: "open",
        limit: 99,
      });

      assert.strictEqual(batch.items.length, 99);
      assert.isTrue(batch.truncated);
    }),
  );

  it.effect("narrows by the reader's words and by where it left off at once", () =>
    Effect.gen(function* () {
      mockedRequest.mockReturnValueOnce(Effect.succeed(response(page(0, 1))));
      const api = yield* BitbucketPullRequestApi.BitbucketPullRequestApi;

      yield* api.listPullRequests({
        repository: "acme/web",
        state: "open",
        limit: 50,
        query: "page",
        cursor: { updatedBefore: "2026-07-02T00:00:00+00:00", delivered: 50 },
      });

      expect(filterOfCall(0)).toBe(
        '(title ~ "page" OR description ~ "page") AND updated_on < 2026-07-02T00:00:00.001Z',
      );
    }),
  );

  it.effect("leaves another author to the row filter and still narrows by draft state", () =>
    Effect.gen(function* () {
      mockedRequest.mockReturnValueOnce(
        Effect.succeed(
          response(JSON.stringify({ uuid: "{u}", nickname: "viewer", display_name: 'ana"' })),
        ),
      );
      mockedRequest.mockReturnValueOnce(Effect.succeed(response(page(0, 1))));
      const api = yield* BitbucketPullRequestApi.BitbucketPullRequestApi;

      yield* api.listPullRequests({
        repository: "acme/web",
        state: "open",
        limit: 50,
        author: 'ana"',
        draft: false,
      });

      expect(filterOfCall(1)).toBe("draft = false");
    }),
  );

  it.effect("filters the viewer by uuid because display names cannot be filtered", () =>
    Effect.gen(function* () {
      const api = yield* BitbucketPullRequestApi.BitbucketPullRequestApi;

      const cases: ReadonlyArray<readonly [nickname: string | null | undefined, author: string]> = [
        [undefined, "Max B"],
        [null, "Max B"],
        ["  ", "max b"],
        [" max ", "max"],
      ];
      for (const [nickname, author] of cases) {
        const callIndex = mockedRequest.mock.calls.length;
        mockedRequest.mockReturnValueOnce(
          Effect.succeed(
            response(JSON.stringify({ uuid: " {u-1} ", nickname, display_name: " Max B " })),
          ),
        );
        mockedRequest.mockReturnValueOnce(Effect.succeed(response(page(0, 1))));

        yield* api.listPullRequests({
          repository: "acme/web",
          state: "open",
          limit: 50,
          author,
        });

        expect(filterOfCall(callIndex + 1)).toBe('author.uuid = "{u-1}"');
      }
    }),
  );

  it.effect("sends no author predicate when the viewer identity is unavailable", () =>
    Effect.gen(function* () {
      const api = yield* BitbucketPullRequestApi.BitbucketPullRequestApi;

      for (const lookup of [
        Effect.succeed(response(JSON.stringify({ nickname: "ana", uuid: null }))),
        Effect.succeed(response(JSON.stringify({ nickname: "ana", uuid: "  " }))),
        Effect.succeed(response("{}")),
        Effect.succeed(response("invalid json")),
        Effect.fail(
          new BitbucketApi.BitbucketResponseError({
            operation: "request",
            status: 403,
            responseBodyLength: 0,
          }),
        ),
      ]) {
        const callIndex = mockedRequest.mock.calls.length;
        mockedRequest.mockReturnValueOnce(lookup);
        mockedRequest.mockReturnValueOnce(Effect.succeed(response(page(0, 1))));

        yield* api.listPullRequests({
          repository: "acme/web",
          state: "open",
          limit: 50,
          author: "ana",
        });

        expect(filterOfCall(callIndex + 1)).toBeNull();
      }
    }),
  );

  it.effect("preserves rate limits from the viewer lookup without requesting a listing", () =>
    Effect.gen(function* () {
      const api = yield* BitbucketPullRequestApi.BitbucketPullRequestApi;
      const errors = [
        new BitbucketApi.BitbucketResponseError({
          operation: "request",
          status: 429,
          responseBodyLength: 0,
          retryAt: 120_000,
        }),
        new BitbucketApi.BitbucketResponseBodyReadError({
          operation: "request",
          status: 429,
          cause: new Error("stream failed"),
          retryAt: 120_000,
        }),
        new SourceControlRateLimit.SourceControlRateLimitPausedError({
          provider: SourceControlProviderKind.make("bitbucket"),
          host: "bitbucket.org",
          retryAt: 120_000,
        }),
      ];
      for (const error of errors) {
        const callIndex = mockedRequest.mock.calls.length;
        mockedRequest.mockReturnValueOnce(Effect.fail(error));
        mockedRequest.mockReturnValue(Effect.succeed(response(page(0, 1))));
        const result = yield* Effect.result(
          api.listPullRequests({
            repository: "acme/web",
            state: "open",
            limit: 50,
            author: "bilal",
          }),
        );
        expect(result).toMatchObject({ _tag: "Failure", failure: error });
        expect(mockedRequest.mock.calls.length).toBe(callIndex + 1);
      }
    }),
  );

  it.effect("refuses a commit that is not a sha rather than reading it into a URL", () =>
    Effect.gen(function* () {
      const api = yield* BitbucketPullRequestApi.BitbucketPullRequestApi;

      const error = yield* Effect.flip(
        api.getPullRequestDiff({
          repository: "acme/web",
          number: 7,
          commit: "../../acme/other/diff/deadbeef",
        }),
      );

      assert.strictEqual(error._tag, "BitbucketDiffCommitError");
      assert.strictEqual(mockedRequest.mock.calls.length, 0);
    }),
  );

  it.effect("reads every file version the patch states, not only the paths asked about", () =>
    Effect.gen(function* () {
      mockedRequest.mockReturnValueOnce(
        Effect.succeed(
          response(
            [
              "diff --git a/a.ts b/a.ts",
              "index 1111111..2222222 100644",
              "--- a/a.ts",
              "+++ b/a.ts",
              "@@ -1 +1 @@",
              "-a",
              "+b",
              "diff --git a/b.ts b/b.ts",
              "index 3333333..4444444 100644",
              "--- a/b.ts",
              "+++ b/b.ts",
              "@@ -1 +1 @@",
              "-c",
              "+d",
              "",
            ].join("\n"),
          ),
        ),
      );
      const api = yield* BitbucketPullRequestApi.BitbucketPullRequestApi;

      const revisions = yield* api.getFileRevisions({
        repository: "acme/web",
        number: 71,
        paths: ["a.ts", "missing.ts"],
      });

      assert.deepStrictEqual(
        [...revisions.revisions],
        [
          ["a.ts", "2222222"],
          ["b.ts", "4444444"],
          ["missing.ts", ""],
        ],
      );
      assert.strictEqual(revisions.complete, true);
      expect(callAt(0)).toMatchObject({ url: "/repositories/acme/web/pullrequests/71/diff" });
    }),
  );

  it.effect("returns the complete commit timeline oldest first across pages", () =>
    Effect.gen(function* () {
      const next = "https://api.bitbucket.org/2.0/commits?page=2";
      mockedRequest
        .mockReturnValueOnce(
          Effect.succeed(
            response(
              valuePage(
                [
                  { hash: "ddd", message: "fourth", date: "2026-07-04T00:00:00Z" },
                  { hash: "ccc", message: "third", date: "2026-07-03T00:00:00Z" },
                ],
                next,
              ),
            ),
          ),
        )
        .mockReturnValueOnce(
          Effect.succeed(
            response(
              valuePage([
                { hash: "bbb", message: "second", date: "2026-07-02T00:00:00Z" },
                { hash: "aaa", message: "first", date: "2026-07-01T00:00:00Z" },
              ]),
            ),
          ),
        );
      const api = yield* BitbucketPullRequestApi.BitbucketPullRequestApi;

      const commits = yield* api.listCommits({ repository: "acme/web", number: 7 });

      expect(commits.map((commit) => commit.oid)).toEqual(["aaa", "bbb", "ccc", "ddd"]);
      expect(callAt(1).url).toBe(next);
    }),
  );

  it.effect("posts a comment as a JSON document, so the body stays text", () =>
    Effect.gen(function* () {
      mockedRequest.mockReturnValue(Effect.succeed(response("{}")));
      const api = yield* BitbucketPullRequestApi.BitbucketPullRequestApi;

      yield* api.comment({ repository: "acme/web", number: 7, body: "true" });

      expect(callAt(0)).toMatchObject({
        method: "POST",
        url: "/repositories/acme/web/pullrequests/7/comments",
        body: '{"content":{"raw":"true"}}',
      });
    }),
  );

  it.effect("reassembles a thread from the flat comment list, replies included", () =>
    Effect.gen(function* () {
      mockedRequest.mockReturnValueOnce(
        Effect.succeed(
          response(
            JSON.stringify({
              values: [
                {
                  id: 10,
                  content: { raw: "rename this" },
                  user: { nickname: "bilal" },
                  created_on: "2026-06-16T05:04:32+00:00",
                  inline: { path: "src/a.ts", to: 12, from: null },
                  resolution: { type: "pullrequest_comment_resolution" },
                },
                {
                  id: 11,
                  content: { raw: "done" },
                  user: { nickname: "julius" },
                  created_on: "2026-06-16T06:04:32+00:00",
                  parent: { id: 10 },
                },
                {
                  id: 12,
                  content: { raw: "thanks" },
                  user: { nickname: "bilal" },
                  created_on: "2026-06-16T07:04:32+00:00",
                  parent: { id: 11 },
                },
                {
                  id: 13,
                  content: { raw: "ship it" },
                  user: { nickname: "bilal" },
                  created_on: "2026-06-16T08:04:32+00:00",
                },
              ],
            }),
          ),
        ),
      );
      const api = yield* BitbucketPullRequestApi.BitbucketPullRequestApi;

      const { threads } = yield* api.listComments({ repository: "acme/web", number: 7 });

      assert.strictEqual(threads.length, 1);
      expect(threads[0]).toMatchObject({
        id: "10",
        path: "src/a.ts",
        line: 12,
        side: "right",
        isResolved: true,
      });
      expect(threads[0]?.comments.map((comment) => comment.id)).toEqual(["10", "11", "12"]);
    }),
  );

  it.effect("asks for the credentials' permission on this repository, and nobody else's", () =>
    Effect.gen(function* () {
      mockedRequest.mockReturnValue(
        Effect.succeed(
          response(
            JSON.stringify({ values: [{ type: "repository_permission", permission: "read" }] }),
          ),
        ),
      );
      const api = yield* BitbucketPullRequestApi.BitbucketPullRequestApi;

      assert.isFalse(yield* api.getRepositoryPermission({ repository: "acme/web" }));

      expect(new URL(callAt(0).url, "https://api.bitbucket.org").pathname).toBe(
        "/user/workspaces/acme/permissions/repositories",
      );
      assert.strictEqual(filterOfCall(0), 'repository.full_name="acme/web"');
    }),
  );

  const permissionFailure = (status: number) =>
    Effect.fail(
      new BitbucketApi.BitbucketResponseError({
        operation: "request",
        status,
        responseBodyLength: 0,
      }),
    );

  it.effect.each([403])(
    "reads HTTP %s from the permissions endpoint as an unknown permission",
    (status) =>
      Effect.gen(function* () {
        mockedRequest.mockReturnValue(permissionFailure(status));
        const api = yield* BitbucketPullRequestApi.BitbucketPullRequestApi;

        assert.isTrue(yield* api.getRepositoryPermission({ repository: "acme/web" }));
      }),
  );

  it.effect("reads the workspace's people and marks whoever is already a reviewer", () =>
    Effect.gen(function* () {
      mockedRequest
        .mockReturnValueOnce(Effect.succeed(response(pullRequestJson({ reviewers: [octocat] }))))
        .mockReturnValueOnce(
          Effect.succeed(
            response(
              JSON.stringify({ values: [{ user: bilal }, { user: octocat }, { user: hubot }] }),
            ),
          ),
        );
      const api = yield* BitbucketPullRequestApi.BitbucketPullRequestApi;

      const list = yield* api.listReviewerCandidates({ repository: "acme/web", number: 7 });

      expect(callAt(1).url).toBe("/workspaces/acme/members?pagelen=50");
      expect(list.candidates.map((candidate) => [candidate.id, candidate.isRequested])).toEqual([
        ["{octocat}", true],
        ["{hubot}", false],
      ]);
      assert.isFalse(list.truncated);
    }),
  );

  it.effect("writes the reviewer set back with the one being asked added to it", () =>
    Effect.gen(function* () {
      mockedRequest
        .mockReturnValueOnce(Effect.succeed(response(pullRequestJson({ reviewers: [octocat] }))))
        .mockReturnValueOnce(Effect.succeed(response("{}")));
      const api = yield* BitbucketPullRequestApi.BitbucketPullRequestApi;

      yield* api.setReviewerRequest({
        repository: "acme/web",
        number: 7,
        reviewers: [{ id: "{hubot}" }],
        requested: true,
      });

      const call = callAt(1);
      expect(call.method).toBe("PUT");
      expect(call.url).toBe("/repositories/acme/web/pullrequests/7");
      expect(JSON.parse(call.body ?? "")).toEqual({
        reviewers: [{ uuid: "{octocat}" }, { uuid: "{hubot}" }],
      });
    }),
  );
});
