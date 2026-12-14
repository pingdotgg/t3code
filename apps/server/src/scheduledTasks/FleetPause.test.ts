import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";

import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as FleetPause from "./FleetPause.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";
import { HERE_ENVIRONMENT_ID, layerSharedTaskIdentities } from "./sharedTaskTestLayers.ts";

const PC = EnvironmentId.make("environment-pc");
const CPC = EnvironmentId.make("environment-cpc");

const link = (environmentId: EnvironmentId, label: string) =>
  ({ environmentId, label, expiresAt: DateTime.makeUnsafe("2099-01-01T00:00:00.000Z") }) as never;

interface World {
  /** Machines that answer. */
  readonly online: Set<string>;
  readonly peerCalls: Array<{ environmentId: string; tool: string }>;
}

const layerFleetPause = (world: World) =>
  FleetPause.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerSharedTaskIdentities(),
        NodeCrypto.layer,
        Layer.mock(PeerLinks.PeerLinks)({
          enabled: Effect.succeed(true),
          listStored: Effect.succeed([link(PC, "Zoro-PC"), link(CPC, "CPC")]),
        }),
        Layer.mock(PeerMcpClient.PeerMcpClient)({
          callIfAvailable: ((request: {
            environmentId: string;
            tool: string;
            arguments: { pauseId: string; held: boolean };
          }) => {
            world.peerCalls.push(request);
            if (!world.online.has(request.environmentId)) {
              return Effect.fail(
                new OrchestratorMcpFailure({ code: "unreachable", message: "Unreachable." }),
              );
            }
            const { pauseId, held } = request.arguments;
            return Effect.succeed({ _tag: "Some", value: { pauseId, held, enabledTasks: 0 } });
          }) as never,
        }),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({
          holdFleetPause: () => Effect.succeed({ startableTasks: 0 }),
        }),
      ),
    ),
  );

const run = <A, E>(world: World, effect: Effect.Effect<A, E, FleetPause.FleetPause>) =>
  effect.pipe(
    Effect.provide(layerFleetPause(world).pipe(Layer.provideMerge(SqlitePersistence.layerMemory))),
  );

const states = (hosts: ReadonlyArray<{ environmentId: string; state: string }> | undefined) =>
  Object.fromEntries((hosts ?? []).map((host) => [host.environmentId, host.state]));

it.effect(
  "keeps an offline machine pending, leaves an exempt one alone, and verifies it on return",
  () => {
    const world: World = { online: new Set([HERE_ENVIRONMENT_ID]), peerCalls: [] };
    return run(
      world,
      Effect.gen(function* () {
        const fleet = yield* FleetPause.FleetPause;
        const first = yield* fleet.handle({
          action: "pause",
          environmentIds: [HERE_ENVIRONMENT_ID, PC],
          exemptEnvironmentIds: [CPC],
        });
        world.online.add(PC);
        yield* fleet.reconcile;
        const after = yield* fleet.handle({ action: "status" });
        expect({
          beforeReturn: states(first.pause?.hosts),
          afterReturn: states(after.pause?.hosts),
          exemptContacted: world.peerCalls.some(
            (call) => call.environmentId === CPC && call.tool === "t3_fleet_pause_hold",
          ),
        }).toEqual({
          beforeReturn: { [HERE_ENVIRONMENT_ID]: "verified", [PC]: "pending", [CPC]: "exempt" },
          afterReturn: { [HERE_ENVIRONMENT_ID]: "verified", [PC]: "verified", [CPC]: "exempt" },
          exemptContacted: false,
        });
      }),
    );
  },
);

it.effect("repeating a reconcile pushes a verified machine no more", () => {
  const world: World = { online: new Set([PC]), peerCalls: [] };
  return run(
    world,
    Effect.gen(function* () {
      const fleet = yield* FleetPause.FleetPause;
      yield* fleet.handle({ action: "pause", environmentIds: [PC] });
      yield* fleet.reconcile;
      yield* fleet.reconcile;
      expect(world.peerCalls.filter((call) => call.tool === "t3_fleet_pause_hold")).toHaveLength(1);
    }),
  );
});

it.effect("tells a machine to hold an active pause and to release a resumed one", () => {
  const world: World = { online: new Set(), peerCalls: [] };
  return run(
    world,
    Effect.gen(function* () {
      const fleet = yield* FleetPause.FleetPause;
      yield* fleet.handle({ action: "pause", environmentIds: [PC], exemptEnvironmentIds: [CPC] });
      const holding = yield* fleet.pausesFor(PC);
      const exempt = yield* fleet.pausesFor(CPC);
      yield* fleet.handle({ action: "resume" });
      const releasing = yield* fleet.pausesFor(PC);
      expect({
        holding: holding.map((pause) => pause.held),
        exempt,
        releasing: releasing.map((pause) => pause.held),
      }).toEqual({ holding: [true], exempt: [], releasing: [false] });
    }),
  );
});

it.effect("refuses a second pause while one is active", () => {
  const world: World = { online: new Set(), peerCalls: [] };
  return run(
    world,
    Effect.gen(function* () {
      const fleet = yield* FleetPause.FleetPause;
      yield* fleet.handle({ action: "pause", environmentIds: [PC] });
      const refused = yield* fleet
        .handle({ action: "pause", environmentIds: [PC] })
        .pipe(Effect.flip);
      expect(refused.message).toContain("already active");
    }),
  );
});

it.effect("applies the pauses a linked machine holds for it before launches are released", () => {
  const order: string[] = [];
  return Effect.gen(function* () {
    const released = yield* Deferred.make<void>();
    const scope = yield* Scope.make();
    yield* Effect.gen(function* () {
      const fleet = yield* FleetPause.FleetPause;
      yield* fleet.start;
    }).pipe(
      Effect.provideService(Scope.Scope, scope),
      Effect.provide(
        FleetPause.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              layerSharedTaskIdentities(),
              NodeCrypto.layer,
              Layer.mock(PeerLinks.PeerLinks)({
                enabled: Effect.succeed(true),
                listStored: Effect.succeed([link(PC, "Zoro-PC")]),
              }),
              Layer.mock(PeerMcpClient.PeerMcpClient)({
                callIfAvailable: (() =>
                  Effect.succeed({
                    _tag: "Some",
                    value: { pauses: [{ pauseId: "pause-1", held: true }] },
                  })) as never,
              }),
              Layer.mock(ScheduledTaskService.ScheduledTaskService)({
                holdFleetPause: () =>
                  Effect.sync(() => {
                    order.push("hold");
                    return { startableTasks: 0 };
                  }),
                releaseLaunches: Effect.sync(() => {
                  order.push("release");
                }).pipe(Effect.andThen(Deferred.succeed(released, undefined))),
              }),
            ),
          ),
        ),
      ),
    );
    yield* Deferred.await(released);
    yield* Scope.close(scope, { _tag: "Success", value: undefined } as never);
    expect(order).toEqual(["hold", "release"]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory));
});
