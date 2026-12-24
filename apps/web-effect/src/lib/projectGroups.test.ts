import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { assert, describe, it } from "@effect/vitest";

import type { ProjectItem } from "../model.ts";
import { mSource } from "gt-i18n";

import {
  DEFAULT_PROJECT_GROUPING,
  scratchProjectLabel,
  showsProjectMachine,
} from "./projectGroups.ts";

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

describe("showsProjectMachine", () => {
  const shows = (project: ProjectItem, projects: ReadonlyArray<ProjectItem>) =>
    showsProjectMachine(project, projects, DEFAULT_PROJECT_GROUPING, local);

  it("names the machine only when the project is on another machine or off the primary, as apps/web (#51899)", () => {
    const here = checkout(local, "here");
    // Another connected machine without this project does not count.
    assert.isFalse(shows(here, [here, { ...checkout(remote, "other"), repositoryIdentity: null }]));
    assert.isTrue(shows(here, [here, checkout(remote, "there")]));
    const there = checkout(remote, "there");
    assert.isTrue(shows(there, [there]));
  });
});

describe("scratchProjectLabel", () => {
  it("names a scratch project No project until the user renames it, as apps/web's headers (#61424)", () => {
    const scratch = { workspaceRoot: "/scratch", title: "No project" };
    assert.deepStrictEqual(
      [
        scratchProjectLabel(scratch, "/scratch", mSource),
        scratchProjectLabel({ ...scratch, hasCustomTitle: true }, "/scratch", mSource),
        scratchProjectLabel(
          { ...scratch, title: "Sketches", hasCustomTitle: true },
          "/scratch",
          mSource,
        ),
        scratchProjectLabel({ ...scratch, title: "app" }, "/elsewhere", mSource),
      ],
      ["No project", "No project", null, null],
    );
  });
});
