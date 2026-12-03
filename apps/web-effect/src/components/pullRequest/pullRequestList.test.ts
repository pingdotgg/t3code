import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as SourceControlApi from "../../services/SourceControlApi.ts";
import * as SourceControlApiFixtures from "../../services/SourceControlApi.test-fixtures.ts";
import {
  EMPTY_LIST,
  listArgsOf,
  pickFilter,
  shownMenuFilters,
  visibleGroups,
} from "./pullRequestList.ts";
import { listFilters } from "./pullRequestListQueries.ts";
import type { PullRequestsSearch } from "./pullRequestsRoute.ts";

const search = (patch: Partial<PullRequestsSearch>): PullRequestsSearch => ({
  state: "open",
  involvement: "all",
  sort: "ready",
  draft: "all",
  review: "all",
  checks: "all",
  ...patch,
});

it.effect("the list's search and checks filter keep the rows apps/web keeps", () =>
  Effect.gen(function* () {
    const api = yield* SourceControlApi.SourceControlApi;
    const { entries } = yield* api.listPullRequests({ state: "open" });
    const unchecked = entries.flatMap(({ checksState: _, ...entry }) =>
      entry.number === 138 ? [{ ...entry, number: 7 }] : [],
    );
    const data = { ...EMPTY_LIST, entries: [...entries, ...unchecked] };
    const shown = (patch: Partial<PullRequestsSearch>) =>
      visibleGroups(data, search(patch), listArgsOf(search(patch), []), false)
        .ordered.map((entry) => entry.number)
        .toSorted((a, b) => a - b);

    // Every word matches, in any order and case.
    assert.deepStrictEqual(shown({ q: "Handshakes RETRY" }), [7, 138]);
    // A row whose checks the host never reported stays under a checks filter.
    assert.deepStrictEqual(shown({ checks: "passing" }), [7, 142]);
  }).pipe(Effect.provide(SourceControlApiFixtures.layerMemory)),
);

it.effect(
  "a search ranks its matches, then adds loaded rows a host's whole-word search missed",
  () =>
    Effect.gen(function* () {
      const api = yield* SourceControlApi.SourceControlApi;
      const { entries } = yield* api.listPullRequests({ state: "open" });
      // Both in one group, so the order is the ranking's alone.
      const plain = (number: number) => ({
        ...entries.find((entry) => entry.number === number)!,
        viewerReviewRequested: false,
      });
      const handshakes = plain(138);
      const other = plain(142);
      // The host searches on its own and answered only the other row, whose body names "handshake".
      const answered = {
        ...EMPTY_LIST,
        entries: [other],
        providers: [{ host: other.host, searchesOnHost: true }] as never,
      };
      const query = search({ q: "handsh" });
      const shown = visibleGroups(answered, query, listArgsOf(query, []), true, [
        handshakes,
        other,
      ]).ordered.map((entry) => entry.number);
      assert.deepStrictEqual(shown, [142, 138]);

      // Locally, the number beats a title match.
      const local = { ...EMPTY_LIST, entries: [handshakes, { ...other, title: "Fix #138 docs" }] };
      const byNumber = search({ q: "138" });
      assert.deepStrictEqual(
        visibleGroups(local, byNumber, listArgsOf(byNumber, []), false).ordered.map(
          (e) => e.number,
        ),
        [138, 142],
      );
    }).pipe(Effect.provide(SourceControlApiFixtures.layerMemory)),
);

it("the Filters menu shows a typed qualifier, and picking another value takes it out of the query", () => {
  const typed = search({ q: "is:draft handshake", draft: "hide" });
  assert.strictEqual(shownMenuFilters(typed).draft, "only");
  assert.deepStrictEqual(pickFilter("draft", "all", typed), {
    q: "handshake",
    draft: "all",
    review: "all",
    checks: "all",
    author: undefined,
  });
  // A typed qualifier wins over the menu's value in what the host is asked.
  assert.strictEqual(listFilters(listArgsOf(typed, [])).draft, "only");
});
