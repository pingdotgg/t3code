import type { ThreadPullRequestLink } from "@t3tools/contracts";
import { findNamedThreadPullRequest, foldSearchQuery } from "@t3tools/shared/paletteSearch";
import { threadSearchPullRequests } from "@t3tools/shared/threadPullRequests";
import { assert, it } from "@effect/vitest";

import { messagesFor } from "../../i18n/messages.ts";
import { searchPullRequestBadge } from "./sidebarPullRequestBadge.ts";

const m = messagesFor(undefined);

const link = (number: number, state: "open" | "merged"): ThreadPullRequestLink => ({
  host: "github.com",
  repository: "acme/api",
  number,
  url: `https://github.com/acme/api/pull/${number}`,
  source: "agent",
  linkedAt: `2026-11-26T0${number % 10}:00:00.000Z`,
  snapshot: {
    state,
    isDraft: false,
    title: `Change ${number}`,
    headBranch: `change-${number}`,
    baseBranch: "main",
    updatedAt: null,
    syncedAt: "2026-11-26T09:00:00.000Z",
  },
  stack: null,
});

const linked = [link(42, "open"), link(43, "merged")];
const named = (query: string, pullRequests = threadSearchPullRequests({ pullRequests: linked })) =>
  findNamedThreadPullRequest(foldSearchQuery(query), pullRequests);

it("a search naming another linked pull request shows its number with the set's count", () => {
  const badge = searchPullRequestBadge({ pullRequests: linked }, named("#43"), m);
  assert.strictEqual(badge?.number, 43);
  assert.strictEqual(badge?.more, 1);
});

it("a branch pull request outside the linked set shows alone, without status", () => {
  const branch = { number: 99, url: "https://github.com/acme/api/pull/99" };
  const subject = [
    { number: 99, title: null, references: [branch.url] },
    ...threadSearchPullRequests({ pullRequests: linked }),
  ];
  const badge = searchPullRequestBadge(
    { pullRequests: linked, pullRequest: branch },
    named("#99", subject),
    m,
  );
  assert.strictEqual(badge?.number, 99);
  assert.strictEqual(badge?.more, 0);
  assert.strictEqual(badge?.state, null);
  assert.strictEqual(badge?.label, "PR #99, status pending");
});
