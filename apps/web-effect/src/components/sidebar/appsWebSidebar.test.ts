import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { RepositoryIdentity } from "@t3tools/contracts/environment";
import * as Schema from "effect/Schema";
import { assert, describe, it } from "@effect/vitest";

import { groupProjects } from "../../lib/projectGroups.ts";
import type { ProjectItem } from "../../model.ts";
import { scopedNewThreadProject } from "./appsWebSidebar.ts";
import { sidebarProjectOf } from "./sidebarLogic.ts";

const identity = Schema.decodeSync(RepositoryIdentity)({
  canonicalKey: "github.com/acme/app",
  locator: { source: "git-remote", remoteName: "origin", remoteUrl: "git@github.com:acme/app.git" },
});
const project = (environment: string, id: string, root: string, repo = false): ProjectItem => ({
  id: ProjectId.make(id),
  environmentId: EnvironmentId.make(environment),
  title: id,
  workspaceRoot: root,
  repositoryIdentity: repo ? identity : null,
  defaultProvider: ProviderInstanceId.make("codex"),
  defaultModel: null,
});
const rows = groupProjects(
  [
    project("laptop", "app", "/repo/app", true),
    project("notes-env", "notes", "/repo/notes"),
    project("build-box", "app-2", "/srv/app", true),
  ],
  [],
  { sidebarProjectGroupingMode: "repository", sidebarProjectGroupingOverrides: {} },
  EnvironmentId.make("laptop"),
).projects.map(sidebarProjectOf);
const app = rows.find((row) => row.id === "app")!;
const notes = rows.find((row) => row.id === "notes")!;

describe("New with the sidebar filtered", () => {
  it("starts in the one filtered project, in the viewed thread's member, as apps/web (#51778)", () => {
    const appKey = app.layoutKeys!.project;
    const newIn = (scopeKeys: ReadonlyArray<string>, viewed: ProjectItem | null) =>
      scopedNewThreadProject({
        scopeKeys,
        projects: rows,
        viewed:
          viewed === null ? null : { environmentId: viewed.environmentId, projectId: viewed.id },
      });
    const buildBox = project("build-box", "app-2", "/srv/app", true);
    assert.deepStrictEqual(newIn([appKey], null), app.ref);
    assert.deepStrictEqual(newIn([appKey], buildBox), {
      environmentId: buildBox.environmentId,
      projectId: buildBox.id,
    });
    // A thread in another project, two filtered projects, or none: the picker decides.
    assert.deepStrictEqual(newIn([appKey], project("notes-env", "notes", "/repo/notes")), app.ref);
    assert.isNull(newIn([appKey, notes.layoutKeys!.project], null));
    assert.isNull(newIn([], null));
  });
});
