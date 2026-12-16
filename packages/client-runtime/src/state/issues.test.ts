import {
  EnvironmentId,
  IssueTrackerKind,
  ProjectId,
  type IssueComment,
  type IssueCommentsPage,
  type IssueListEntry,
  type IssueListResult,
} from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "@effect/vitest";
import {
  createIssueCommentPager,
  createMergedIssueListAtoms,
  mergeIssueListPage,
  normalizeIssueDetailInput,
  type IssueListTarget,
  createIssueEnvironmentAtoms,
  issueEntryKey,
} from "./issues.ts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { EnvironmentRegistry } from "../connection/registry.ts";

function entry(overrides: Partial<IssueListEntry> & { key: string }): IssueListEntry {
  return {
    tracker: "github" as IssueTrackerKind,
    host: "github.com",
    scope: "acme/app",
    displayKey: `#${overrides.key}`,
    title: `Issue ${overrides.key}`,
    url: `https://github.com/acme/app/issues/${overrides.key}`,
    author: null,
    state: { category: "open", name: "open" },
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    closedAt: null,
    assignees: [],
    labels: [],
    commentCount: 0,
    projectId: "project-1" as ProjectId,
    projectTitle: "App",
    ...overrides,
  };
}

it("refreshes the same issue detail regardless of how a surface orders the reference fields", () => {
  const issues = createIssueEnvironmentAtoms(
    Atom.runtime(Layer.effect(EnvironmentRegistry, Effect.die("No connection should be opened"))),
  );
  const { projectId, tracker, host, scope, key } = entry({ key: "23" });
  const environmentId = EnvironmentId.make("local");
  const opened = issues.detail({ environmentId, input: { projectId, host, scope, key, tracker } });
  const legacy = { projectId, tracker, host: "GitHub.com:443", scope, key };
  expect(normalizeIssueDetailInput(legacy)).toEqual({ ...legacy, host: "github.com" });
  expect(issues.detail({ environmentId, input: legacy })).toBe(opened);
  expect(
    opened === issues.detail({ environmentId, input: { projectId, tracker, host, scope, key } }),
  ).toBe(true);
  expect(
    opened ===
      issues.detail({ environmentId, input: { projectId, tracker, host, scope: "another", key } }),
  ).toBe(false);
  // Git-hosted issues share the same detail atom with or without a URL; Linear workspaces stay apart.
  expect(
    opened ===
      issues.detail({
        environmentId,
        input: {
          projectId,
          tracker,
          host,
          scope,
          key,
          url: "https://github.com/acme/app/issues/23",
        },
      }),
  ).toBe(true);
  const linear = IssueTrackerKind.make("linear");
  const acmeLinear = issues.detail({
    environmentId,
    input: {
      projectId,
      tracker: linear,
      host: "linear.app",
      scope: "ENG",
      key: "ENG-1",
      url: "https://linear.app/acme/issue/ENG-1/slug-one",
    },
  });
  const acmeLinearSlugTwo = issues.detail({
    environmentId,
    input: {
      projectId,
      tracker: linear,
      host: "linear.app",
      scope: "ENG",
      key: "ENG-1",
      url: "https://linear.app/acme/issue/ENG-1/slug-two",
    },
  });
  const globexLinear = issues.detail({
    environmentId,
    input: {
      projectId,
      tracker: linear,
      host: "linear.app",
      scope: "ENG",
      key: "ENG-1",
      url: "https://linear.app/globex/issue/ENG-1/slug-one",
    },
  });
  expect(acmeLinear === acmeLinearSlugTwo).toBe(true);
  // Even when `input.key` was typed in lowercase (`eng-1`), a valid uppercase `/issue/ENG-1` URL
  // must stay uppercase (`https://linear.app/acme/issue/ENG-1`) so `parseLinearIssueUrl` accepts it.
  expect(
    normalizeIssueDetailInput({
      projectId,
      tracker: linear,
      host: "linear.app",
      scope: "ENG",
      key: "eng-1",
      url: "https://linear.app/acme/issue/ENG-1/slug-two",
    }).url,
  ).toBe("https://linear.app/acme/issue/ENG-1");
  expect(acmeLinear === globexLinear).toBe(false);
});

it("keeps hostless GitHub links on distinct HTTPS authorities", () => {
  const { projectId, tracker, scope, key } = entry({ key: "7" });
  const reference = { projectId, tracker, scope, key };
  expect(
    normalizeIssueDetailInput({ ...reference, url: "https://forge.test/acme/app/issues/7" }),
  ).toEqual({ ...reference, host: "forge.test" });
  expect(
    normalizeIssueDetailInput({ ...reference, url: "https://forge.test:8443/acme/app/issues/7" }),
  ).toEqual({ ...reference, host: "forge.test:8443" });
});

describe("mergeIssueListPage", () => {
  it("keeps rows from scopes the page did not continue and orders by update", () => {
    const held = [
      entry({ key: "1", updatedAt: "2026-10-03T00:00:00.000Z" }),
      entry({ key: "9", scope: "acme/other", updatedAt: "2026-10-02T00:00:00.000Z" }),
    ];
    const page = [entry({ key: "2", updatedAt: "2026-10-04T00:00:00.000Z" })];
    expect(mergeIssueListPage(held, page).map((row) => row.key)).toEqual(["2", "1", "9"]);
  });

  it("replaces a repeated row with the page's newer words", () => {
    const held = [entry({ key: "1", title: "Old title" })];
    const page = [
      entry({ key: "1", title: "New title", state: { category: "closed", name: "closed" } }),
    ];
    const merged = mergeIssueListPage(held, page);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.title).toBe("New title");
    expect(merged[0]?.state.category).toBe("closed");
  });

  it("keys rows case-insensitively by host and scope, exactly by key, and apart across Linear workspaces", () => {
    expect(issueEntryKey(entry({ key: "1", host: "GitHub.com", scope: "Acme/App" }))).toBe(
      issueEntryKey(entry({ key: "1" })),
    );
    expect(issueEntryKey(entry({ key: "ENG-1" }))).not.toBe(issueEntryKey(entry({ key: "eng-1" })));
    const linear = IssueTrackerKind.make("linear");
    expect(
      issueEntryKey(
        entry({
          tracker: linear,
          host: "linear.app",
          scope: "ENG",
          key: "ENG-1",
          url: "https://linear.app/acme/issue/ENG-1/slug",
        }),
      ),
    ).not.toBe(
      issueEntryKey(
        entry({
          tracker: linear,
          host: "linear.app",
          scope: "ENG",
          key: "ENG-1",
          url: "https://linear.app/globex/issue/ENG-1/slug",
        }),
      ),
    );
  });
});

const comment = (id: string): IssueComment => ({
  id,
  author: null,
  body: id,
  createdAt: "2026-10-01T00:00:00.000Z",
  url: null,
});

describe("createIssueCommentPager", () => {
  it("drops older pages once a refresh lands, including one still loading, and pauses paging until it ends", async () => {
    // The refreshed detail hands back the same cursor, so only the refresh itself can tell pages apart.
    const detail = Atom.make(
      AsyncResult.success({ comments: [comment("newest")], commentsCursor: "first-page" }),
    );
    const pager = createIssueCommentPager(detail);
    const registry = AtomRegistry.make();
    const unmount = registry.mount(pager.view);
    const ids = () => registry.get(pager.view).comments.map(({ id }) => id);
    const cursors: string[] = [];
    const page = AsyncResult.success<IssueCommentsPage>({
      comments: [comment("older"), comment("newest")],
      nextCursor: "second-page",
    });
    const read = async (cursor: string) => {
      cursors.push(cursor);
      return page;
    };
    try {
      await pager.loadOlder(registry, read);
      expect(ids()).toEqual(["older", "newest"]);

      const pending = Promise.withResolvers<typeof page>();
      const inFlight = pager.loadOlder(registry, () => pending.promise);
      const refreshed = Promise.withResolvers<void>();
      const refresh = pager.refresh(registry, async () => {
        await refreshed.promise;
        registry.set(
          detail,
          AsyncResult.success({ comments: [comment("newest")], commentsCursor: "first-page" }),
        );
      });
      pending.resolve(page);
      await inFlight;

      await pager.loadOlder(registry, read);
      expect(registry.get(pager.view).canLoadOlder).toBe(false);
      refreshed.resolve();
      await refresh;
      expect(ids()).toEqual(["newest"]);
      await pager.loadOlder(registry, read);
      expect(cursors).toEqual(["first-page", "first-page"]);
      expect(ids()).toEqual(["older", "newest"]);
    } finally {
      unmount();
      registry.dispose();
    }
  });
});

describe("createMergedIssueListAtoms", () => {
  const answer: IssueListResult = {
    viewers: {},
    trackers: [],
    entries: [],
    errors: [],
    nextCursors: {},
  };

  it("refreshes the open listings of the environment written to", () => {
    const reads = new Map<string, number>();
    const lists = new Map<string, Atom.Atom<AsyncResult.AsyncResult<IssueListResult>>>();
    const list = (target: IssueListTarget) => {
      const key = `${target.environmentId}:${target.input.query}`;
      const existing = lists.get(key);
      if (existing !== undefined) return existing;
      const atom = Atom.make(() => {
        reads.set(key, (reads.get(key) ?? 0) + 1);
        return AsyncResult.success(answer);
      });
      lists.set(key, atom);
      return atom;
    };
    const listings = createMergedIssueListAtoms({
      list,
      refreshList: (registry, target) => registry.refresh(list(target)),
    });
    const registry = AtomRegistry.make();
    const written = EnvironmentId.make("written");
    const other = EnvironmentId.make("other");
    try {
      const listing = listings.atom([
        { environmentId: written, input: { state: "open", query: "bug" } },
        { environmentId: other, input: { state: "open", query: "bug" } },
      ]);
      registry.mount(listing);

      listings.refreshEnvironment(registry, written);
      registry.get(listing);
      expect(Object.fromEntries(reads)).toEqual({ "written:bug": 2, "other:bug": 1 });
    } finally {
      registry.dispose();
    }
  });
});
