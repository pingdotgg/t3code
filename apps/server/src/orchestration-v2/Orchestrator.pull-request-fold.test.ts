import { assert, it } from "@effect/vitest";
import type {
  ThreadPullRequestLink,
  ThreadPullRequestWatch,
} from "@t3tools/contracts/threadPullRequest";

import { foldDuplicatesInto } from "./Orchestrator.ts";

const at = "2026-12-04T12:00:00.000Z";
const watch: ThreadPullRequestWatch = {
  startedAt: at,
  headSha: "abc123",
  failedChecks: [],
  passed: false,
  passedChecks: [],
  remarksThrough: at,
  remarkIds: [],
  conflicting: false,
  wakes: 0,
};
const link = (
  repository: string,
  overrides: Partial<ThreadPullRequestLink> = {},
): ThreadPullRequestLink => ({
  host: "github.com",
  repository,
  number: 49038,
  url: `https://github.com/${repository}/pull/49038`,
  source: "manual",
  linkedAt: at,
  snapshot: null,
  stack: null,
  ...overrides,
});

it("keeps a visible, watched duplicate over a dismissed first link", () => {
  const dismissed = link("Acme/Web", { source: "stack-dismissed" });
  const visible = link("acme/web", { watch });
  const other = link("acme/other");

  const folded = foldDuplicatesInto(dismissed, [dismissed, other, visible]);

  assert.strictEqual(folded.existing, visible);
  assert.deepEqual(folded.links, [visible, other]);
});

it("moves a duplicate's watch onto the first visible link", () => {
  const first = link("Acme/Web");
  const watched = link("acme/web", { watch });

  const folded = foldDuplicatesInto(first, [first, watched]);

  assert.deepEqual(folded.links, [{ ...first, watch }]);
  assert.strictEqual(folded.existing, folded.links[0]);
});
