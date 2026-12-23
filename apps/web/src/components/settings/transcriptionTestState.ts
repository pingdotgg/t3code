import * as Atom from "effect/reactivity/Atom";

/**
 * Whether the model test in Voice settings is open, recording or showing its result. Both live in
 * the mounted test, so neither the page nor the catalog may replace it while its host reconnects.
 */
export const transcriptionTestOpenAtom = Atom.make(false).pipe(
  Atom.withLabel("web-transcription-test-open"),
);
