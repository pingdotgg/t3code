import { Atom } from "effect/reactivity";
import { environmentPresentations } from "../../state/presentation";
import { createUsageSourceAtoms } from "@t3tools/client-runtime/mtalk/usage/atoms";
import { connectionAtomRuntime } from "../../connection/runtime";
export const usageSourceAtoms = createUsageSourceAtoms(connectionAtomRuntime);

export const usageHostWriterAtom = Atom.make((get) => {
  const presentations = get(environmentPresentations.presentationsAtom);
  return (
    [...presentations].find(
      ([id, presentation]) =>
        presentation.connection.phase === "connected" &&
        presentation.serverConfig?.mtalkUsageHost !== undefined &&
        get(usageSourceAtoms.setHost.permissionAtom(id)),
    )?.[0] ?? null
  );
});
