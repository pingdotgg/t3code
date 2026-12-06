import { EnvironmentRpcUnavailableError } from "@t3tools/client-runtime/rpc";
import {
  DispatchPairError,
  EnvironmentId,
  ThreadHandoffError,
  ThreadId,
  type DispatchPair,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import { Atom, AtomRegistry } from "effect/reactivity";
import { it as effectIt } from "@effect/vitest";
import { describe, expect, it, vi } from "vite-plus/test";

import { awaitAtom, runPairMove, type PairMoveCommands, type PairMoveError } from "./useStartPair";

const laptop = EnvironmentId.make("macbook-pro");
const devbox = EnvironmentId.make("devbox");
const planner = ThreadId.make("planner-chat");
const movedPlanner = ThreadId.make("planner-chat-on-devbox");
const route = { source: laptop, target: devbox, plannerThreadId: planner };

const pair: DispatchPair = {
  initiative: "notes-ux",
  title: "Notes UX",
  environmentId: laptop,
  parentThreadId: planner,
  dir: "/Users/sam/notes",
  generation: 3,
  lifecycle: "proposed",
  stateReason: "",
  startedAt: null,
  closedAt: null,
  start: {
    ceilingUsd: 600,
    driverModel: "sonnet",
    supervisorModel: "opus",
    permissionMode: "auto",
    dir: "/Users/sam/notes",
    statusPath: "status.md",
    donePath: "done.md",
    handoffPath: "handoff.md",
  },
  progress: { wave: 0, wavesTotal: 4, partsMerged: 0, partsTotal: 7, partsRunning: 0 },
  spend: {
    totalUsd: 0,
    ceilingUsd: 600,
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
  seats: [],
  attention: [],
  decisions: [],
  notes: [],
  pendingIntents: 0,
  notNow: false,
  updatedAt: "2026-12-04T09:00:00.000Z",
};

type Step = keyof PairMoveCommands;

const refused = (message: string) =>
  new DispatchPairError({ reason: "refused", dpCode: "E_REFUSED", dpReason: "", message });
const dropped = () =>
  new EnvironmentRpcUnavailableError({ environmentId: "devbox", message: "Connection lost." });

function fakeCommands(
  failures: Partial<Record<Step, PairMoveError>> = {},
  unpacked = { slug: "notes-ux", packId: "pack-1" },
) {
  const calls: Array<readonly [Step, unknown]> = [];
  const answer = <A>(step: Step, input: unknown, value: A): Effect.Effect<A, PairMoveError> => {
    calls.push([step, input]);
    const failure = failures[step];
    return failure === undefined ? Effect.succeed(value) : Effect.fail(failure);
  };
  const commands: PairMoveCommands = {
    pack: (target) =>
      answer("pack", target, {
        slug: "notes-ux",
        packId: "pack-1",
        archiveBase64: "YXJjaGl2ZQ==",
        bytes: 8,
      }),
    handoff: (input) =>
      answer("handoff", input, { targetThreadId: movedPlanner, targetDir: "/home/sam/notes" }),
    unpack: (target) => answer("unpack", target, unpacked),
    decline: (target) => answer("decline", target, undefined),
    start: (target) => answer("start", target, undefined),
    authorize: (target) => answer("authorize", target, undefined),
    release: (target) => answer("release", target, undefined),
  };
  return { calls, commands, steps: () => calls.map(([step]) => step) };
}

describe("runPairMove", () => {
  it("packs here, moves the chat, starts the pair there and only then releases the copy here", async () => {
    const fake = fakeCommands();
    const outcome = await runPairMove(pair, route, fake.commands);

    expect(outcome).toEqual({ kind: "started", targetThreadId: movedPlanner });
    expect(fake.calls).toEqual([
      ["pack", { environmentId: laptop, input: { slug: "notes-ux", dir: "/Users/sam/notes" } }],
      ["handoff", { source: laptop, threadId: planner, target: devbox }],
      [
        "unpack",
        {
          environmentId: devbox,
          input: { archiveBase64: "YXJjaGl2ZQ==", dir: "/home/sam/notes" },
        },
      ],
      ["decline", { environmentId: laptop, input: { slug: "notes-ux" } }],
      [
        "start",
        {
          environmentId: devbox,
          input: {
            slug: "notes-ux",
            parentThreadId: movedPlanner,
            dir: "/home/sam/notes",
            ceilingUsd: 600,
            driverModel: "sonnet",
            supervisorModel: "opus",
            permissionMode: "auto",
            statusPath: "status.md",
            donePath: "done.md",
            handoffPath: "handoff.md",
          },
        },
      ],
      ["authorize", { environmentId: devbox, input: { slug: "notes-ux" } }],
      [
        "release",
        {
          environmentId: laptop,
          input: { slug: "notes-ux", packId: "pack-1", dir: "/Users/sam/notes" },
        },
      ],
    ]);
  });

  it("stops at a refused pack with dp's message and moves nothing", async () => {
    const fake = fakeCommands({ pack: refused("A part is already past specced.") });
    expect(await runPairMove(pair, route, fake.commands)).toEqual({
      kind: "pack-failed",
      message: "A part is already past specced.",
    });
    expect(fake.steps()).toEqual(["pack"]);
  });

  it("can't confirm a pack whose reply was lost", async () => {
    const fake = fakeCommands({ pack: dropped() });
    expect(await runPairMove(pair, route, fake.commands)).toEqual({
      kind: "unknown",
      targetThreadId: null,
    });
    expect(fake.steps()).toEqual(["pack"]);
  });

  it("says nothing changed when the chat could not move, and the chat stays here", async () => {
    const fake = fakeCommands({
      handoff: new ThreadHandoffError({ reason: "refused", message: "devbox refused the move." }),
    });
    expect(await runPairMove(pair, route, fake.commands)).toEqual({
      kind: "nothing-changed",
      message: "devbox refused the move.",
    });
    expect(fake.steps()).toEqual(["pack", "handoff"]);
  });

  it("says the chat moved but the pair did not follow when the target refuses the initiative", async () => {
    const fake = fakeCommands({ unpack: refused("The archive is from a newer dispatch.") });
    expect(await runPairMove(pair, route, fake.commands)).toEqual({
      kind: "moved-without-pair",
      targetThreadId: movedPlanner,
      message: "The archive is from a newer dispatch.",
    });
    expect(fake.steps()).toEqual(["pack", "handoff", "unpack"]);
  });

  it("can't confirm an unpack that answered for another pack, and declines nothing", async () => {
    const fake = fakeCommands({}, { slug: "notes-ux", packId: "pack-from-another-move" });
    expect(await runPairMove(pair, route, fake.commands)).toEqual({
      kind: "unknown",
      targetThreadId: movedPlanner,
    });
    expect(fake.steps()).toEqual(["pack", "handoff", "unpack"]);
  });

  it("says the chat moved but the pair did not follow when this machine won't give up its proposal", async () => {
    const fake = fakeCommands({ decline: refused("The pair is locked.") });
    expect(await runPairMove(pair, route, fake.commands)).toEqual({
      kind: "moved-without-pair",
      targetThreadId: movedPlanner,
      message: "The pair is locked.",
    });
    expect(fake.steps()).toEqual(["pack", "handoff", "unpack", "decline"]);
  });

  it("leaves the pair proposed on the target when start is refused there", async () => {
    const fake = fakeCommands({ start: refused("The ceiling is over your limit.") });
    expect(await runPairMove(pair, route, fake.commands)).toEqual({
      kind: "not-started-there",
      targetThreadId: movedPlanner,
      message: "The ceiling is over your limit.",
    });
    expect(fake.steps()).toEqual(["pack", "handoff", "unpack", "decline", "start"]);
  });

  it("leaves the pair proposed on the target when authorize is refused there", async () => {
    const fake = fakeCommands({ authorize: refused("dp needs the operator grant.") });
    expect(await runPairMove(pair, route, fake.commands)).toEqual({
      kind: "not-started-there",
      targetThreadId: movedPlanner,
      message: "dp needs the operator grant.",
    });
    expect(fake.steps()).toEqual(["pack", "handoff", "unpack", "decline", "start", "authorize"]);
  });

  it("can't confirm an authorize whose reply was lost, and releases nothing", async () => {
    const fake = fakeCommands({ authorize: dropped() });
    expect(await runPairMove(pair, route, fake.commands)).toEqual({
      kind: "unknown",
      targetThreadId: movedPlanner,
    });
    expect(fake.steps()).toEqual(["pack", "handoff", "unpack", "decline", "start", "authorize"]);
  });

  it.each([
    ["refused", refused("The copy is in use.")],
    ["lost", dropped()],
  ])(
    "reports a started pair whose copy here was not cleaned up when release is %s",
    async (_, error) => {
      const fake = fakeCommands({ release: error });
      expect(await runPairMove(pair, route, fake.commands)).toEqual({
        kind: "not-cleaned-up",
        targetThreadId: movedPlanner,
      });
      expect(fake.steps()).toEqual([
        "pack",
        "handoff",
        "unpack",
        "decline",
        "start",
        "authorize",
        "release",
      ]);
    },
  );
});

describe("awaitAtom", () => {
  const settleOn = (target: number) => (value: number) =>
    value === target ? Exit.succeed(value) : null;

  function countReleases(registry: AtomRegistry.AtomRegistry) {
    const released = vi.fn();
    const subscribe = registry.subscribe.bind(registry);
    vi.spyOn(registry, "subscribe").mockImplementation((...args) => {
      const release = subscribe(...args);
      return () => {
        released();
        release();
      };
    });
    return released;
  }

  effectIt.effect("releases its subscription once the awaited value arrives", () =>
    Effect.gen(function* () {
      const registry = AtomRegistry.make();
      const atom = Atom.make(0);
      const released = countReleases(registry);
      const waiting = yield* Effect.forkChild(awaitAtom(registry, atom, settleOn(2)));
      yield* Effect.yieldNow;
      registry.set(atom, 1);
      expect(released).not.toHaveBeenCalled();
      registry.set(atom, 2);
      expect(yield* Fiber.join(waiting)).toBe(2);
      expect(released).toHaveBeenCalled();
    }),
  );

  effectIt.effect("releases its subscription when the value is already there", () =>
    Effect.gen(function* () {
      const registry = AtomRegistry.make();
      const released = countReleases(registry);
      expect(yield* awaitAtom(registry, Atom.make(2), settleOn(2))).toBe(2);
      expect(released).toHaveBeenCalled();
    }),
  );
});
