import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";

/**
 * Streamed text as a row should draw it: `source` while the app is active, and the text it last
 * showed while it is not, where laying out the whole reply on every delivery only drains the
 * battery. It catches up in the same task the app becomes active in.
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

  return Atom.family((source: Atom.Atom<string | null>) =>
    Atom.make((get): string | null =>
      get(activeAtom)
        ? get(source)
        : // Not subscribed to `source`, so its deliveries do not reach the row.
          Option.getOrElse(get.self<string | null>(), () => get.once(source)),
    ).pipe(Atom.setIdleTTL(0), Atom.withLabel("live-text")),
  );
}
