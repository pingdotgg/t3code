import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RepositoryIdentity,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { assert, describe, it } from "@effect/vitest";

import { parseUiState } from "../../lib/appsWebUiState.ts";
import { firstInProjectOrder, groupProjects } from "../../lib/projectGroups.ts";
import type { ProjectItem } from "../../model.ts";
import {
  environmentScopeKeys,
  folderExpanded,
  inProjectOrder,
  scopedNewThreadProject,
  scopeKeysOf,
  scopeRefsOf,
} from "./appsWebSidebar.ts";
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

describe("the sidebar's environment filter", () => {
  it("keeps the project when switching hosts through an empty selection, as apps/web", () => {
    const laptop = EnvironmentId.make("laptop");
    const buildBox = EnvironmentId.make("build-box");
    const environmentIds = [laptop, buildBox];
    const shown = (excluded: ReadonlyArray<EnvironmentId>) =>
      groupProjects(
        [
          project("laptop", "app", "/repo/app", true),
          project("build-box", "app-2", "/srv/app", true),
        ].filter((candidate) => !excluded.includes(candidate.environmentId)),
        [],
        { sidebarProjectGroupingMode: "repository", sidebarProjectGroupingOverrides: {} },
        laptop,
      ).projects.map(sidebarProjectOf);
    const keysAfter = (
      keys: ReadonlyArray<string>,
      before: ReadonlyArray<EnvironmentId>,
      excluded: ReadonlyArray<EnvironmentId>,
    ) =>
      environmentScopeKeys({
        keys,
        projects: shown(before),
        environmentIds,
        excluded: new Set(excluded),
      });
    const keys = [shown([buildBox])[0]!.layoutKeys!.project];
    // Hiding the only machine the filtered project shows on drops it from the filter.
    assert.deepStrictEqual(keysAfter(keys, [buildBox], [laptop]), []);
    // Hiding every machine on the way to another keeps it, and it comes back on that machine.
    const saved = keysAfter(keys, [buildBox], environmentIds);
    assert.deepStrictEqual(saved, keys);
    const restored = keysAfter(saved, environmentIds, [laptop]);
    assert.deepStrictEqual(restored, keys);
    assert.deepStrictEqual(scopeRefsOf(restored, shown([laptop])), [
      { environmentId: buildBox, projectId: ProjectId.make("app-2") },
    ]);
  });
});

describe("the sidebar's keys in apps/web's UI state", () => {
  it("are apps/web's: the group key, then each member's physical and pre-v1 path keys", () => {
    assert.deepStrictEqual(app.layoutKeys, {
      project: "github.com/acme/app",
      expansion: [
        "github.com/acme/app",
        "laptop:/repo/app",
        "build-box:/srv/app",
        "legacy-project-cwd:/repo/app",
        "legacy-project-cwd:/srv/app",
      ],
      order: [
        "laptop:/repo/app",
        "legacy-project-cwd:/repo/app",
        "build-box:/srv/app",
        "legacy-project-cwd:/srv/app",
      ],
    });
    assert.strictEqual(notes.layoutKeys?.project, "notes-env:/repo/notes");
  });

  it("read what apps/web saved, a folder by any of its keys, the filter by group key", () => {
    // A renderer-state file from before v1, which kept folders and order by path.
    const legacy = parseUiState(
      JSON.stringify({ expandedProjectCwds: ["/srv/app"], projectOrderCwds: ["/repo/notes"] }),
    );
    // Only expanded folders were listed then: every other one starts closed.
    assert.isTrue(folderExpanded(legacy.projectExpandedById, app));
    assert.isFalse(folderExpanded(legacy.projectExpandedById, notes));
    assert.deepStrictEqual(
      inProjectOrder([app, notes], legacy.projectOrder).map((row) => row.id),
      ["notes", "app"],
    );
    // A group is placed by whichever member the order names first.
    assert.deepStrictEqual(
      inProjectOrder([notes, app], ["build-box:/srv/app", "notes-env:/repo/notes"]).map(
        (row) => row.id,
      ),
      ["app", "notes"],
    );
    assert.deepStrictEqual(scopeRefsOf(["notes-env:/repo/notes"], rows), [notes.ref]);
    assert.deepStrictEqual(scopeKeysOf([app.ref], rows), ["github.com/acme/app"]);
  });
});

describe("a new thread's default project", () => {
  it("is the first open project in apps/web's manual order, by any checkout's key", () => {
    const projects = [
      project("laptop", "app", "/repo/app", true),
      project("notes-env", "notes", "/repo/notes"),
    ];
    assert.strictEqual(
      firstInProjectOrder(projects, ["gone:/x", "legacy-project-cwd:/repo/notes"])?.id,
      "notes",
    );
    assert.isUndefined(firstInProjectOrder(projects, []));
    assert.isUndefined(
      firstInProjectOrder([{ ...projects[1]!, archived: true }], ["notes-env:/repo/notes"]),
    );
  });
});
