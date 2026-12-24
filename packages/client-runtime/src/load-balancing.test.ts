import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { HostResourcesSnapshot } from "@t3tools/contracts/resourceTelemetry";
import * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it } from "vite-plus/test";

import { balanceNewThread, newThreadPlacementAtom } from "./load-balancing.ts";
import type { EnvironmentProject } from "./state/models.ts";

const project = (environment: string) =>
  ({
    environmentId: EnvironmentId.make(environment),
    id: ProjectId.make(`project-${environment}`),
    title: "app",
    workspaceRoot: "/app",
    repositoryIdentity: { canonicalKey: "github.com/acme/app" },
  }) as unknown as EnvironmentProject;

const [busy, free, idle] = [project("busy"), project("free"), project("idle")];
const utilization: Record<string, number> = { busy: 0.9, free: 0.4, idle: 0 };

const balance = (registry: AtomRegistry.AtomRegistry) =>
  balanceNewThread({
    registry,
    server: {
      hostResources: ({ environmentId }) =>
        Atom.make(
          AsyncResult.success({
            cpuUtilization: utilization[environmentId],
            cpuCount: 8,
            totalMemoryBytes: 100,
            availableMemoryBytes: 50,
          } as HostResourcesSnapshot),
        ),
      configValueAtom: () => Atom.make(null),
    },
    project: busy,
    projects: [busy, free, idle],
    grouping: { sidebarProjectGroupingMode: "repository", sidebarProjectGroupingOverrides: {} },
    weights: { idle: 0 },
    isReady: () => true,
    now: () => 1_000,
  });

it("moves a placed draft to the freest machine, unless the user picks one while it checks", async () => {
  const registry = AtomRegistry.make();
  // The idle machine is set to Manual only.
  expect(await balance(registry)).toBe(free);

  const pending = balance(registry);
  registry.set(newThreadPlacementAtom, null);
  expect(await pending).toBeNull();
});
