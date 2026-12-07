import { EnvironmentId, ProjectId, ProviderInstanceId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";

import {
  collapsedFoldersFromAppsWeb,
  inAppsWebOrder,
  projectScopeFromAppsWeb,
  sidebarLayoutFromAppsWeb,
} from "./appsWebSidebar.ts";
import { sidebarProjectOf } from "./sidebarLogic.ts";

const environmentId = EnvironmentId.make("env-1");
const row = (id: string) =>
  sidebarProjectOf({
    id: ProjectId.make(id),
    environmentId,
    title: id,
    workspaceRoot: `/repo/${id}`,
    repositoryIdentity: null,
    defaultProvider: ProviderInstanceId.make("codex"),
    defaultModel: null,
  });
const [a, b, c] = ["a", "b", "c"].map(row);

describe("apps/web's sidebar layout", () => {
  it("reads t3code:ui-state:v1: closed folders, filter and manual order by its project keys", () => {
    const layout = sidebarLayoutFromAppsWeb(
      JSON.stringify({
        projectExpandedById: { "env-1:/repo/b": false, "env-1:/repo/c": true, "": false },
        projectOrder: ["env-1:/repo/c", "env-1:/repo/a"],
        sidebarProjectScopeKeys: ["env-1:/repo/a"],
        sidebarProjectScopeKey: "env-1:/repo/a",
        pullRequestMergeMethod: "squash",
      }),
    );
    assert.isNotNull(layout);
    assert.deepStrictEqual(collapsedFoldersFromAppsWeb(layout!, [a!, b!, c!]), [b!.ref]);
    assert.deepStrictEqual(projectScopeFromAppsWeb(layout!, [a!, b!, c!]), [a!.ref]);
    assert.deepStrictEqual(
      inAppsWebOrder([a!, b!, c!], layout!.projectOrder).map((project) => project.id),
      ["c", "a", "b"],
    );
  });

  it("reads a renderer-state file from before v1, which kept folders and order by path", () => {
    const layout = sidebarLayoutFromAppsWeb(
      JSON.stringify({
        expandedProjectCwds: ["/repo/a"],
        projectOrderCwds: ["/repo/b"],
        sidebarProjectScopeKey: null,
      }),
    );
    // Only expanded folders were listed then: every other one starts closed.
    assert.deepStrictEqual(collapsedFoldersFromAppsWeb(layout!, [a!, b!, c!]), [b!.ref, c!.ref]);
    assert.deepStrictEqual(projectScopeFromAppsWeb(layout!, [a!, b!, c!]), []);
    assert.deepStrictEqual(
      inAppsWebOrder([a!, b!, c!], layout!.projectOrder).map((project) => project.id),
      ["b", "a", "c"],
    );
  });

  it("a file it can't read brings nothing", () => {
    assert.isNull(sidebarLayoutFromAppsWeb("{oops"));
    assert.isNull(sidebarLayoutFromAppsWeb("[]"));
  });
});
