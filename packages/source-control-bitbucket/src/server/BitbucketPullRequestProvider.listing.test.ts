import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as BitbucketApi from "./BitbucketApi.ts";
import * as BitbucketPullRequestApi from "./BitbucketPullRequestApi.ts";
import * as BitbucketPullRequestProvider from "./BitbucketPullRequestProvider.ts";

it.effect("pages through rows that share an update instant by excluding those already sent", () =>
  Effect.gen(function* () {
    // Bitbucket stamps to the microsecond; 3 shares 1 and 2's millisecond but sorts after them.
    const boundary = "2026-10-12T00:00:00.000500+00:00";
    const sameMillisecond = "2026-10-12T00:00:00.000200+00:00";
    const older = "2026-10-11T00:00:00.000000+00:00";
    const micros = (stamp: string) =>
      Date.parse(stamp) * 1000 + Number(/\.\d{3}(\d{3})/.exec(stamp)?.[1] ?? 0);
    const rows = [1, 2, 3, 4, 5].map((id) => ({
      id,
      title: `Pull request ${id}`,
      state: "OPEN",
      created_on: older,
      updated_on: id <= 2 ? boundary : id === 3 ? sameMillisecond : older,
      source: { branch: { name: `feat/${id}` } },
      destination: { branch: { name: "main" } },
      links: { html: { href: `https://bitbucket.org/acme/web/pull-requests/${id}` } },
    }));
    const filters: string[] = [];
    const provider = yield* BitbucketPullRequestProvider.make.pipe(
      Effect.provide(
        BitbucketPullRequestApi.layer.pipe(
          Layer.provide(
            Layer.mock(BitbucketApi.BitbucketApi)({
              request: ({ url }) => {
                const filter =
                  new URL(url, "https://api.bitbucket.org").searchParams.get("q") ?? "";
                filters.push(filter);
                const [, operator, bound] = /updated_on (<=?) (\S+)/.exec(filter) ?? [];
                const excluded = new Set(
                  Array.from(filter.matchAll(/id != (\d+)/g), (match) => Number(match[1])),
                );
                const values = rows.filter(
                  (row) =>
                    (bound === undefined ||
                      (operator === "<"
                        ? micros(row.updated_on) < micros(bound)
                        : micros(row.updated_on) <= micros(bound))) &&
                    !excluded.has(row.id),
                );
                return Effect.succeed({ body: JSON.stringify({ values }), truncated: false });
              },
            }),
          ),
        ),
      ),
    );
    const list = (cursor?: {
      readonly updatedBefore: string;
      readonly delivered: number;
      readonly seenAt: ReadonlyArray<number>;
    }) =>
      provider.listChangeRequests({
        cwd: "/w",
        repository: "acme/web",
        host: "bitbucket.org",
        state: "open",
        involvement: "all",
        viewer: "bilal",
        limit: 2,
        ...(cursor === undefined ? {} : { cursor }),
      });

    const first = yield* list();
    assert.deepStrictEqual(
      first.items.map((item) => item.number),
      [1, 2],
    );
    assert.isTrue(first.truncated);

    // The cursor carries the instant cut to the millisecond, as the app normalizes it.
    const second = yield* list({
      updatedBefore: "2026-10-12T00:00:00.000Z",
      delivered: 2,
      seenAt: [1, 2],
    });
    assert.deepStrictEqual(
      second.items.map((item) => item.number),
      [3, 4],
    );
    assert.include(filters.at(-1), "updated_on < 2026-10-12T00:00:00.001Z");
    assert.include(filters.at(-1), "id != 1");
    assert.include(filters.at(-1), "id != 2");

    const last = yield* list({
      updatedBefore: "2026-10-11T00:00:00.000Z",
      delivered: 4,
      seenAt: [4],
    });
    assert.deepStrictEqual(
      last.items.map((item) => item.number),
      [5],
    );
    assert.isFalse(last.truncated);
  }),
);

it.effect("requests a review only from reviewers who have not voted", () =>
  Effect.gen(function* () {
    const user = (nickname: string, uuid = `{${nickname}}`) => ({ nickname, uuid, type: "user" });
    // Bitbucket keeps voters in `reviewers`, and lists either field only when `fields` asks for it.
    const onRequest = {
      reviewers: ["approver", "objector", "waiting"].map((nickname) => user(nickname)),
      participants: [
        { user: user("approver"), role: "REVIEWER", approved: true, state: "approved" },
        { user: user("objector"), role: "REVIEWER", approved: false, state: "changes_requested" },
        { user: user("waiting"), role: "REVIEWER", approved: false, state: null },
        {
          user: user("waiting", "{namesake}"),
          role: "PARTICIPANT",
          approved: true,
          state: "approved",
        },
      ],
    };
    const votedOn = {
      ...onRequest,
      participants: [
        { user: user("waiting"), role: "REVIEWER", approved: true, state: "approved" },
      ],
    };
    const row = (id: number, updated_on: string) => ({
      id,
      title: "Add a page",
      state: "OPEN",
      created_on: "2026-12-20T00:00:00Z",
      updated_on,
      source: { branch: { name: "feat/page" } },
      destination: { branch: { name: "main" } },
      links: { html: { href: `https://bitbucket.org/acme/web/pull-requests/${id}` } },
    });
    const rows = [
      { row: row(2, "2026-12-22T00:00:00Z"), people: votedOn },
      { row: row(1, "2026-12-21T00:00:00Z"), people: onRequest },
    ];
    const provider = yield* BitbucketPullRequestProvider.make.pipe(
      Effect.provide(
        BitbucketPullRequestApi.layer.pipe(
          Layer.provide(
            Layer.mock(BitbucketApi.BitbucketApi)({
              request: ({ url }) => {
                if (url === "/user") {
                  return Effect.succeed({
                    body: JSON.stringify(user("waiting")),
                    truncated: false,
                  });
                }
                const params = new URL(url, "https://api.bitbucket.org").searchParams;
                const fields = params.get("fields")?.split(",") ?? [];
                const query = params.get("q") ?? "";
                const before = /updated_on < (\S+)/.exec(query)?.[1];
                const values = rows.flatMap(({ row, people }) =>
                  query.includes(`id != ${row.id}`) ||
                  (before !== undefined && Date.parse(row.updated_on) >= Date.parse(before))
                    ? []
                    : [
                        {
                          ...row,
                          ...Object.fromEntries(
                            Object.entries(people).filter(([name]) =>
                              fields.includes(`+values.${name}`),
                            ),
                          ),
                        },
                      ],
                );
                return Effect.succeed({ body: JSON.stringify({ values }), truncated: false });
              },
            }),
          ),
        ),
      ),
    );
    const input = {
      cwd: "/w",
      repository: "acme/web",
      host: "bitbucket.org",
      state: "open",
      viewer: "waiting",
    } as const;
    const all = yield* provider.listChangeRequests({ ...input, involvement: "all", limit: 10 });
    assert.deepStrictEqual(
      all.items.map((item) => [item.number, item.reviewRequestLogins]),
      [
        [2, ["approver", "objector"]],
        [1, ["waiting"]],
      ],
    );

    // Each slice reads one row, so the first holds only the pull request the viewer voted on.
    const reviewing = { ...input, involvement: "reviewing", limit: 1 } as const;
    const first = yield* provider.listChangeRequests(reviewing);
    assert.deepStrictEqual(first.items, []);
    assert.isTrue(first.truncated);
    assert.isTrue(first.thinned);
    const second = yield* provider.listChangeRequests({
      ...reviewing,
      cursor: {
        updatedBefore: "1970-01-01T00:00:00.000Z",
        delivered: 0,
        seenAt: [],
        resumeAfter: first.resumeAfter,
      },
    });
    assert.deepStrictEqual(
      second.items.map((item) => item.number),
      [1],
    );
  }),
);
