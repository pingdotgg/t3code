import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import type { SpacePageId } from "@t2code/contracts/spaces";
import * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "~/rpc/atomRegistry";

export interface SpacePageHistoryTarget {
  readonly environmentId: EnvironmentId;
  readonly pageId: SpacePageId;
}

/** The page whose version history is open, or null while it is closed. The menu, header and palette set it. */
export const spacePageHistoryAtom = Atom.make<SpacePageHistoryTarget | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("space-page-history:dialog"),
);

export function openSpacePageHistory(target: SpacePageHistoryTarget): void {
  appAtomRegistry.set(spacePageHistoryAtom, target);
}
