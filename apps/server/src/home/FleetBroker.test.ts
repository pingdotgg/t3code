import { expect, it } from "@effect/vitest";
import { noPeerLinksLayer } from "./HomeTestkit.ts";
import {
  EnvironmentId,
  type FleetHostRequest,
  type FleetInvokeInput,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as FleetBroker from "./FleetBroker.ts";

const hub = EnvironmentId.make("hub");
const studio = EnvironmentId.make("studio");
const layer = FleetBroker.layer.pipe(
  Layer.provide(Layer.merge(NodeCrypto.layer, noPeerLinksLayer)),
);

const invoke: FleetInvokeInput = {
  actor: { environmentId: hub, threadId: ThreadId.make("home") },
  request: { op: "requests.list", input: { threadId: ThreadId.make("t") } },
};

// Keeps the desktop's stream open, as a live renderer does, and hands back the first request.
const serve = (requests: Stream.Stream<FleetHostRequest>) =>
  Effect.gen(function* () {
    const first = yield* Deferred.make<FleetHostRequest>();
    yield* Stream.runForEach(requests, (request) => Deferred.succeed(first, request)).pipe(
      Effect.forkScoped,
    );
    return first;
  });

const host = (clientId: string, connected = true) => ({
  clientId,
  environments: [{ environmentId: studio, label: "Studio", connected }],
});

it.effect("fails fast when no desktop window relays", () =>
  Effect.gen(function* () {
    const broker = yield* FleetBroker.FleetBroker;
    const error = yield* broker.invoke(studio, invoke).pipe(Effect.asVoid, Effect.flip);
    expect(error.code).toBe("environment_unavailable");
  }).pipe(Effect.provide(layer)),
);

it.effect("relays a call through the desktop and decodes the answer", () =>
  Effect.gen(function* () {
    const broker = yield* FleetBroker.FleetBroker;
    const firstRequest = yield* serve(yield* broker.connect(host("desktop")));
    yield* Effect.yieldNow;
    const call = yield* broker.invoke(studio, invoke).pipe(Effect.forkScoped);
    const request = yield* Deferred.await(firstRequest);
    expect(request).toMatchObject({ environmentId: studio, invoke });
    yield* broker.respond({ requestId: request.requestId, result: { requestIds: [] } });
    expect(yield* Fiber.join(call)).toEqual({ requestIds: [] });
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("refuses an environment the desktop reports offline", () =>
  Effect.gen(function* () {
    const broker = yield* FleetBroker.FleetBroker;
    yield* serve(yield* broker.connect(host("desktop", false)));
    yield* Effect.yieldNow;
    const error = yield* broker.invoke(studio, invoke).pipe(Effect.asVoid, Effect.flip);
    expect(error.message).toContain("offline");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("a newer desktop registration fails calls the old one still owed", () =>
  Effect.gen(function* () {
    const broker = yield* FleetBroker.FleetBroker;
    const firstRequest = yield* serve(yield* broker.connect(host("old")));
    yield* Effect.yieldNow;
    const call = yield* broker
      .invoke(studio, invoke)
      .pipe(Effect.asVoid, Effect.flip, Effect.forkScoped);
    yield* Deferred.await(firstRequest);
    yield* serve(yield* broker.connect(host("new")));
    const error = yield* Fiber.join(call);
    expect(error.code).toBe("environment_unavailable");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

const mini = EnvironmentId.make("mini-pc");
const limits: PeerMcpClient.PeerCallLimits = {
  runtimeMode: "full-access",
  interactionMode: "default",
};

type PeerCall = Parameters<PeerMcpClient.PeerMcpClient["Service"]["call"]>[0];

/** A broker whose server has peer links to `names`, and a peer that answers with `answer`. */
const linkedLayer = (
  names: ReadonlyArray<{ environmentId: EnvironmentId; label: string }>,
  options: { readonly enabled?: boolean; readonly answer?: unknown } = {},
) => {
  const calls: Array<PeerCall> = [];
  const layer = FleetBroker.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeCrypto.layer,
        Layer.mock(PeerLinks.PeerLinks)({
          disabled: options.enabled === false ? "Linked environments are off." : undefined,
          names: Effect.succeed(names),
        }),
        Layer.mock(PeerMcpClient.PeerMcpClient)({
          call: ((input: PeerCall) =>
            Effect.sync(() => {
              calls.push(input);
              return { result: options.answer ?? { requestIds: [] } };
            })) as PeerMcpClient.PeerMcpClient["Service"]["call"],
        }),
      ),
    ),
  );
  return { layer, calls };
};

it.effect("reaches the linked environments a desktop window does not relay", () => {
  const { layer } = linkedLayer([
    { environmentId: studio, label: "Studio link" },
    { environmentId: mini, label: "Mini PC" },
  ]);
  return Effect.gen(function* () {
    const broker = yield* FleetBroker.FleetBroker;
    expect(yield* broker.reach).toEqual({
      hostConnected: false,
      environments: [
        { environmentId: studio, label: "Studio link", connected: true },
        { environmentId: mini, label: "Mini PC", connected: true },
      ],
    });
    yield* serve(yield* broker.connect(host("desktop", false)));
    yield* Effect.yieldNow;
    // The window's own entry wins, offline state included, and the unrelayed link follows it.
    expect(yield* broker.reach).toEqual({
      hostConnected: true,
      environments: [
        { environmentId: studio, label: "Studio", connected: false },
        { environmentId: mini, label: "Mini PC", connected: true },
      ],
    });
  }).pipe(Effect.scoped, Effect.provide(layer));
});

it.effect("reaches no linked environment while Linked environments is off", () => {
  const { layer } = linkedLayer([{ environmentId: mini, label: "Mini PC" }], { enabled: false });
  return Effect.gen(function* () {
    const broker = yield* FleetBroker.FleetBroker;
    expect((yield* broker.reach).environments).toEqual([]);
  }).pipe(Effect.provide(layer));
});

it.effect("calls a linked environment over its link with the caller's limits", () => {
  const { layer, calls } = linkedLayer([{ environmentId: mini, label: "Mini PC" }], {
    answer: { requestIds: ["r1"] },
  });
  const narrowed = { runtimeMode: "auto", interactionMode: "plan" } as const;
  return Effect.gen(function* () {
    const broker = yield* FleetBroker.FleetBroker;
    expect(yield* broker.invoke(mini, invoke, narrowed)).toEqual({ requestIds: ["r1"] });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      environmentId: mini,
      tool: "t3_fleet_invoke",
      arguments: invoke,
      limits: narrowed,
    });
  }).pipe(Effect.provide(layer));
});

it.effect("still relays an environment the desktop window reaches, even with a link to it", () => {
  const { layer, calls } = linkedLayer([{ environmentId: studio, label: "Studio link" }]);
  return Effect.gen(function* () {
    const broker = yield* FleetBroker.FleetBroker;
    const firstRequest = yield* serve(yield* broker.connect(host("desktop")));
    yield* Effect.yieldNow;
    const call = yield* broker.invoke(studio, invoke, limits).pipe(Effect.forkScoped);
    const request = yield* Deferred.await(firstRequest);
    yield* broker.respond({ requestId: request.requestId, result: { requestIds: [] } });
    expect(yield* Fiber.join(call)).toEqual({ requestIds: [] });
    expect(calls).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(layer));
});

it.effect("without the caller's limits, only a desktop window can relay the call", () => {
  const { layer, calls } = linkedLayer([{ environmentId: mini, label: "Mini PC" }]);
  return Effect.gen(function* () {
    const broker = yield* FleetBroker.FleetBroker;
    const error = yield* broker.invoke(mini, invoke).pipe(Effect.asVoid, Effect.flip);
    expect(error.code).toBe("environment_unavailable");
    expect(error.message).toContain("No desktop window");
    expect(calls).toEqual([]);
  }).pipe(Effect.provide(layer));
});

it.effect(
  "with Linked environments off, a call that has limits fails as it did before links",
  () => {
    const { layer, calls } = linkedLayer([{ environmentId: mini, label: "Mini PC" }], {
      enabled: false,
    });
    return Effect.gen(function* () {
      const broker = yield* FleetBroker.FleetBroker;
      const error = yield* broker.invoke(mini, invoke, limits).pipe(Effect.asVoid, Effect.flip);
      expect(error.code).toBe("environment_unavailable");
      expect(error.message).toContain("No desktop window");
      expect(calls).toEqual([]);
    }).pipe(Effect.provide(layer));
  },
);

it.effect("an environment with no link and no window is unavailable even with limits", () => {
  const { layer, calls } = linkedLayer([{ environmentId: mini, label: "Mini PC" }]);
  return Effect.gen(function* () {
    const broker = yield* FleetBroker.FleetBroker;
    const error = yield* broker.invoke(studio, invoke, limits).pipe(Effect.asVoid, Effect.flip);
    expect(error.code).toBe("environment_unavailable");
    expect(calls).toEqual([]);
  }).pipe(Effect.provide(layer));
});

it.effect("a peer answer this version cannot read is environment_unavailable", () => {
  const { layer } = linkedLayer([{ environmentId: mini, label: "Mini PC" }], {
    answer: { requestIds: "not a list" },
  });
  return Effect.gen(function* () {
    const broker = yield* FleetBroker.FleetBroker;
    const error = yield* broker.invoke(mini, invoke, limits).pipe(Effect.asVoid, Effect.flip);
    expect(error.code).toBe("environment_unavailable");
    expect(error.message).toContain("shape this version cannot read");
  }).pipe(Effect.provide(layer));
});
