import { environmentDraftKey } from "@t3tools/client-runtime/environment-page";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";

import { environmentDraftAtom } from "./environmentDraft.ts";

/** Where the page's icon is, in the page's own coordinates. */
export interface IconAnchor {
  readonly centerX: number;
  readonly bottom: number;
  readonly pageWidth: number;
}

/** The icon the open picker hangs from, or null while it is closed. */
export const iconPickerAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make<IconAnchor | null>(null).pipe(Atom.withLabel(`nitro:icon-picker:${environmentId}`)),
);

export const savingNameAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(false).pipe(Atom.withLabel(`nitro:saving-name:${environmentId}`)),
);

/** Whether the name is a field now. A name typed before the picker opened waits until it closes. */
export const renamingAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(environmentDraftAtom(environmentDraftKey(environmentId, "name"))) !== null &&
      get(iconPickerAtom(environmentId)) === null,
  ).pipe(Atom.withLabel(`nitro:renaming:${environmentId}`)),
);
