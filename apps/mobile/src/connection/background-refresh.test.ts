import { expect, it } from "@effect/vitest";
import type { EnvironmentRegistry as Registry } from "@t3tools/client-runtime/connection";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import { refreshInBackground } from "./background-refresh";

const mocks = vi.hoisted(() => ({
  retry: vi.fn(),
  request: vi.fn<(id: string, thread: string | null) => Effect.Effect<void>>(),
  release: vi.fn(),
}));

vi.mock("./runtime", async () => {
  const { EnvironmentRegistry, Wakeups } = await import("@t3tools/client-runtime/connection");
  const { Effect, Layer, Stream, SubscriptionRef } = await import("effect");
  const { Atom } = await import("effect/reactivity");
  const entries = new Map([
    ["local", { enabled: true }],
    ["two", { enabled: true }],
    ["three", { enabled: true }],
    ["relay", { enabled: true }],
    ["disabled", { enabled: false }],
    ["unsupported", { enabled: true, unsupportedReason: "outdated" }],
  ]);
  return {
    connectionAtomRuntime: Atom.runtime(
      Layer.merge(
        Layer.effect(
          EnvironmentRegistry.EnvironmentRegistry,
          Effect.gen(function* () {
            return {
              entries: yield* SubscriptionRef.make(entries),
              retryNow: (id: string) => Effect.sync(() => mocks.retry(id)),
            } as unknown as Registry.EnvironmentRegistry["Service"];
          }),
        ),
        Layer.succeed(Wakeups.ConnectionWakeups, {
          changes: Stream.never,
          background: { ...Wakeups.makeBackgroundRefresh(), request: mocks.request },
        }),
      ),
    ),
  };
});
vi.mock("../state/shell", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    environmentShell: {
      stateAtom: (id: string) =>
        Atom.make((get) => {
          get.addFinalizer(() => mocks.release(id));
          return id;
        }).pipe(Atom.setIdleTTL(0)),
    },
  };
});
vi.mock("../state/threads", async () => {
  const { Atom } = await import("effect/reactivity");
  return { environmentThreads: { stateAtom: (_id: string, thread: string) => Atom.make(thread) } };
});

it.effect("targets enabled environments, opening thread details only for the matching push", () =>
  Effect.gen(function* () {
    mocks.request.mockReturnValue(Effect.void);
    const threadId = ThreadId.make("thread");
    for (const id of ["unknown", "disabled", "unsupported"]) {
      expect(yield* refreshInBackground({ environmentId: EnvironmentId.make(id), threadId })).toBe(
        false,
      );
    }
    expect(mocks.retry).not.toHaveBeenCalled();
    expect(
      yield* refreshInBackground({ environmentId: EnvironmentId.make("relay"), threadId }),
    ).toBe(true);
    expect(mocks.request.mock.calls).toEqual([
      ["relay", null],
      ["relay", threadId],
    ]);
    mocks.request.mockClear();
    yield* refreshInBackground(null);
    expect(mocks.request.mock.calls).toEqual([
      ["local", null],
      ["two", null],
      ["three", null],
      ["relay", null],
    ]);
  }),
);

it.effect("offline hosts cannot starve later scheduled refreshes", () =>
  Effect.gen(function* () {
    mocks.request.mockImplementation((id) => (id === "relay" ? Effect.void : Effect.never));
    const task = yield* refreshInBackground(null).pipe(Effect.forkChild);
    yield* TestClock.adjust("18 seconds");
    expect(yield* Fiber.join(task)).toBe(true);
    expect(mocks.release).toHaveBeenCalledWith("local");
    expect(mocks.release).toHaveBeenCalledWith("relay");
  }),
);

it.effect("a stalled push releases the thread and shell within the wake budget", () =>
  Effect.gen(function* () {
    mocks.request.mockReturnValue(Effect.never);
    const task = yield* refreshInBackground({
      environmentId: EnvironmentId.make("local"),
      threadId: ThreadId.make("thread"),
    }).pipe(Effect.flip, Effect.forkChild);
    yield* TestClock.adjust("18 seconds");
    expect(yield* Fiber.join(task)).toMatchObject({ _tag: "TimeoutError" });
    expect(mocks.release).toHaveBeenCalledWith("local");
  }),
);
