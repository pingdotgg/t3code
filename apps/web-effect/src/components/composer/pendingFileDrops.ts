import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import * as UiAtom from "effect/ui/UiAtom";

const dropsAtom = Atom.family((_draftKey: string) =>
  Atom.make<ReadonlyArray<File>>([]).pipe(Atom.keepAlive),
);

/**
 * apps/web's queuePendingFileDrop: files dropped on a thread's sidebar row, by its draft key,
 * which that thread's composer takes in as its own drop once it is there.
 */
export const PendingFileDrops = UiAtom.family(dropsAtom, {
  name: "PendingFileDrops",
  schema: Schema.Array(Schema.instanceOf(File)),
});
