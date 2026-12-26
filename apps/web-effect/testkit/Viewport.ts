import * as TestHost from "effect/ui/testing/TestHost";
import * as Effect from "effect/Effect";

/** A window tall enough to hold every list on the page, as a browser's lists measure it. */
const WHOLE = 100_000;

/**
 * Tells every virtual list on the page that its viewport holds all of it, as a browser's list
 * reports once it measures. A test host takes no measurements, so a list otherwise keeps the
 * range it first drew and leaves rows added later, and what follows them, undrawn.
 */
export const showWholeLists = Effect.map(TestHost.TestHost, (test) => {
  for (const entry of test.host.mounts()) {
    if (entry.mount.name !== "TrackVirtualList") continue;
    entry.answer({
      _tag: "MovedViewport",
      start: 0,
      height: WHOLE,
      anchor: null,
      atStart: true,
      atEnd: true,
      overflowing: false,
      length: WHOLE,
      scrolled: null,
    });
  }
});
