import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Option from "effect/Option";
import { it as effectIt } from "@effect/vitest";
import { describe, expect, it } from "vite-plus/test";

import { PrimaryConnectionTarget } from "../connection/model.ts";
import { createEnvironmentProjectAtoms } from "./projectEntities.ts";
import { recordServerPath } from "./repositoryServerPaths.ts";
import { v2Project, v2ShellSnapshot } from "./orchestrationV2TestFixtures.ts";

const environmentId = EnvironmentId.make("local");
const remoteEnvironmentId = EnvironmentId.make("remote");

function makeHarness(withConfig = true) {
  const snapshotAtom = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make({
      ...v2ShellSnapshot,
      projects: [
        { ...v2Project, title: "No project" },
        {
          ...v2Project,
          title: "No project",
          id: ProjectId.make("ordinary"),
          workspaceRoot: "/repo",
        },
      ],
    }),
  );
  const configAtom = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make<(Pick<ServerConfig, "scratchWorkspaceRoot"> & { revision?: number }) | null>(null),
  );
  const catalogValueAtom = Atom.make({
    isReady: true,
    entries: new Map(
      [environmentId, remoteEnvironmentId].map((id) => [
        id,
        {
          target: new PrimaryConnectionTarget({
            environmentId: id,
            label: id,
            httpBaseUrl: `https://${id}.example.test`,
            wsBaseUrl: `wss://${id}.example.test`,
          }),
          profile: Option.none(),
          enabled: true,
        },
      ]),
    ),
  });
  const projects = createEnvironmentProjectAtoms({
    catalogValueAtom,
    snapshotAtom,
    ...(withConfig ? { serverConfigValueAtom: configAtom } : {}),
  });
  return { registry: AtomRegistry.make(), projects, configAtom, snapshotAtom, catalogValueAtom };
}

// regression: #20226
effectIt.effect("names a repository without the path its own server is mounted below", () =>
  Effect.gen(function* () {
    const { registry, projects, snapshotAtom } = makeHarness(false);
    yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
    const snapshot = registry.get(snapshotAtom(environmentId));
    registry.set(snapshotAtom(environmentId), {
      ...snapshot,
      projects: [
        {
          ...v2Project,
          repositoryIdentity: {
            // An SSH checkout names the path too: links pasted into its threads start with it.
            canonicalKey: "code.example.test/team/app",
            locator: {
              source: "git-remote",
              remoteName: "origin",
              remoteUrl: "git@code.example.test:team/app.git",
            },
            displayName: "team/app",
            serverPath: "gitlab",
          },
        },
        {
          ...v2Project,
          id: ProjectId.make("ssh"),
          repositoryIdentity: {
            canonicalKey: "code.example.test/gitlab/native/app",
            locator: {
              source: "git-remote",
              remoteName: "origin",
              remoteUrl: "git@code.example.test:gitlab/native/app.git",
            },
            displayName: "gitlab/native/app",
            serverPath: "gitlab",
          },
        },
        {
          ...v2Project,
          id: ProjectId.make("fork"),
          repositoryIdentity: {
            canonicalKey: "code.example.test/parent/app",
            locator: {
              source: "git-remote",
              remoteName: "upstream",
              remoteUrl: "git@code.example.test:parent/app.git",
            },
            displayName: "parent/app",
            serverPath: "gitlab",
            // A fork's issues are filed under its origin, which nothing else here names.
            origin: {
              canonicalKey: "code.example.test/gitlab/fork/app",
              remoteUrl: "git@code.example.test:gitlab/fork/app.git",
              displayName: "gitlab/fork/app",
            },
          },
        },
      ],
    });
    const label = registry.get(projects.repositoryLabelAtom(environmentId));
    expect(label("code.example.test", "gitlab/team/app")).toBe("team/app");
    expect(label("code.example.test", "gitlab/gitlab/app")).toBe("gitlab/app");
    // `gitlab/app` is a group called like the path: no web address there is that short.
    expect(label("code.example.test", "gitlab/app")).toBe("gitlab/app");
    expect(label("gitlab.com", "gitlab/team/app")).toBe("gitlab/team/app");
    // An SSH checkout in a group called like the path is named by the server, not a web address.
    expect(label("code.example.test", "gitlab/native/app")).toBe("gitlab/native/app");
    expect(label("code.example.test", "gitlab/fork/app")).toBe("gitlab/fork/app");

    // A repository tracked in another folder is on a host that no project's identity names.
    const reply = (repository: string, webName: string) =>
      recordServerPath(
        { environmentId, input: { host: "folder.example.test" } },
        {
          repository,
          url: `https://folder.example.test/${webName}/-/merge_requests/7`,
          serverPath: "gitlab",
        },
        registry,
      );
    yield* reply("gitlab/team/app", "gitlab/team/app");
    // The address of an SSH folder's pull request has the path before the folder's own name.
    yield* reply("gitlab/native/app", "gitlab/gitlab/native/app");
    const labelWithReplies = registry.get(projects.repositoryLabelAtom(environmentId));
    expect(labelWithReplies("folder.example.test", "gitlab/team/app")).toBe("team/app");
    expect(labelWithReplies("folder.example.test", "gitlab/native/app")).toBe("gitlab/native/app");
    expect(labelWithReplies("code.example.test", "gitlab/team/app")).toBe("team/app");

    // Another network's server can have the same hostname and a group called like the path.
    const remoteLabel = registry.get(projects.repositoryLabelAtom(remoteEnvironmentId));
    expect(remoteLabel("code.example.test", "gitlab/team/app")).toBe("gitlab/team/app");
    expect(remoteLabel("folder.example.test", "gitlab/team/app")).toBe("gitlab/team/app");
  }),
);

describe("project scratch identity", () => {
  it("updates a loaded project when config arrives, preserving unrelated projects and snapshots", () => {
    const { registry, projects, configAtom, snapshotAtom } = makeHarness();
    try {
      const initial = registry.get(projects.projectsAtom);
      const source = registry.get(snapshotAtom(environmentId));
      registry.set(configAtom(environmentId), {
        scratchWorkspaceRoot: `${v2Project.workspaceRoot}/`,
      });
      const next = registry.get(projects.projectsAtom);

      expect(next[0]?.isScratch).toBe(true);
      expect(next[0]).not.toBe(initial[0]);
      expect(next.slice(1)).toEqual(initial.slice(1));
      for (let index = 1; index < initial.length; index++) {
        expect(next[index]).toBe(initial[index]);
      }
      expect(registry.get(snapshotAtom(environmentId))).toBe(source);
      expect(v2Project).not.toHaveProperty("isScratch");

      registry.set(configAtom(environmentId), {
        scratchWorkspaceRoot: v2Project.workspaceRoot,
        revision: 1,
      });
      expect(registry.get(projects.projectsAtom)).toBe(next);

      registry.set(configAtom(environmentId), { scratchWorkspaceRoot: "/repo" });
      const changedRoot = registry.get(projects.projectsAtom);
      expect(changedRoot[0]).not.toHaveProperty("isScratch");
      expect(changedRoot[1]?.isScratch).toBe(true);
      expect(changedRoot[2]).toBe(initial[2]);

      registry.set(configAtom(environmentId), null);
      expect(registry.get(projects.projectsAtom).every((project) => !project.isScratch)).toBe(true);
    } finally {
      registry.dispose();
    }
  });
});
