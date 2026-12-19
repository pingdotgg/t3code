import { EnvironmentId, SourceControlProviderKind } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { mergedListAnswer } from "../../services/SourceControlAcrossEnvironments.ts";
import * as SourceControlApi from "../../services/SourceControlApi.ts";
import * as SourceControlApiFixtures from "../../services/SourceControlApi.test-fixtures.ts";
import {
  activeFilterCount,
  EMPTY_LIST,
  filterQueryMatcher,
  listArgsOf,
  pickFilter,
  pullRequestHostEntries,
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

it.effect(
  "a row is grouped by its own machine's viewer on its host, as apps/web keys viewers",
  () =>
    Effect.gen(function* () {
      const api = yield* SourceControlApi.SourceControlApi;
      const listed = yield* api.listPullRequests({ state: "open" });
      const [row] = listed.entries;
      if (row === undefined) return assert.fail("a listed row");
      const primary = row.environmentId;
      const box = EnvironmentId.make("build-box");
      const plain = { ...row, viewerReviewRequested: false };
      // The same host, signed in as someone else on each machine.
      const merged = mergedListAnswer([
        {
          environmentId: primary,
          value: { ...listed, entries: [], viewers: { [row.host]: "julius" } },
        },
        {
          environmentId: box,
          value: {
            ...listed,
            entries: [
              {
                ...plain,
                environmentId: box,
                author: { login: "Theo", name: null, avatarUrl: null },
              },
            ],
            viewers: { [row.host]: "theo" },
          },
        },
      ]);
      const data = { ...EMPTY_LIST, entries: merged.entries, viewers: merged.viewers };
      const groups = visibleGroups(data, search({}), listArgsOf(search({}), []), false).groups;
      assert.deepStrictEqual(
        groups.map((group) => [group.key, group.entries.map((entry) => entry.environmentId)]),
        [["authored", [box]]],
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

it("the author and label submenus match accents typed as combining marks", () => {
  assert.isTrue(filterQueryMatcher("amélioration")("amélioration"));
  // A decomposed stored label still matches the letters before its combining mark.
  assert.isTrue(filterQueryMatcher("cafe")("café"));
  assert.isFalse(filterQueryMatcher("tea")("café"));
});

it("a list narrowed to one host still offers the projects' other hosts", () => {
  const key = (environment: string, project: string) =>
    SourceControlApi.projectRefKey(EnvironmentId.make(environment), project);
  const expected = [
    { host: "github.com", kind: "github", projectKeys: [key("env-1", "alpha")] },
    { host: "gitlab.com", kind: "gitlab", projectKeys: [key("env-1", "beta")] },
    // SSH aliases the hosts resolve to github.com.
    { host: "github-work", kind: "github", projectKeys: [key("env-1", "work")] },
    { host: "dev.azure.com", kind: "azure-devops", projectKeys: [key("env-2", "gamma")] },
    { host: "github-other", kind: "github", projectKeys: [key("env-2", "other")] },
  ];
  const github = {
    host: "github.com",
    kind: SourceControlProviderKind.make("github"),
    searchesOnHost: true,
    projectCount: 2,
    configured: true,
    detail: null,
  };
  const data = {
    providers: [github],
    refinedProjects: [key("env-1", "work"), key("env-2", "other")],
  };
  assert.deepStrictEqual(
    pullRequestHostEntries(data, expected, "github.com").map((entry) => entry.host),
    ["github.com", "gitlab.com", "dev.azure.com"],
  );
  assert.deepStrictEqual(pullRequestHostEntries(data, expected, undefined), [github]);
});

it("the Filters badge leaves out a server filter the menu hides, as apps/web (#53821)", () => {
  const onServer = search({ environmentId: EnvironmentId.make("env-remote") });
  assert.strictEqual(activeFilterCount(onServer, true), 1);
  assert.strictEqual(activeFilterCount(onServer, false), 0);
});
