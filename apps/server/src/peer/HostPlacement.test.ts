import { assert, it } from "@effect/vitest";
import { ProjectId, ProviderInstanceId } from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import * as HostPlacement from "./HostPlacement.ts";
import { hostMocks, load, REPOSITORY, type Peer } from "./HostPlacement.testkit.ts";

type Calls = ReadonlyArray<{ environmentId: string; tool: string; args: unknown }>;

const placement = (input: {
  readonly here: ReturnType<typeof load>;
  readonly peers: ReadonlyArray<Peer>;
  readonly enabled?: boolean;
}) => {
  const listings = Ref.makeUnsafe(0);
  const calls = Ref.makeUnsafe<Calls>([]);
  return {
    calls,
    listings,
    layer: HostPlacement.layer.pipe(Layer.provide(hostMocks({ ...input, calls, listings }))),
  };
};

const request = {
  projectId: ProjectId.make("project-here"),
  instanceId: ProviderInstanceId.make("claude_here"),
  runtimeMode: "full-access",
  interactionMode: "default",
  probeTimeout: Duration.seconds(15),
  reuseProbesFor: Duration.zero,
} satisfies HostPlacement.PlacementRequest;

const choose = (override: Partial<HostPlacement.PlacementRequest> = {}) =>
  Effect.gen(function* () {
    const placement = yield* HostPlacement.HostPlacement;
    return yield* placement.choose({ ...request, ...override });
  });

const chosenIds = (picks: ReadonlyArray<Option.Option<HostPlacement.HostOffer>>) =>
  picks.map((pick) => Option.getOrUndefined(pick)?.link.environmentId ?? "here");

it.effect("picks the least busy linked machine with the repository and a usable instance", () => {
  const { layer } = placement({
    here: load(0.9, 10),
    peers: [
      { environmentId: "box-2", resources: load(0.2, 100) },
      { environmentId: "box-3", resources: load(0.6, 60) },
    ],
  });
  return Effect.gen(function* () {
    const picked = yield* choose();
    assert.deepEqual(Option.getOrUndefined(picked)?.link.environmentId, "box-2");
    assert.equal(Option.getOrUndefined(picked)?.projectId, "project-box-2");
    // The driver of the instance here, on the machine's own instance of it.
    assert.equal(Option.getOrUndefined(picked)?.instanceId, "claude_box-2");
  }).pipe(Effect.provide(layer));
});

it.effect("starts here when this server is the least busy", () => {
  const { layer } = placement({
    here: load(0.1, 110),
    peers: [{ environmentId: "box-2", resources: load(0.7, 40) }],
  });
  return Effect.gen(function* () {
    assert.isTrue(Option.isNone(yield* choose()));
  }).pipe(Effect.provide(layer));
});

it.effect("spreads consecutive picks over equal machines, counting the ones made here", () => {
  const { layer } = placement({
    here: load(0.1, 100),
    peers: [{ environmentId: "box-2", resources: load(0.1, 100) }],
  });
  return Effect.gen(function* () {
    const picks = yield* Effect.forEach([0, 1, 2, 3, 4, 5], () => choose());
    // Equal machines tie, and a tie starts here.
    assert.deepEqual(chosenIds(picks), ["here", "box-2", "here", "box-2", "here", "box-2"]);
  }).pipe(Effect.provide(layer));
});

it.effect("spreads picks made together, as a burst of delegated children is", () => {
  const { layer } = placement({
    here: load(0.1, 100),
    peers: [
      { environmentId: "box-2", resources: load(0.1, 100) },
      { environmentId: "box-3", resources: load(0.1, 100) },
    ],
  });
  return Effect.gen(function* () {
    const picks = yield* Effect.all([choose(), choose(), choose(), choose(), choose(), choose()], {
      concurrency: "unbounded",
    });
    const counts = new Map<string, number>();
    for (const id of chosenIds(picks)) counts.set(id, (counts.get(id) ?? 0) + 1);
    assert.deepEqual(Object.fromEntries(counts), { here: 2, "box-2": 2, "box-3": 2 });
  }).pipe(Effect.provide(layer));
});

it.effect("stops counting a pick against its machine after a minute", () => {
  const { layer } = placement({
    here: load(0.1, 100),
    peers: [{ environmentId: "box-2", resources: load(0.1, 100) }],
  });
  return Effect.gen(function* () {
    assert.isTrue(Option.isNone(yield* choose()));
    yield* TestClock.adjust("59 seconds");
    assert.isTrue(Option.isSome(yield* choose()));
    yield* TestClock.adjust("2 seconds");
    // The first pick has aged out; the second still counts against box-2.
    assert.isTrue(Option.isNone(yield* choose()));
  }).pipe(Effect.provide(layer));
});

it.effect("leaves out machines that cannot take the chat, and starts here if none can", () => {
  const { layer, calls } = placement({
    here: load(0.9, 10),
    peers: [
      // An older server reports no load.
      { environmentId: "old", resources: undefined },
      {
        environmentId: "other-repo",
        resources: load(0, 120),
        projects: [{ id: "p", canonicalKey: "github.com/acme/other" }],
      },
      {
        environmentId: "two-clones",
        resources: load(0, 120),
        projects: [
          { id: "a", canonicalKey: REPOSITORY },
          { id: "b", canonicalKey: REPOSITORY },
        ],
      },
      { environmentId: "read-only", resources: load(0, 120), access: "read-only" },
      // A narrower link would hold a full-access chat below its mode.
      { environmentId: "approval", resources: load(0, 120), access: "approval-required" },
      { environmentId: "asleep", resources: load(0, 120), status: "unreachable" },
    ],
  });
  return Effect.gen(function* () {
    assert.isTrue(Option.isNone(yield* choose()));
    const asked = new Set((yield* Ref.get(calls)).map((call) => call.environmentId));
    for (const left of ["read-only", "approval", "asleep"]) assert.isFalse(asked.has(left));
  }).pipe(Effect.provide(layer));
});

it.effect("starts here when linked environments are off", () => {
  const { layer, calls } = placement({
    here: load(0.9, 10),
    peers: [{ environmentId: "box-2", resources: load(0.1, 100) }],
    enabled: false,
  });
  return Effect.gen(function* () {
    assert.isTrue(Option.isNone(yield* choose()));
    assert.deepEqual(yield* Ref.get(calls), []);
  }).pipe(Effect.provide(layer));
});

it.effect("leaves out a machine whose answer fails, and starts here if it was the only one", () => {
  const { layer } = placement({
    here: load(0.9, 10),
    peers: [{ environmentId: "box-2", resources: load(0.1, 100), reading: "fail" }],
  });
  return Effect.gen(function* () {
    assert.isTrue(Option.isNone(yield* choose()));
  }).pipe(Effect.provide(layer));
});

it.effect("does not wait on a machine past the probe timeout", () => {
  const { layer } = placement({
    here: load(0.9, 10),
    peers: [
      { environmentId: "stuck", resources: load(0, 120), reading: "hang" },
      { environmentId: "box-3", resources: load(0.5, 60) },
    ],
  });
  return Effect.gen(function* () {
    const fiber = yield* choose({ probeTimeout: Duration.seconds(3) }).pipe(Effect.forkChild);
    yield* TestClock.adjust("3 seconds");
    const picked = yield* Fiber.join(fiber);
    assert.equal(Option.getOrUndefined(picked)?.link.environmentId, "box-3");
  }).pipe(Effect.provide(layer));
});

it.effect("reuses a probe for the window it is asked to, a dead machine's included", () => {
  const { layer, calls } = placement({
    here: load(0.9, 10),
    peers: [
      { environmentId: "box-2", resources: load(0.1, 100) },
      { environmentId: "stuck", resources: load(0, 120), reading: "fail" },
    ],
  });
  const reads = Effect.map(Ref.get(calls), (all) =>
    all.filter((call) => call.tool === "t3_environment_read").map((call) => call.environmentId),
  );
  return Effect.gen(function* () {
    const reuse = { reuseProbesFor: Duration.seconds(5) };
    yield* choose(reuse);
    yield* TestClock.adjust("4 seconds");
    yield* choose(reuse);
    assert.deepEqual((yield* reads).toSorted(), ["box-2", "stuck"]);
    yield* TestClock.adjust("2 seconds");
    yield* choose(reuse);
    assert.deepEqual((yield* reads).toSorted(), ["box-2", "box-2", "stuck", "stuck"]);
  }).pipe(Effect.provide(layer));
});

it.effect("reads the link list once for the window it is asked to reuse probes", () => {
  const { layer, listings } = placement({
    here: load(0.9, 10),
    peers: [{ environmentId: "box-2", resources: load(0.1, 100) }],
  });
  return Effect.gen(function* () {
    const reuse = { reuseProbesFor: Duration.seconds(5) };
    yield* choose(reuse);
    yield* TestClock.adjust("4 seconds");
    yield* choose(reuse);
    assert.equal(yield* Ref.get(listings), 1);
    yield* TestClock.adjust("2 seconds");
    yield* choose(reuse);
    assert.equal(yield* Ref.get(listings), 2);
    // A caller that reuses nothing always reads it.
    yield* choose();
    assert.equal(yield* Ref.get(listings), 3);
  }).pipe(Effect.provide(layer));
});

it.effect("treats a reused reading as the age it has, so a stale one is not chosen", () => {
  const { layer } = placement({
    here: load(0.9, 10),
    peers: [{ environmentId: "box-2", resources: load(0.1, 100) }],
  });
  return Effect.gen(function* () {
    const reuse = { reuseProbesFor: Duration.seconds(60) };
    assert.isTrue(Option.isSome(yield* choose(reuse)));
    yield* TestClock.adjust("16 seconds");
    // Within the window the probe is reused, but the load it carries is too old to trust.
    assert.isTrue(Option.isNone(yield* choose(reuse)));
  }).pipe(Effect.provide(layer));
});

it.effect("is a no-op without a layer", () =>
  Effect.gen(function* () {
    assert.isTrue(Option.isNone(yield* choose()));
  }),
);
