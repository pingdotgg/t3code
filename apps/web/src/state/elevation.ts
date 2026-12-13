import { createElevationAtoms } from "@t3tools/client-runtime/state/elevation";
import { createContext, use } from "react";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentServerConfigsAtom } from "./server";

export const elevation = createElevationAtoms(connectionAtomRuntime, {
  environmentServerConfigsAtom,
});

export type ElevationAtoms = typeof elevation;

/** The live atoms by default; a test provides its own commands and pending list instead. */
export const ElevationAtomsContext = createContext<ElevationAtoms>(elevation);

export function useElevationAtoms(): ElevationAtoms {
  return use(ElevationAtomsContext);
}
