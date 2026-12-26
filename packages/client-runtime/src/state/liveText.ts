// oxlint-disable effecttsgo/global-timers -- Paces React renders, outside an Effect runtime.

import * as Atom from "effect/reactivity/Atom";

const LIVE_TEXT_INTERVAL_MS = 100;

/**
 * Streamed text as a row should draw it. `source` holds the whole text after every delta, and
 * laying out a long reply costs far more than reading it, so the atom publishes the latest text
 * at most once per interval, and nothing while the app is in the background. It catches up in the
 * same task the app returns in.
 */
export function makeLiveTextAtomFamily(app: {
  readonly isForeground: () => boolean;
  readonly subscribe: (onChange: () => void) => () => void;
}) {
  return Atom.family((source: Atom.Atom<string | null>) =>
    Atom.make((get) => {
      let latest = get.once(source);
      let published = latest;
      let nextPublishAt = 0;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cancel = () => {
        clearTimeout(timer);
        timer = undefined;
      };
      const publish = () => {
        cancel();
        if (!app.isForeground() || published === latest) return;
        published = latest;
        nextPublishAt = performance.now() + LIVE_TEXT_INTERVAL_MS;
        get.setSelf(latest);
      };
      get.addFinalizer(cancel);
      get.addFinalizer(app.subscribe(publish));
      get.subscribe(source, (text) => {
        latest = text;
        if (timer !== undefined || !app.isForeground()) return;
        const wait = nextPublishAt - performance.now();
        if (wait <= 0) publish();
        else timer = setTimeout(publish, wait);
      });
      return latest;
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel("live-text")),
  );
}
