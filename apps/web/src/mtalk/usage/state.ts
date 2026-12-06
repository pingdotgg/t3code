import { usageHostWriter } from "@t3tools/client-runtime/mtalk/usage/host";
import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { Atom } from "effect/reactivity";
import { environmentPresentations } from "../../state/presentation";
import { createUsageSourceAtoms } from "@t3tools/client-runtime/mtalk/usage/atoms";
import { connectionAtomRuntime } from "../../connection/runtime";
export const usageSourceAtoms = createUsageSourceAtoms(connectionAtomRuntime);

export const usageHostWriterAtom = Atom.make((get) =>
  usageHostWriter(
    get(environmentPresentations.presentationsAtom),
    (id) => get(usageSourceAtoms.setHost.permissionAtom(id)),
    get(primaryEnvironmentIdAtom),
  ),
);
