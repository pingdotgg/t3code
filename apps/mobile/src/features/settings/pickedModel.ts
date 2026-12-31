import type { PickedModel } from "@t3tools/client-runtime/settings-models";
import * as Atom from "effect/reactivity/Atom";
import { useEffect } from "react";

import { appAtomRegistry } from "../../state/atom-registry";

/** A setting's pick, shared by its row and its picker route so it outlives the closed picker. */
export const pickedModelAtom = Atom.family((setting: string) =>
  Atom.make<PickedModel | null>(null).pipe(
    Atom.keepAlive,
    Atom.withLabel(`mobile:settings-picked-model:${setting}`),
  ),
);

/** For the setting's row: drops a pick the settings moved past, and any pick once the row is gone. */
export function useRetirePickedModel(setting: string, superseded: boolean): void {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the pick is an atom shared with the picker route, which a render cannot write
  useEffect(() => {
    if (superseded) appAtomRegistry.set(pickedModelAtom(setting), null);
  }, [setting, superseded]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- with no row left to watch the settings, a kept pick would never be dropped
  useEffect(() => () => appAtomRegistry.set(pickedModelAtom(setting), null), [setting]);
}
