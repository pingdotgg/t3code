import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import type { SpaceBlockId, SpacePageId, SpaceViewId } from "@t2code/contracts/spaces";
import * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "~/rpc/atomRegistry";

export interface SpacePageShareTarget {
  readonly environmentId: EnvironmentId;
  readonly pageId: SpacePageId;
  /** A form view on the page: the dialog also offers that form's own link. */
  readonly form?: { readonly blockId: SpaceBlockId; readonly viewId: SpaceViewId };
}

/** The page whose share dialog is open. The page menu, header and command palette all set it. */
export const spacePageShareDialogAtom = Atom.make<SpacePageShareTarget | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("space-page-share:dialog"),
);

export function openSpacePageShareDialog(target: SpacePageShareTarget): void {
  appAtomRegistry.set(spacePageShareDialogAtom, target);
}
