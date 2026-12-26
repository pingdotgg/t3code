import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";

/**
 * Streamed text as a row should draw it: `source` while the app is in the foreground, held while
 * it is in the background, where laying out the whole reply on every delivery only drains the
 * battery. It catches up in the same task the app returns in.
 */
export function makeLiveTextAtomFamily(app: {
  readonly isForeground: () => boolean;
  readonly subscribe: (onChange: (foreground: boolean) => void) => () => void;
}) {
  const foregroundAtom = Atom.make((get) => {
    get.addFinalizer(app.subscribe((foreground) => get.setSelf(foreground)));
    return app.isForeground();
  }).pipe(Atom.keepAlive, Atom.withLabel("live-text-foreground"));

  return Atom.family((source: Atom.Atom<string | null>) =>
    Atom.make((get): string | null =>
      get(foregroundAtom)
        ? get(source)
        : Option.getOrElse(get.self<string | null>(), () => get.once(source)),
    ).pipe(Atom.setIdleTTL(0), Atom.withLabel("live-text")),
  );
}
