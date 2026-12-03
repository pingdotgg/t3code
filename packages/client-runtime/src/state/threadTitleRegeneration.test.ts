import { describe, expect, it } from "@effect/vitest";
import { CommandId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { Atom, AtomRegistry } from "effect/reactivity";

import { v2ShellSnapshot, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import { waitForTitleRegenerationOutcome } from "./threadTitleRegeneration.ts";

describe("waiting for title regeneration", () => {
  it.effect("stops waiting when the shell discards the request's history", () =>
    Effect.gen(function* () {
      const registry = AtomRegistry.make();
      yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
      const historyInvalidated = Atom.make(false);
      const result = yield* Effect.forkChild(
        waitForTitleRegenerationOutcome(
          registry,
          {
            snapshot: Atom.make(v2ShellSnapshot),
            disconnected: Atom.make(false),
            historyInvalidated,
          },
          {
            threadId: v2ThreadShell.id,
            requestId: CommandId.make("restore-title"),
            sequence: v2ShellSnapshot.snapshotSequence + 1,
          },
        ),
        { startImmediately: true },
      );
      expect(result.pollUnsafe()).toBeUndefined();
      registry.set(historyInvalidated, true);
      expect(yield* Fiber.join(result)).toBeNull();
    }),
  );
});
