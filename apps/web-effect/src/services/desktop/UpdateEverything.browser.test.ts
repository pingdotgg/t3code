import { EnvironmentId } from "@t3tools/contracts";
import type { ServerUpdateState } from "@t3tools/client-runtime/state/server";
import { assert, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { messagesFor } from "../../i18n/messages.ts";
import * as DesktopHost from "../DesktopHost.ts";
import { UpdateEverything, layerFor } from "./UpdateEverything.ts";
import * as UpdateFleet from "./UpdateFleet.ts";

const KEY = "t3code:update-everything-result:v1";
const STUDIO = EnvironmentId.make("studio");

it.live(
  "a server whose update apps/web handed off and that rolled back after the relaunch is reported, as apps/web",
  () =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      // As apps/web's saveUpdateEverythingResult writes it before the app relaunches.
      window.localStorage.setItem(
        KEY,
        JSON.stringify({
          savedAt: now,
          localVersion: null,
          updatedServers: 0,
          updatedProviders: 0,
          failures: [],
          handedOff: [
            {
              environmentId: "studio",
              label: "Studio",
              targetVersion: "0.9.0",
              startedAt: now,
              updateId: "update-1",
            },
          ],
        }),
      );
      yield* Effect.addFinalizer(() => Effect.sync(() => window.localStorage.removeItem(KEY)));
      const states: Array<ServerUpdateState> = [];
      const fleet = UpdateFleet.layerFor({
        machines: [],
        updateOutcomes: Stream.make(
          // Another update's outcome is not this one's.
          { id: "older", fromVersion: "0.7.0", targetVersion: "0.8.0", status: "rolled-back" },
          { id: "update-1", fromVersion: "0.8.0", targetVersion: "0.9.0", status: "rolled-back" },
        ),
        setUpdateState: (_, state) => void states.push(state),
      });
      const failure = yield* Effect.gen(function* () {
        const updates = yield* UpdateEverything;
        yield* updates.restoreAfterLaunch(messagesFor("en"));
        return yield* updates.run.pipe(
          Stream.map(
            (run) => run?.machines.find((machine) => machine.environmentId === STUDIO)?.failure,
          ),
          Stream.filter((text) => typeof text === "string"),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
      }).pipe(Effect.provide(layerFor(fleet, DesktopHost.layerUnavailable)));
      assert.strictEqual(failure, "The t3@0.9.0 update rolled-back.");
      // The restored running state keeps the id, as apps/web restores it.
      assert.deepStrictEqual(states[0], {
        status: "running",
        stage: "resuming",
        fromVersion: "0.9.0",
        targetVersion: "0.9.0",
        updateId: "update-1",
      });
    }).pipe(Effect.scoped),
);
