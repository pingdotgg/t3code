// oxlint-disable effecttsgo/global-timers, effecttsgo/global-date -- Atom reads and their subscriptions run outside an Effect runtime.

import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";

const PUBLISH_INTERVAL_MS = 100;

/**
 * Streamed text as a row should draw it. Each publication lays out the whole reply, so `source`
 * reaches the row at most every 100ms, and not at all while the app is not active: it catches up
 * in the same task the app becomes active in. Text arriving further apart than the interval, as a
 * current server sends it, is published as it arrives and starts no timer.
 */
export function makeLiveTextAtomFamily(app: {
  readonly isActive: () => boolean;
  readonly subscribe: (onChange: (active: boolean) => void) => () => void;
}) {
  // One listener for every row, kept for the life of the app.
  const activeAtom = Atom.make((get) => {
    get.addFinalizer(app.subscribe((active) => get.setSelf(active)));
    return app.isActive();
  }).pipe(Atom.keepAlive, Atom.withLabel("live-text-app-active"));

  return Atom.family((source: Atom.Atom<string | null>) => {
    let publishedAt = Number.NEGATIVE_INFINITY;
    return Atom.make((get): string | null => {
      if (!get(activeAtom)) {
        // Not subscribed to `source`, so its deliveries do not reach the row.
        return Option.getOrElse(get.self<string | null>(), () => get.once(source));
      }
      let latest = get.once(source);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const publish = () => {
        timer = undefined;
        publishedAt = Date.now();
        get.setSelf(latest);
      };
      get.addFinalizer(() => clearTimeout(timer));
      get.subscribe(source, (text) => {
        latest = text;
        if (timer !== undefined) return;
        const wait = publishedAt + PUBLISH_INTERVAL_MS - Date.now();
        if (wait <= 0) publish();
        else timer = setTimeout(publish, wait);
      });
      publishedAt = Date.now();
      return latest;
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel("live-text"));
  });
}
