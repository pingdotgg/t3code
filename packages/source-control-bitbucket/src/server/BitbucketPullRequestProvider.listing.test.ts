import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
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

it.effect("pushes the viewer down on the authored tab and skips the lookup for other authors", () =>
  Effect.gen(function* () {
    const urls: string[] = [];
    const provider = yield* BitbucketPullRequestProvider.make.pipe(
      Effect.provide(
        BitbucketPullRequestApi.layer.pipe(
          Layer.provide(
            Layer.mock(BitbucketApi.BitbucketApi)({
              request: ({ url }) => {
                urls.push(decodeURIComponent(url));
                return Effect.succeed({
                  body: url.startsWith("/user")
                    ? JSON.stringify({ uuid: "{u-1}", display_name: "Bilal" })
                    : JSON.stringify({ values: [] }),
                  truncated: false,
                });
              },
            }),
          ),
        ),
      ),
    );
    const list = (involvement: "all" | "authored", author?: string) =>
      provider.listChangeRequests({
        cwd: "/w",
        repository: "acme/web",
        host: "bitbucket.org",
        state: "open",
        involvement,
        viewer: "Bilal",
        limit: 10,
        ...(author === undefined ? {} : { filters: { author } }),
      });

    yield* list("authored");
    assert.include(urls.at(-1), 'author.uuid = "{u-1}"');

    urls.length = 0;
    yield* list("all", "ana");
    assert.isFalse(urls.some((url) => url.startsWith("/user")));
    assert.isFalse(urls.some((url) => url.includes("author.")));
  }),
);

it.effect(
  "resumes past ten empty filtered pages when viewer uuid is unavailable without skipping boundary matches",
  () =>
    Effect.gen(function* () {
      const boundary = "2026-10-12T00:00:00.000500+00:00";
      const sameMillisecond = "2026-10-12T00:00:00.000200+00:00";
      const micros = (stamp: string) =>
        Date.parse(stamp) * 1000 + Number(/\.\d{3}(\d{3})/.exec(stamp)?.[1] ?? 0);
      const baseInstant = DateTime.makeUnsafe("2026-10-12T00:00:00.000Z");
      const rows = Array.from({ length: 503 }, (_, index) => {
        const id = 503 - index;
        const updated_on =
          id === 5 || id === 4
            ? boundary
            : id === 3
              ? sameMillisecond
              : DateTime.formatIso(DateTime.add(baseInstant, { seconds: id - 4 })).replace(
                  "Z",
                  "+00:00",
                );
        return {
          id,
          title: `Pull request ${id}`,
          state: "OPEN",
          author: { display_name: id <= 3 ? "Bilal" : "Other" },
          created_on: updated_on,
          updated_on,
          source: { branch: { name: `feat/${id}` } },
          destination: { branch: { name: "main" } },
          links: { html: { href: `https://bitbucket.org/acme/web/pull-requests/${id}` } },
        };
      });
      const provider = yield* BitbucketPullRequestProvider.make.pipe(
        Effect.provide(
          BitbucketPullRequestApi.layer.pipe(
            Layer.provide(
              Layer.mock(BitbucketApi.BitbucketApi)({
                request: ({ url }) => {
                  if (url.startsWith("/user")) {
                    return Effect.succeed({
                      body: JSON.stringify({ display_name: "Bilal", uuid: null }),
                      truncated: false,
                    });
                  }
                  const parsed = new URL(url, "https://api.bitbucket.org");
                  const filter = parsed.searchParams.get("q") ?? "";
                  const page = Number(parsed.searchParams.get("page") ?? "1");
                  const [, operator, bound] = /updated_on (<=?) (\S+)/.exec(filter) ?? [];
                  const excluded = new Set(
                    Array.from(filter.matchAll(/id != (\d+)/g), (match) => Number(match[1])),
                  );
                  const matching = rows.filter(
                    (row) =>
                      (bound === undefined ||
                        (operator === "<"
                          ? micros(row.updated_on) < micros(bound)
                          : micros(row.updated_on) <= micros(bound))) &&
                      !excluded.has(row.id),
                  );
                  const start = (page - 1) * 50;
                  const slice = matching.slice(start, start + 50);
                  const next =
                    start + 50 < matching.length
                      ? (() => {
                          const nextUrl = new URL(parsed.toString());
                          nextUrl.searchParams.set("page", String(page + 1));
                          return nextUrl.pathname + nextUrl.search;
                        })()
                      : null;
                  return Effect.succeed({
                    body: JSON.stringify({ values: slice, ...(next === null ? {} : { next }) }),
                    truncated: false,
                  });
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
        readonly resumeAfter?: string | undefined;
      }) =>
        provider.listChangeRequests({
          cwd: "/w",
          repository: "acme/web",
          host: "bitbucket.org",
          state: "open",
          involvement: "authored",
          viewer: "Bilal",
          limit: 2,
          ...(cursor === undefined ? {} : { cursor }),
        });

      const first = yield* list();
      assert.deepStrictEqual(first.items, []);
      assert.isTrue(first.truncated);
      assert.isDefined(first.resumeAfter);

      const second = yield* list({
        updatedBefore: "1970-01-01T00:00:00.000Z",
        delivered: 0,
        seenAt: [],
        resumeAfter: first.resumeAfter,
      });
      assert.deepStrictEqual(
        second.items.map((item) => item.number),
        [3, 2],
      );
      assert.isTrue(second.truncated);
      assert.isUndefined(second.resumeAfter);

      const third = yield* list({
        updatedBefore: second.items[1]!.updatedAt,
        delivered: 2,
        seenAt: [2],
      });
      assert.deepStrictEqual(
        third.items.map((item) => item.number),
        [1],
      );
      assert.isFalse(third.truncated);
    }),
);
