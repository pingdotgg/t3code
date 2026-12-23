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

describe("short SSH host grouping", () => {
  const sshUrl = "ssh://git@git-server:2222/owner/repo.git";
  const short = "git-server/owner/repo";
  const identity = (host: string, remoteUrl = sshUrl, shortHostKey?: string) => ({
    canonicalKey: `${host}/owner/repo`,
    locator: { source: "git-remote" as const, remoteName: "origin", remoteUrl },
    ...(shortHostKey ? { shortHostKey } : {}),
  });
  const load = (identities: ReadonlyArray<ReturnType<typeof identity>>) => {
    const ids = identities.map((_, index) => EnvironmentId.make(`environment-${index}`));
    const atoms = createEnvironmentProjectAtoms({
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
      snapshotAtom: Atom.family((id: EnvironmentId) =>
        Atom.make({
          ...v2ShellSnapshot,
          projects: [{ ...v2Project, repositoryIdentity: identities[ids.indexOf(id)]! }],
        }),
      ),
    });
    const registry = AtomRegistry.make();
    try {
      const projects = registry.get(atoms.projectsAtom);
      return {
        projects,
        groups: buildProjectGroups({
          projects,
          settings: {
            sidebarProjectGroupingMode: "repository",
            sidebarProjectGroupingOverrides: {},
          },
        }).map((group) => `${group.key} x${group.members.length}`),
      };
    } finally {
      registry.dispose();
    }
  };

  it("groups a short host with the one full name an ssh config gives it elsewhere", () => {
    const { projects, groups } = load([
      identity("git-server"),
      identity("git-server.example.ts.net", sshUrl, short),
      identity("git-server.example.ts.net", "ssh://git@git-server.example.ts.net:2222/owner/repo"),
    ]);
    expect(groups).toEqual(["git-server.example.ts.net/owner/repo x3"]);
    // Links and forge calls still see the checkout's own key.
    expect(projects[0]?.repositoryIdentity).toEqual(identity("git-server"));
  });

  it("keeps two servers behind one short host apart, and the short host with neither", () => {
    expect(
      load([
        identity("git-server"),
        identity("git-server.example.ts.net", sshUrl, short),
        identity("git-server.other.ts.net", sshUrl, short),
      ]).groups,
    ).toEqual([
      "git-server/owner/repo x1",
      "git-server.example.ts.net/owner/repo x1",
      "git-server.other.ts.net/owner/repo x1",
    ]);
  });

  it("leaves another remote with the short host's key alone: ssh config does not reach HTTPS", () => {
    expect(
      load([
        identity("git-server", "https://git-server/owner/repo.git"),
        identity("git-server.example.ts.net", sshUrl, short),
      ]).groups,
    ).toEqual(["git-server/owner/repo x1", "git-server.example.ts.net/owner/repo x1"]);
  });
});
