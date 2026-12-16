// The machines a bot's run could go to (placementMachines.ts), read from stand-in links: a machine with the project's
// repository at another folder, one without it, one whose agent of that name is another driver, one that fails, and one
// that never answers, which is cut off at its time limit.
import { EnvironmentId, PeerLinkError } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { placeBot, readBot } from "../../../../fork/workflows/lib/bot.mjs";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import { threads } from "../workflows/threadsApi.ts";
import { WorkflowThreads, unavailable } from "../workflows/WorkflowThreads.ts";
import * as PlacementMachines from "./placementMachines.ts";

const KEY = "github.com/acme/app";
const none = { memory: "none", cpu: "none", io: "none", disk: "none" };
const load = (memoryAvailableGb: number) => ({
  machine: { pressure: none, cpuCount: 32, cpuUsedPercent: 5, memoryAvailableGb, diskFreeGb: 300 },
});
const ultraProjects = {
  projects: [{ workspaceRoot: "/srv/app", repositoryIdentity: { canonicalKey: KEY } }],
  nextCursor: null,
};

type There = {
  readonly resolve: "ok" | "fails" | "hangs";
  readonly answers?: Record<string, unknown>;
  readonly failing?: ReadonlyArray<string>;
};

const layerOf = (machines: Record<string, There>, linksOn = true) =>
  Layer.mergeAll(
    Layer.mock(ServerEnvironment.ServerEnvironment)({
      getDescriptor: Effect.succeed({
        environmentId: EnvironmentId.make("env-here"),
        label: "MacBook",
        platform: { os: "darwin", arch: "arm64" },
        serverVersion: "0.0.0",
        capabilities: { repositoryIdentity: true },
      }),
    }),
    Layer.mock(ProjectService.ProjectService)({
      listShells: () => Effect.succeed([{ workspaceRoot: "/Users/me/app/" }] as never),
    }),
    Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
      resolve: () => Effect.succeed({ canonicalKey: KEY } as never),
    }),
    Layer.mock(HostResources.HostResources)({
      read: Effect.succeed({
        sampledAt: 0,
        cpuUtilization: 0.5,
        cpuCount: 10,
        availableMemoryBytes: 8e9,
        totalMemoryBytes: 16e9,
        diskFreeBytes: 40e9,
      }),
      readPressure: Effect.succeed(none as never),
    }),
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Effect.succeed([{ instanceId: "ia", driver: "acpRegistry" }] as never),
    }),
    Layer.mock(PeerLinks.PeerLinks)({
      disabled: linksOn ? undefined : "Linked environments are off.",
      list: Effect.succeed(
        Object.keys(machines).map((id) => ({
          environmentId: EnvironmentId.make(id),
          label: id,
        })) as never,
      ),
      resolve: (environmentId) => {
        const there = machines[environmentId]!;
        if (there.resolve === "hangs") return Effect.never;
        if (there.resolve === "fails")
          return Effect.fail(
            new PeerLinkError({ reason: "unreachable", message: "No address answered." }),
          ) as never;
        return Effect.succeed({
          capabilities: { repositoryIdentity: true, launchToolScope: true, linkThreadUsage: true },
          descriptor: { platform: { os: "linux", arch: "x64" } },
        } as never);
      },
    }),
    Layer.mock(PeerMcpClient.PeerMcpClient)({
      call: (input) => {
        const there = machines[input.environmentId]!;
        if (there.failing?.includes(input.tool))
          return Effect.fail({ code: "orchestration_error", message: "no" } as never);
        return Effect.succeed(there.answers?.[input.tool] as never);
      },
    }),
  );

const read = (machines: Record<string, There>, linksOn = true, timeout = "10 seconds" as const) =>
  Effect.flatMap(PlacementMachines.make, (machinesOf) =>
    machinesOf({ project: "/Users/me/app", instanceId: "ia" }, timeout),
  ).pipe(Effect.provide(layerOf(machines, linksOn)));

const agents = (driverKind: string) => ({
  providers: [{ providerInstanceId: "ia", driverKind }],
});

it.effect(
  "here and each linked machine: the project by its repository, the agent by its driver, the load",
  () =>
    Effect.gen(function* () {
      const [here, ultra, bare, other] = yield* read({
        ultra: {
          resolve: "ok",
          answers: {
            t3_environment_read: load(54),
            t3_project_list: ultraProjects,
            orchestrator_capabilities: agents("acpRegistry"),
          },
        },
        bare: {
          resolve: "ok",
          answers: {
            t3_environment_read: load(8),
            t3_project_list: { projects: [{ workspaceRoot: "/srv/other" }], nextCursor: null },
            orchestrator_capabilities: agents("acpRegistry"),
          },
        },
        other: {
          resolve: "ok",
          answers: {
            t3_environment_read: load(8),
            t3_project_list: ultraProjects,
            // An agent of that name that is another driver isn't the record's agent.
            orchestrator_capabilities: agents("codex"),
          },
        },
      });
      assert.include(here, { machine: "here", here: true, hasProject: true, hasAgent: true });
      assert.deepStrictEqual(here?.platform, { os: "darwin" });
      assert.include(here?.room, { memoryAvailableGb: 8, cpuUsedPercent: 50, diskFreeGb: 40 });
      assert.include(ultra, {
        machine: "ultra",
        reachable: true,
        hasProject: true,
        hasAgent: true,
        projectPath: "/srv/app",
      });
      assert.include(ultra?.room, { memoryAvailableGb: 54 });
      assert.include(bare, { hasProject: false, hasAgent: true, projectPath: null });
      assert.include(other, { hasProject: true, hasAgent: false });
    }),
);

it.live(
  "a linked machine that never answers is cut off at its limit: not reachable (timed out)",
  () =>
    Effect.gen(function* () {
      const started = yield* Clock.currentTimeMillis;
      const candidates = yield* read(
        {
          silent: { resolve: "hangs" },
          down: { resolve: "fails" },
          unloaded: {
            resolve: "ok",
            answers: {
              t3_project_list: ultraProjects,
              orchestrator_capabilities: agents("acpRegistry"),
            },
            failing: ["t3_environment_read"],
          },
        },
        true,
        "100 millis" as never,
      );
      assert.isBelow((yield* Clock.currentTimeMillis) - started, 5_000);
      const byId = Object.fromEntries(candidates.map((one) => [one.machine, one]));
      assert.include(byId.silent, { reachable: false, unreachable: "timed out" });
      assert.include(byId.down, { reachable: false, unreachable: "No address answered." });
      // Its load unread, it's still reachable, with its room unknown.
      assert.include(byId.unloaded, { reachable: true, hasProject: true, room: null });
      const { bot } = readBot("docs", {
        project: "/Users/me/app",
        agent: { instanceId: "ia", model: "m", ceiling: true },
        instructions: "Keep the docs right.",
      });
      const placed = placeBot(bot!, candidates);
      assert.strictEqual(placed.machine, "here");
      const verdicts = Object.fromEntries(
        placed.considered.map((row) => [row.machine, row.verdict]),
      );
      assert.strictEqual(verdicts.silent, "not reachable (timed out)");
      assert.strictEqual(verdicts.unloaded, "its room can't be read");
    }),
);

it.effect("with linked environments off, only here", () =>
  Effect.gen(function* () {
    const candidates = yield* read({ ultra: { resolve: "ok" } }, false);
    assert.deepStrictEqual(
      candidates.map((one) => one.machine),
      ["here"],
    );
  }),
);

it.effect(
  "a step reads the machines through threads.machines, and is told why when this server can't",
  () =>
    Effect.gen(function* () {
      const input = { project: "/Users/me/app", instanceId: "ia" };
      const listed = yield* threads
        .machines(input)
        .pipe(
          Effect.provideService(
            WorkflowThreads,
            WorkflowThreads.of({ ...unavailable, machines: () => Effect.succeed([]) }),
          ),
        );
      assert.deepStrictEqual(listed, []);
      const refused = yield* Effect.flip(
        threads.machines(input).pipe(Effect.provideService(WorkflowThreads, unavailable)),
      );
      assert.include(refused.reason, "can't read its machines");
    }),
);
