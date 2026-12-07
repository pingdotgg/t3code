import { Command, Component } from "effect/ui";
import { SnapShotSound } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import clickUrl from "./assets/snap-shot-click.mp3";
import whooshUrl from "./assets/snap-shot-whoosh.mp3";

/** apps/web's playSnapShotSound: plays a capture sound once, ignoring a refused autoplay. */
export const PlaySnapShotSound = Command.make(
  "PlaySnapShotSound",
  { args: { sound: SnapShotSound } },
  ({ sound }) =>
    Effect.sync(() => {
      const audio = new Audio(sound === "soft-pop" ? whooshUrl : clickUrl);
      audio.preload = "auto";
      audio.currentTime = 0;
      void audio.play().catch(() => undefined);
      return Component.noop;
    }),
);
