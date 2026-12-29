import * as Atom from "effect/reactivity/Atom";

/** A name or address being typed, or null, kept while the app runs so going back loses nothing. */
export const environmentDraftAtom = Atom.family((key: string) =>
  Atom.make<string | null>(null).pipe(
    Atom.keepAlive,
    Atom.withLabel(`mobile:environment-draft:${key}`),
  ),
);
