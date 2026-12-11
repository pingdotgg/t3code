import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { ProjectItem } from "../../model.ts";
import { AppRoute } from "../../routes.ts";
import { desktopPullRequestRoute } from "./desktopWebLinks.ts";

const project = Schema.decodeSync(ProjectItem)({
  id: "project-api",
  environmentId: "remote-env",
  title: "api",
  workspaceRoot: "/workspace/api",
  defaultProvider: null,
  defaultModel: null,
  repositoryIdentity: {
    canonicalKey: "github.com/acme/api",
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: "https://github.com/acme/api.git",
    },
    displayName: "acme/api",
    owner: "acme",
    name: "api",
    provider: "github",
  },
});

it("a desktop pull request link opens its page on the project that reads it, as apps/web", () => {
  const route = desktopPullRequestRoute({
    url: "https://github.com/acme/api/pull/42",
    projects: [project],
    primaryEnvironmentId: EnvironmentId.make("local"),
  });
  assert.strictEqual(route?._tag, "PullRequests");
  assert.strictEqual(
    route === null ? null : AppRoute.printPath(route),
    AppRoute.printPath(
      AppRoute.PullRequests({
        search: {
          involvement: "all",
          state: "all",
          repository: "acme/api",
          number: 42,
          selectedHost: "github.com",
          selectedProjectId: ProjectId.make("project-api"),
          selectedEnvironmentId: EnvironmentId.make("remote-env"),
        },
      }),
    ),
  );
  assert.isNull(
    desktopPullRequestRoute({
      url: "https://github.com/other/repo/pull/1",
      projects: [project],
      primaryEnvironmentId: null,
    }),
  );
});
