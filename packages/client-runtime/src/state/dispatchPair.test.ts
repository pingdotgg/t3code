import { describe, expect, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentId,
  ThreadId,
  WS_METHODS,
  type AuthEnvironmentScope,
  type AuthSessionState,
  type DispatchPair,
  type DispatchPairAttention,
  type DispatchPairSnapshot,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { vi } from "vite-plus/test";

import { AVAILABLE_CONNECTION_STATE, BearerConnectionTarget } from "../connection/model.ts";
import { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import type { RpcSession } from "../rpc/session.ts";
import {
  createDispatchPairEnvironmentAtoms,
  dispatchPairForThread,
  dispatchPairWaitingOnPerson,
  startPairOnAnotherMachine,
  type DispatchPairMoveClient,
  type DispatchPairMoveStep,
} from "./dispatchPair.ts";

vi.mock("./session.ts", () => ({
  createEnvironmentSessionAtoms: () => ({ sessionStateAtom: sessions }),
}));
const sessions = Atom.family((_id: EnvironmentId) =>
  Atom.make<AsyncResult.AsyncResult<AuthSessionState, string>>(AsyncResult.initial()),
);

const planner = ThreadId.make("thread:planner");
const driver = ThreadId.make("thread:dp-pair:dpi-driver");
const supervisor = ThreadId.make("thread:dp-pair:dpi-supervisor");

const makePair = (overrides: Partial<DispatchPair> = {}): DispatchPair => ({
  initiative: "billing",
  title: "Billing",
  environmentId: EnvironmentId.make("source"),
  parentThreadId: planner,
  dir: "/source/checkout",
  generation: 1,
  lifecycle: "running",
  stateReason: "",
  startedAt: null,
  closedAt: null,
  start: {
    ceilingUsd: 120,
    driverModel: "sonnet",
    supervisorModel: "opus",
    permissionMode: "acceptEdits",
    dir: "/source/start-dir",
    statusPath: "/notes/STATUS.md",
    donePath: "/notes/DONE",
    handoffPath: "/notes/HANDOFF.md",
  },
  progress: { wave: 0, wavesTotal: 0, partsMerged: 0, partsTotal: 0, partsRunning: 0 },
  spend: {
    totalUsd: 0,
    ceilingUsd: 999,
    fraction: 0,
    nearCeiling: false,
    atCeiling: false,
    costState: "final",
    wavesUsd: 0,
    bySeat: { driver: 0, supervisor: 0 },
  },
  supervision: {
    paused: false,
    lastCheckinAt: null,
    lastWakeAt: null,
    nextDigestAt: null,
    wakePending: false,
  },
  restart: { seenAt: null, reconciledAt: null },
  seats: [
    {
      role: "driver",
      threadId: driver,
      model: "sonnet",
      status: "active",
      since: null,
      step: "",
      spendUsd: 0,
    },
    {
      role: "supervisor",
      threadId: supervisor,
      model: "opus",
      status: "active",
      since: null,
      step: "",
      spendUsd: 0,
    },
  ],
  attention: [],
  decisions: [],
  notes: [],
  pendingIntents: 0,
  notNow: false,
  updatedAt: "2026-12-01T00:00:00Z",
  ...overrides,
});

const snapshotOf = (...pairs: ReadonlyArray<DispatchPair>): DispatchPairSnapshot => ({
  status: "ready",
  detail: "",
  pairs,
});

const attention = (
  kind: DispatchPairAttention["kind"],
  waitingOnPerson: boolean,
): DispatchPairAttention => ({ kind, part: "", detail: "", since: null, waitingOnPerson });

describe("dispatchPairForThread", () => {
  const pair = makePair();

  it.each([
    [planner, "planner"],
    [driver, "driver"],
    [supervisor, "supervisor"],
  ] as const)("finds %s as the %s", (threadId, role) => {
    expect(dispatchPairForThread(snapshotOf(pair), threadId)).toEqual({ pair, role });
  });

  it("returns null for an unrelated thread and for no pairs", () => {
    const stranger = ThreadId.make("thread:other");
    expect(dispatchPairForThread(snapshotOf(pair), stranger)).toBeNull();
    expect(dispatchPairForThread(snapshotOf(), planner)).toBeNull();
  });

  it.each(["stopped", "settled", "declined"] as const)(
    "prefers the open pair over a %s one in either order",
    (lifecycle) => {
      const closed = makePair({ initiative: "a-old", lifecycle });
      const open = makePair({ initiative: "b-new", lifecycle: "stopping" });
      const expected = { pair: open, role: "planner" };
      expect(dispatchPairForThread(snapshotOf(closed, open), planner)).toEqual(expected);
      expect(dispatchPairForThread(snapshotOf(open, closed), planner)).toEqual(expected);
    },
  );

  it("still returns a closed pair when it is the only match", () => {
    const closed = makePair({ lifecycle: "settled" });
    expect(dispatchPairForThread(snapshotOf(closed), driver)).toEqual({
      pair: closed,
      role: "driver",
    });
  });
});

describe("dispatchPairWaitingOnPerson", () => {
  it.each([
    ["a proposed pair", { lifecycle: "proposed" }, true],
    ["a proposed pair put off", { lifecycle: "proposed", notNow: true }, false],
    ["a running pair with nothing to answer", {}, false],
    ["a pair at its ceiling", { attention: [attention("at-ceiling", true)] }, true],
    [
      "a ceiling attention that does not need the person",
      { attention: [attention("at-ceiling", false)] },
      false,
    ],
    ["a missed check-in alone", { attention: [attention("missed-checkin", false)] }, false],
    ["a failing gate alone", { attention: [attention("gate-failing", false)] }, false],
    [
      "a later attention that needs the person",
      { attention: [attention("gate-failing", false), attention("needs-person", true)] },
      true,
    ],
    [
      "a put-off proposal that also needs the person",
      { lifecycle: "proposed", notNow: true, attention: [attention("needs-person", true)] },
      true,
    ],
  ] as const)("%s", (_name, overrides, expected) => {
    expect(dispatchPairWaitingOnPerson(makePair(overrides))).toBe(expected);
  });
});

const moveSteps: ReadonlyArray<DispatchPairMoveStep> = [
  "pack",
  "handoff",
  "unpack",
  "decline",
  "start",
  "authorize",
  "release",
];

const targetThread = ThreadId.make("thread:moved");

const recordingMoveClient = (failAt?: DispatchPairMoveStep) => {
  const calls: Array<ReadonlyArray<unknown>> = [];
  const step = <A>(name: DispatchPairMoveStep, args: ReadonlyArray<unknown>, value: A) =>
    Effect.suspend(() => {
      calls.push([name, ...args]);
      return name === failAt
        ? Effect.fail({ step: name, error: `${name} broke` })
        : Effect.succeed(value);
    });
  const client: DispatchPairMoveClient = {
    pack: (slug, dir) =>
      step("pack", [slug, dir], { packId: "pack-1", archiveBase64: "QVJDSElWRQ==" }),
    handoff: () =>
      step("handoff", [], { targetThreadId: targetThread, targetDir: "/target/checkout" }),
    unpack: (archive, dir) => step("unpack", [archive, dir], { slug: "billing", packId: "pack-1" }),
    decline: (slug) => step("decline", [slug], undefined),
    start: (input) => step("start", [input], undefined),
    authorize: (slug) => step("authorize", [slug], undefined),
    release: (slug, packId, dir) => step("release", [slug, packId, dir], undefined),
  };
  return { client, calls };
};

describe("startPairOnAnotherMachine", () => {
  it.effect("moves the initiative, then starts and releases it", () =>
    Effect.gen(function* () {
      const { client, calls } = recordingMoveClient();
      const result = yield* startPairOnAnotherMachine(makePair(), client);
      expect(result).toEqual({ targetThreadId: targetThread });
      expect(calls).toEqual([
        ["pack", "billing", "/source/checkout"],
        ["handoff"],
        ["unpack", "QVJDSElWRQ==", "/target/checkout"],
        ["decline", "billing"],
        [
          "start",
          {
            slug: "billing",
            parentThreadId: targetThread,
            dir: "/target/checkout",
            ceilingUsd: 120,
            driverModel: "sonnet",
            supervisorModel: "opus",
            permissionMode: "acceptEdits",
            statusPath: "/notes/STATUS.md",
            donePath: "/notes/DONE",
            handoffPath: "/notes/HANDOFF.md",
          },
        ],
        ["authorize", "billing"],
        ["release", "billing", "pack-1", "/source/checkout"],
      ]);
    }),
  );

  it.effect.each(moveSteps)("stops at a failed %s and reports it", (failAt) =>
    Effect.gen(function* () {
      const { client, calls } = recordingMoveClient(failAt);
      const failure = yield* startPairOnAnotherMachine(makePair(), client).pipe(Effect.flip);
      expect(failure).toEqual({ step: failAt, error: `${failAt} broke` });
      expect(calls.map(([name]) => name)).toEqual(
        moveSteps.slice(0, moveSteps.indexOf(failAt) + 1),
      );
    }),
  );

  it.effect.each([
    ["another initiative", { slug: "ledger", packId: "pack-1" }],
    ["another archive", { slug: "billing", packId: "pack-2" }],
  ] as const)("keeps the source proposal when the target unpacked %s", ([, unpacked]) =>
    Effect.gen(function* () {
      const { client, calls } = recordingMoveClient();
      const failure = yield* startPairOnAnotherMachine(makePair(), {
        ...client,
        unpack: (archive, dir) =>
          client.unpack(archive, dir).pipe(Effect.map(() => ({ ...unpacked }))),
      }).pipe(Effect.flip);
      expect(failure).toEqual({ step: "unpack", error: unpacked });
      expect(calls.map(([name]) => name)).toEqual(["pack", "handoff", "unpack"]);
    }),
  );
});

const env = EnvironmentId.make("target");
const otherEnv = EnvironmentId.make("other");
const slugInput = { slug: "billing" };

const actions = [
  ["authorize", WS_METHODS.dispatchPairAuthorize, slugInput],
  ["decline", WS_METHODS.dispatchPairDecline, slugInput],
  ["setNotNow", WS_METHODS.dispatchPairSetNotNow, { ...slugInput, generation: 1, notNow: true }],
  [
    "start",
    WS_METHODS.dispatchPairStart,
    {
      ...slugInput,
      parentThreadId: planner,
      dir: "/checkout",
      ceilingUsd: 1,
      driverModel: "sonnet",
      supervisorModel: "opus",
      permissionMode: "default",
    },
  ],
  ["setSupervision", WS_METHODS.dispatchPairSetSupervision, { ...slugInput, paused: true }],
  ["checkIn", WS_METHODS.dispatchPairCheckIn, slugInput],
  ["stop", WS_METHODS.dispatchPairStop, { ...slugInput, abandon: false, reason: "done" }],
  ["settle", WS_METHODS.dispatchPairSettle, slugInput],
  ["raiseCeiling", WS_METHODS.dispatchPairRaiseCeiling, { ...slugInput, usd: 5 }],
  [
    "answerDecision",
    WS_METHODS.dispatchPairAnswerDecision,
    { ...slugInput, decisionId: "d1", optionKey: "a" },
  ],
  ["packInitiative", WS_METHODS.dispatchPairPackInitiative, { ...slugInput, dir: "/checkout" }],
  [
    "unpackInitiative",
    WS_METHODS.dispatchPairUnpackInitiative,
    { archiveBase64: "QQ==", dir: "/checkout" },
  ],
  [
    "releaseInitiative",
    WS_METHODS.dispatchPairReleaseInitiative,
    { ...slugInput, packId: "pack-1", dir: "/checkout" },
  ],
] as const;

const grant = (scope: AuthEnvironmentScope): AuthSessionState => ({
  authenticated: true,
  auth: {
    policy: "remote-reachable",
    bootstrapMethods: [],
    sessionMethods: [],
    sessionCookieName: "test",
  },
  scopes: [scope],
  permissions: [scope],
});

const setup = (reply: Effect.Effect<unknown> = Effect.succeed({})) =>
  Effect.gen(function* () {
    const calls: Array<readonly [string, unknown]> = [];
    const client = {
      ...Object.fromEntries(
        actions.map(([, method]) => [
          method,
          (input: unknown) =>
            Effect.suspend(() => {
              calls.push([method, input]);
              return reply;
            }),
        ]),
      ),
      [WS_METHODS.dispatchPairSubscribe]: (input: unknown) => {
        calls.push([WS_METHODS.dispatchPairSubscribe, input]);
        return Stream.succeed(snapshotOf(makePair())).pipe(Stream.concat(Stream.never));
      },
    };
    const environment = {
      target: new BearerConnectionTarget({
        environmentId: env,
        label: "Test",
        connectionId: "test",
      }),
      session: yield* SubscriptionRef.make(Option.some({ client } as unknown as RpcSession)),
      state: yield* SubscriptionRef.make({
        ...AVAILABLE_CONNECTION_STATE,
        phase: "connected" as const,
      }),
    } as EnvironmentSupervisor["Service"];
    const atoms = createDispatchPairEnvironmentAtoms(
      Atom.runtime(
        Layer.succeed(EnvironmentRegistry, {
          run: (_id, effect) => Effect.provideService(effect, EnvironmentSupervisor, environment),
          followStream: (_id, stream) =>
            Stream.provideService(stream, EnvironmentSupervisor, environment),
        } as EnvironmentRegistry["Service"]),
      ),
    );
    const registry = AtomRegistry.make();
    registry.mount(sessions(env));
    registry.mount(sessions(otherEnv));
    yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
    const hold = (scope: AuthEnvironmentScope, id = env) =>
      registry.set(sessions(id), AsyncResult.success(grant(scope)));
    return { atoms, registry, calls, hold };
  });

describe("dispatch pair commands", () => {
  it.effect.each(actions)("%s needs orchestration:operate and calls %s", ([name, method, input]) =>
    Effect.gen(function* () {
      const { atoms, registry, calls, hold } = yield* setup();
      const command = atoms[name];
      hold(AuthOrchestrationReadScope);
      expect(registry.get(command.permissionAtom(env))).toBe(false);
      hold(AuthOrchestrationOperateScope);
      expect(registry.get(command.permissionAtom(env))).toBe(true);
      yield* command.run(registry, { environmentId: env, input: input as never });
      expect(calls).toEqual([[method, input]]);
    }),
  );

  it.effect.each(actions)(
    "%s shares an in-flight call only under its key",
    ([name, method, input]) =>
      Effect.gen(function* () {
        const release = yield* Deferred.make<unknown>();
        const { atoms, registry, calls, hold } = yield* setup(Deferred.await(release));
        hold(AuthOrchestrationOperateScope);
        hold(AuthOrchestrationOperateScope, otherEnv);
        // An unpack input names no slug, so only the environment can separate two of them.
        const perEnvironment = name === "unpackInitiative";
        const second = perEnvironment
          ? { ...input, dir: "/elsewhere" }
          : { ...input, slug: "ledger" };
        const run = (environmentId: EnvironmentId, value: unknown) =>
          atoms[name].run(registry, { environmentId, input: value as never });
        const fibers = yield* Effect.forEach(
          [run(env, input), run(env, input), run(env, second), run(otherEnv, input)],
          (call) => Effect.forkChild(call, { startImmediately: true }),
        );
        yield* Effect.yieldNow;
        yield* Deferred.succeed(release, {});
        yield* Effect.forEach(fibers, Fiber.join);
        expect(calls).toEqual(
          (perEnvironment ? [input, input] : [input, second, input]).map((value) => [
            method,
            value,
          ]),
        );
      }),
  );
});

describe("dispatch pair snapshot", () => {
  it.effect("reads the pair snapshot stream", () =>
    Effect.gen(function* () {
      const { atoms, registry, calls } = yield* setup();
      const atom = atoms.snapshot({ environmentId: env, input: {} });
      registry.mount(atom);
      const snapshot = yield* AtomRegistry.getResult(registry, atom);
      expect(snapshot).toEqual(snapshotOf(makePair()));
      expect(calls).toEqual([[WS_METHODS.dispatchPairSubscribe, {}]]);
    }),
  );
});
