import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Option from "effect/Option";
import { describe, expect, it } from "vite-plus/test";

import { PrimaryConnectionTarget } from "../connection/model.ts";
import { createEnvironmentProjectAtoms } from "./projectEntities.ts";
import { buildProjectGroups } from "./projectGrouping.ts";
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

describe("one repository on machines with different ssh configs", () => {
  // [host in the remote, host ssh maps it to, scheme], one per machine.
  const groupsOf = (machines: ReadonlyArray<readonly [string, string, string?]>) => {
    const ids = machines.map((_, index) => EnvironmentId.make(`machine-${index}`));
    const projects = createEnvironmentProjectAtoms({
      catalogValueAtom: Atom.make({
        isReady: true,
        entries: new Map(
          ids.map((id) => [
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
      }),
      snapshotAtom: Atom.family((id: EnvironmentId) => {
        const [written, resolved, scheme = "ssh"] = machines[ids.indexOf(id)]!;
        return Atom.make({
          ...v2ShellSnapshot,
          projects: [
            {
              ...v2Project,
              repositoryIdentity: {
                canonicalKey: `${resolved}/owner/repo`,
                locator: {
                  source: "git-remote" as const,
                  remoteName: "origin",
                  remoteUrl: `${scheme}://git@${written}:2222/owner/repo.git`,
                },
              },
            },
          ],
        });
      }),
    });
    const registry = AtomRegistry.make();
    try {
      return buildProjectGroups({
        projects: registry.get(projects.projectsAtom),
        settings: { sidebarProjectGroupingMode: "repository", sidebarProjectGroupingOverrides: {} },
      }).map((group) => group.members.length);
    } finally {
      registry.dispose();
    }
  };

  it.each([
    [
      "only one maps the host",
      [
        ["gitea", "gitea"],
        ["gitea", "gitea.example.ts.net"],
      ],
      [2],
    ],
    [
      "two aliases map to one host",
      [
        ["work", "git.example.org"],
        ["office", "git.example.org"],
      ],
      [2],
    ],
    [
      "one alias maps to two hosts",
      [
        ["work", "a.example"],
        ["work", "b.example"],
      ],
      [1, 1],
    ],
    [
      "an unmapped alias is ambiguous",
      [
        ["work", "work"],
        ["work", "a.example"],
        ["work", "b.example"],
      ],
      [1, 1, 1],
    ],
    [
      "one alias maps to the other alias's name",
      [
        ["office", "git"],
        ["git", "github.com"],
      ],
      [1, 1],
    ],
    [
      "an HTTPS remote names the other machine's alias",
      [
        ["git", "git", "https"],
        ["git", "github.com"],
      ],
      [1, 1],
    ],
  ] as const)("groups checkouts when %s", (_name, machines, expected) => {
    expect(groupsOf(machines)).toEqual(expected);
  });
});
