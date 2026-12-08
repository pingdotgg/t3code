import { Command, Component } from "effect/ui";
import { SnapShotSound } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as SettingsCoreApi from "../../../services/SettingsCoreApi.ts";
import type { SnapShotArrival } from "../../../services/desktop/SnapShots.ts";

/** apps/web's playSnapShotSound: plays a capture sound once, ignoring a refused autoplay. */
const playSnapShotSound = (sound: SnapShotSound) =>
  Effect.promise(() =>
    (sound === "soft-pop"
      ? import("./assets/snap-shot-whoosh.mp3")
      : import("./assets/snap-shot-click.mp3")
    ).then((module) => {
      const audio = new Audio(module.default);
      audio.preload = "auto";
      audio.currentTime = 0;
      void audio.play().catch(() => undefined);
    }),
  );

export const PlaySnapShotSound = Command.make(
  "PlaySnapShotSound",
  { args: { sound: SnapShotSound } },
  ({ sound }) => Effect.as(playSnapShotSound(sound), Component.noop),
);

/**
 * apps/web's SnapShotCoordinator `playCaptureSound`: the chosen sound plays once per capture, when
 * it starts or, for one that arrives without a start, before it is attached.
 */
export const soundCaptures = <E, R>(arrivals: Stream.Stream<SnapShotArrival, E, R>) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const core = yield* SettingsCoreApi.SettingsCoreApi;
      const sounded = new Set<string>();
      const play = (id: string) =>
        sounded.has(id)
          ? Effect.void
          : Effect.gen(function* () {
              sounded.add(id);
              const settings = yield* Stream.runHead(core.clientSettings);
              if (Option.isSome(settings) && settings.value.snapShotPlaySound) {
                yield* playSnapShotSound(settings.value.snapShotSound);
              }
            });
      return arrivals.pipe(
        Stream.tap((arrival) => {
          if (arrival._tag === "Started") return play(arrival.id);
          if (arrival._tag === "Captured") {
            return play(arrival.id).pipe(
              Effect.andThen(Effect.sync(() => sounded.delete(arrival.id))),
            );
          }
          return Effect.sync(() => {
            if (arrival.id !== null) sounded.delete(arrival.id);
          });
        }),
      );
    }),
  );
