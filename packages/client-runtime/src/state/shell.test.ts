import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ShellSnapshot } from "@t3tools/contracts/orchestrationV2";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import * as EnvironmentShells from "./environmentShells.ts";
import { EMPTY_SHELL_STATE, type EnvironmentShellState } from "./environmentShells.ts";
import { createEnvironmentShellAtoms } from "./shell.ts";

const ENVIRONMENT_ID = EnvironmentId.make("environment-1");
const stateAt = (snapshotSequence: number): EnvironmentShellState => ({
  ...EMPTY_SHELL_STATE,
  status: "synchronizing",
  snapshot: Option.some<OrchestrationV2ShellSnapshot>({
    schemaVersion: 1,
    snapshotSequence,
    projects: [],
    threads: [],
    archivedThreads: [],
  }),
});

it.effect("shows placeholder rows only until the environment's own shell is read", () =>
  Effect.gen(function* () {
    const live = yield* SubscriptionRef.make(EMPTY_SHELL_STATE);
    const runtime = Atom.runtime(
      Layer.succeed(EnvironmentShells.EnvironmentShells, {
        changes: () => SubscriptionRef.changes(live),
        quietChanges: () => SubscriptionRef.changes(live),
      }),
    );
    const placeholders = Atom.make(new Map<EnvironmentId, EnvironmentShellState>());
    const shells = createEnvironmentShellAtoms(runtime, { placeholders });
    const registry = AtomRegistry.make();
    const shown = yield* Queue.unbounded<number | undefined>();
    registry.subscribe(shells.stateValueAtom(ENVIRONMENT_ID), (state) =>
      Queue.offerUnsafe(shown, Option.getOrUndefined(state.snapshot)?.snapshotSequence),
    );
    registry.set(placeholders, new Map([[ENVIRONMENT_ID, stateAt(1)]]));
    expect(yield* Queue.take(shown)).toBe(1);
    yield* SubscriptionRef.set(live, stateAt(2));
    expect(yield* Queue.take(shown)).toBe(2);
    // A removed environment starts over, and its old rows must not come back.
    yield* SubscriptionRef.set(live, EMPTY_SHELL_STATE);
    expect(yield* Queue.take(shown)).toBeUndefined();
    registry.dispose();
  }),
);
