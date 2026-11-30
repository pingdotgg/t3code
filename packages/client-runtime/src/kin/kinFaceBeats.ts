// @effect-diagnostics globalDate:off globalTimers:off - A face's beat timer runs in the browser, outside an Effect runtime.
import { kinFaceBeat, type KinFaceBeat } from "./kinFaces.ts";

/** A beat as it plays: something the face can stop mid-way. */
interface KinFacePlaying {
  readonly cancel: () => void;
}

/**
 * A resting face's beats: one timer while it can move, none while it can't (hidden, off screen,
 * reduced motion, not live), and a beat already playing is cancelled the moment it stops.
 */
export function createKinFaceBeats(play: (beat: KinFaceBeat) => KinFacePlaying | null) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let playing: KinFacePlaying | null = null;
  let moving = false;
  let since = 0;
  let index = 0;

  const stop = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    playing?.cancel();
    playing = null;
  };
  const schedule = () => {
    const { beat, waitMs } = kinFaceBeat(index++, Date.now() - since);
    timer = setTimeout(() => {
      playing?.cancel();
      playing = play(beat);
      schedule();
    }, waitMs);
  };

  return {
    update(input: { readonly moving: boolean; readonly quietSince: number }) {
      if (!input.moving) {
        moving = false;
        stop();
        return;
      }
      if (moving && input.quietSince === since) return;
      stop();
      moving = true;
      since = input.quietSince;
      index = 0;
      schedule();
    },
    dispose() {
      moving = false;
      stop();
    },
  };
}
