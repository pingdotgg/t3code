import { it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as EnvironmentRegistry from "../connection/registry.ts";

import * as EnvironmentShells from "./environmentShells.ts";
import { v2ShellSnapshot, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import * as ThreadCommandQueue from "./threadCommandQueue.ts";

const environmentId = EnvironmentId.make("environment");
const threadId = v2ThreadShell.id;
const thread = { environmentId, threadId };

it.effect("shows an accepted update until the shell reaches its sequence, then forgets it", () =>
  Effect.gen(function* () {
    const snapshot = { ...v2ShellSnapshot, snapshotSequence: 1 };
    const shell = yield* SubscriptionRef.make({
      ...EnvironmentShells.EMPTY_SHELL_STATE,
      snapshot: Option.some(snapshot),
    });
    const layer = ThreadCommandQueue.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(EnvironmentShells.EnvironmentShells, {
            changes: () => SubscriptionRef.changes(shell),
            quietChanges: () => SubscriptionRef.changes(shell),
          }),
          // Unused: nothing here is sent.
          Layer.succeed(
            EnvironmentRegistry.EnvironmentRegistry,
            {} as EnvironmentRegistry.EnvironmentRegistry["Service"],
          ),
          SecureRandom.layerWebCrypto,
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const queue = yield* ThreadCommandQueue.ThreadCommandQueue;
      const titles = (expected: string) =>
        queue.snapshots(environmentId).pipe(
          Stream.filter((value) =>
            Option.exists(value, (current) => current.threads[0]?.title === expected),
          ),
          Stream.runHead,
        );
      const reply = yield* Deferred.make<{ readonly sequence: number }>();
      const command = yield* queue
        .optimistic(thread, (row) => ({ ...row, title: "Renamed" }), Deferred.await(reply))
        .pipe(Effect.forkChild);

      yield* titles("Renamed");
      yield* Deferred.succeed(reply, { sequence: 2 });
      yield* Fiber.join(command);
      yield* titles("Renamed");

      yield* SubscriptionRef.set(shell, {
        ...EnvironmentShells.EMPTY_SHELL_STATE,
        snapshot: Option.some({ ...snapshot, snapshotSequence: 2 }),
      });
      yield* queue.pending(environmentId).pipe(
        Stream.filter((pending) => pending.length === 0),
        Stream.runHead,
      );
      // The shell at the command's sequence is the server's word, also when it disagrees.
      yield* titles(v2ThreadShell.title);
    }).pipe(Effect.provide(layer));
  }),
);
