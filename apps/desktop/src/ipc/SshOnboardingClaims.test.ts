import * as NodeEvents from "node:events";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import * as Claims from "./SshOnboardingClaims.ts";

function openRenderer() {
  const events = new NodeEvents.EventEmitter();
  const renderer = Object.assign(events, {
    isDestroyed: () => false,
  }) as unknown as Parameters<typeof Claims.watchDocument>[0];
  return {
    renderer,
    startReload: () =>
      events.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false }),
    reload: () => events.emit("did-navigate"),
  };
}

describe("desktop SSH onboarding claims", () => {
  it.effect.each(["before", "after"] as const)(
    "releases the claim when setup completes %s a reload",
    (order) =>
      Effect.gen(function* () {
        const { renderer, reload } = openRenderer();
        const document = Claims.watchDocument(renderer);
        const settled = yield* Deferred.make<boolean>();
        const track = Claims.track(renderer, document, "claim", (retain) =>
          Deferred.succeed(settled, retain).pipe(Effect.asVoid),
        );
        if (order === "before") yield* track;
        reload();
        if (order === "after") yield* track;
        expect(yield* Deferred.await(settled)).toBe(false);
      }),
  );

  it.effect.each([true])("settles an in-flight write after reload with %s", (stored) =>
    Effect.gen(function* () {
      const { renderer, reload } = openRenderer();
      const document = Claims.watchDocument(renderer);
      const settled = yield* Deferred.make<readonly [boolean, string | undefined]>();
      yield* Claims.track(renderer, document, "claim", (retain, connectionId) =>
        Deferred.succeed(settled, [retain, connectionId]).pipe(Effect.asVoid),
      );
      const started = yield* Deferred.make<void>();
      const result = yield* Deferred.make<boolean>();
      const write = yield* Effect.forkChild(
        Claims.save(
          renderer,
          { claim: "claim", connectionId: "saved" },
          Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(result))),
        ),
      );

      yield* Deferred.await(started);
      reload();
      expect(yield* Deferred.isDone(settled)).toBe(false);
      yield* Deferred.succeed(result, stored);
      expect(yield* Fiber.join(write)).toBe(stored);
      expect(yield* Deferred.await(settled)).toEqual([stored, "saved"]);
    }),
  );
});
