import { makeRefereeStatusAtomFamily } from "@t3tools/client-runtime/state/referee";

import { connectionAtomRuntime } from "../connection/runtime";

export const refereeStatusAtomFamily = makeRefereeStatusAtomFamily(connectionAtomRuntime);
