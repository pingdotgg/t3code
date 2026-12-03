import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as SourceControlApi from "../../services/SourceControlApi.ts";
import * as SourceControlApiFixtures from "../../services/SourceControlApi.test-fixtures.ts";
import { EMPTY_LIST, listArgsOf, visibleGroups } from "./pullRequestList.ts";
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
