import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";

import { Confirmations } from "../../ui/Confirmations.ts";

import { makeHostCallbacks } from "./frames.ts";

it.effect("interrupts an MCP app's call in flight when its mount scope closes", () =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    const { run } = yield* makeHostCallbacks.pipe(Scope.provide(scope));
    let interrupted = false;
    const call = run(
      Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => (interrupted = true)))),
    );
    yield* Effect.yieldNow;
    yield* Scope.close(scope, Exit.void);
    expect(interrupted).toBe(true);
    const settled = yield* Effect.promise(() =>
      call.then(
        () => "resolved",
        () => "rejected",
      ),
    );
    expect(settled).toBe("rejected");
  }).pipe(Effect.provide(Confirmations.layer)),
);
