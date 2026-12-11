import { EnvironmentId, ProjectId, type Space } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { setSpaceProjectMembership, spaceProjectGroupKeys } from "./spaces.ts";

const school = ProjectId.make("school");
const code = ProjectId.make("code");
const space = (id: string, projectIds: ReadonlyArray<ProjectId>): Space => ({
  id,
  name: id,
  projectIds,
  defaultModelSelection: null,
  instructions: "",
});

describe("setSpaceProjectMembership", () => {
  it("moves a project out of its old space and removes it on uncheck", () => {
    const spaces = [space("a", [school, code]), space("b", [])];
    const moved = setSpaceProjectMembership(spaces, "b", school, true);
    expect(moved.map((entry) => entry.projectIds)).toEqual([[code], [school]]);
    const removed = setSpaceProjectMembership(moved, "b", school, false);
    expect(removed.map((entry) => entry.projectIds)).toEqual([[code], []]);
  });
});

describe("spaceProjectGroupKeys", () => {
  it("matches groups by the space's own environment only", () => {
    const local = EnvironmentId.make("local");
    const remote = EnvironmentId.make("remote");
    const groups = [
      { projectKey: "repo", memberProjectRefs: [{ environmentId: remote, projectId: school }] },
      {
        projectKey: "shared",
        memberProjectRefs: [
          { environmentId: remote, projectId: code },
          { environmentId: local, projectId: school },
        ],
      },
    ];
    expect(spaceProjectGroupKeys(space("a", [school]), local, groups)).toEqual(["shared"]);
  });
});
