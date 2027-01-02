import { isSelectedPullRequestRow } from "@t3tools/client-runtime/pull-request-list";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentPullRequestListEntry } from "./pullRequestList";
import { selectedPullRequestKey, selectedPullRequestKeyOf } from "./pullRequestSelection";

describe("the selected pull request row", () => {
  const row = {
    environmentId: "desktop",
    projectId: "project",
    provider: "github",
    host: "github.com",
    repository: "org/web",
    number: 7,
  } as EnvironmentPullRequestListEntry;
  // What PullRequestsScreen puts in the route when a row is tapped.
  const params = {
    environmentId: "desktop",
    projectId: "project",
    host: "github.com",
    repository: "org/web",
    number: 7,
  };

  it("is the row whose route is open, from the iOS split view's params and Android's routes", () => {
    expect(isSelectedPullRequestRow(selectedPullRequestKeyOf(params), row)).toBe(true);
    const state = { index: 1, routes: [route("PullRequests"), route("PullRequestFiles", params)] };
    expect(isSelectedPullRequestRow(selectedPullRequestKey(state), row)).toBe(true);
    expect(isSelectedPullRequestRow(selectedPullRequestKeyOf(params), { ...row, number: 8 })).toBe(
      false,
    );
    expect(selectedPullRequestKeyOf({ environmentId: "desktop" })).toBeNull();
  });
});

function route(name: string, params?: object) {
  return { key: name, name, ...(params ? { params } : {}) };
}
