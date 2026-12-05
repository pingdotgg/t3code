import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";

import type { ProjectItem } from "../model.ts";
import { DEFAULT_PROJECT_GROUPING, groupProjects } from "./projectGroups.ts";

const local = EnvironmentId.make("local");
const remote = EnvironmentId.make("remote");
const repositoryIdentity = {
  canonicalKey: "github.com/acme/app",
  locator: {
    source: "git-remote" as const,
    remoteName: "origin",
    remoteUrl: "git@github.com:acme/app.git",
  },
  displayName: "acme/app",
  owner: "acme",
  name: "app",
};
const checkout = (environmentId: EnvironmentId, id: string, archived = false): ProjectItem => ({
  id: ProjectId.make(id),
  environmentId,
  title: "app",
  workspaceRoot: `/work/${id}`,
  defaultProvider: null,
  defaultModel: null,
  repositoryIdentity,
  ...(archived ? { archived: true } : {}),
});

const representativeOf = (projects: ReadonlyArray<ProjectItem>) =>
  groupProjects(projects, [], DEFAULT_PROJECT_GROUPING, local).projects.map(
    (project) => project.id,
  );

describe("groupProjects", () => {
  it("does not lead a group with an archived checkout while another is open", () => {
    assert.deepStrictEqual(
      representativeOf([checkout(local, "archived-here", true), checkout(remote, "remote-open")]),
      ["remote-open"],
    );
    assert.deepStrictEqual(
      representativeOf([
        checkout(local, "archived-here", true),
        checkout(remote, "archived-there", true),
      ]),
      ["archived-here"],
    );
  });
});
