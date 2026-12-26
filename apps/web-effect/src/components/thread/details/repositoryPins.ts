import {
  pinThreadRepository,
  unpinThreadRepository,
} from "@t3tools/client-runtime/state/thread-repositories";
import * as UiAtom from "effect/ui/UiAtom";
import * as Atom from "effect/reactivity/Atom";
import * as Schema from "effect/Schema";

// apps/web threadRepositoryPinsStore: the repositories a user added to a thread's details card.

const PinnedRepository = Schema.Struct({ repositoryPath: Schema.String, name: Schema.String });
export type PinnedRepository = typeof PinnedRepository.Type;
const Pins = Schema.Record(Schema.String, Schema.Array(PinnedRepository));
type Pins = typeof Pins.Type;

/** Kept for the session only, as apps/web keeps them: a reload shows what the thread changed. */
export const RepositoryPins = UiAtom.share(Atom.make<Pins>({}).pipe(Atom.keepAlive), {
  name: "ThreadRepositoryPins",
  schema: Pins,
});

const NO_PINS: ReadonlyArray<PinnedRepository> = [];

export const pinsOf = (pins: Pins, key: string) => pins[key] ?? NO_PINS;

export const pinRepository = (pins: Pins, key: string, repository: PinnedRepository): Pins => {
  const current = pinsOf(pins, key);
  const next = pinThreadRepository(current, repository);
  return next === current ? pins : { ...pins, [key]: next };
};

export const unpinRepository = (pins: Pins, key: string, repositoryPath: string): Pins => {
  const current = pinsOf(pins, key);
  const next = unpinThreadRepository(current, repositoryPath);
  return next === current ? pins : { ...pins, [key]: next };
};
