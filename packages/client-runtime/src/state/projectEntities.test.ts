import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Option from "effect/Option";
import { describe, expect, it } from "vite-plus/test";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import { createEnvironmentProjectAtoms } from "./projectEntities.ts";
import { EMPTY_SHELL_STATE } from "./environmentShells.ts";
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
  const configLoadedAtom = Atom.family((_environmentId: EnvironmentId) => Atom.make(false));
  const shellStateAtom = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make({ ...EMPTY_SHELL_STATE }),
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
  const connectionAtom = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make(AsyncResult.success<SupervisorConnectionState>(AVAILABLE_CONNECTION_STATE)),
  );
  const projects = createEnvironmentProjectAtoms({
    connectionStateAtom: connectionAtom,
    catalogValueAtom,
    snapshotAtom,
    shellStateValueAtom: shellStateAtom,
    ...(withConfig
      ? { serverConfigValueAtom: configAtom, serverConfigLoadedAtom: configLoadedAtom }
      : {}),
  });
  return {
    registry: AtomRegistry.make(),
    projects,
    configAtom,
    configLoadedAtom,
    connectionAtom,
    snapshotAtom,
    shellStateAtom,
  };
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

  it("lists the unarchived scratch project of a disconnected environment only", () => {
    const { registry, projects, configAtom, connectionAtom, snapshotAtom } = makeHarness();
    try {
      for (const id of [environmentId, remoteEnvironmentId]) {
        registry.set(configAtom(id), { scratchWorkspaceRoot: v2Project.workspaceRoot });
      }
      registry.set(
        connectionAtom(remoteEnvironmentId),
        AsyncResult.success({ ...AVAILABLE_CONNECTION_STATE, phase: "connected" as const }),
      );
      const offline = registry.get(projects.offlineScratchProjectsAtom);
      expect([...offline.keys()]).toEqual([environmentId]);
      expect(offline.get(environmentId)).toMatchObject({ id: v2Project.id, isScratch: true });

      const snapshot = registry.get(snapshotAtom(environmentId));
      registry.set(snapshotAtom(environmentId), {
        ...snapshot,
        projects: snapshot.projects.map((project) => ({
          ...project,
          archivedAt: v2Project.updatedAt,
        })),
      });
      expect(registry.get(projects.offlineScratchProjectsAtom).size).toBe(0);
    } finally {
      registry.dispose();
    }
  });

  it("is ready for offline scratch links once each disconnected cache is read, even if empty", () => {
    const { registry, projects, configLoadedAtom, connectionAtom, shellStateAtom } = makeHarness();
    const ready = () => registry.get(projects.offlineScratchProjectsReadyAtom);
    try {
      // The connected environment's unread cache does not count.
      registry.set(
        connectionAtom(remoteEnvironmentId),
        AsyncResult.success({ ...AVAILABLE_CONNECTION_STATE, phase: "connected" as const }),
      );
      registry.set(shellStateAtom(environmentId), EMPTY_SHELL_STATE);
      expect(ready()).toBe(false);
      registry.set(configLoadedAtom(environmentId), true);
      expect(ready()).toBe(false);
      registry.set(shellStateAtom(environmentId), { ...EMPTY_SHELL_STATE });
      expect(ready()).toBe(true);
    } finally {
      registry.dispose();
    }
  });
});
