import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";

import type { ProjectItem } from "../model.ts";
import { mSource } from "gt-i18n";

import {
  DEFAULT_PROJECT_GROUPING,
  groupProjects,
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
