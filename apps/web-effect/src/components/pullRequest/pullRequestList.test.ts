import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { assert, it } from "@effect/vitest";

import { activeFilterCount } from "./pullRequestList.ts";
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

it("the Filters badge leaves out a server filter the menu hides, as apps/web (#53821)", () => {
  const onServer = search({ environmentId: EnvironmentId.make("env-remote") });
  assert.strictEqual(activeFilterCount(onServer, true), 1);
  assert.strictEqual(activeFilterCount(onServer, false), 0);
});
