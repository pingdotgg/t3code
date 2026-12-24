import { createAccessEnvironmentsAtom } from "@t3tools/client-runtime/access-matrix";

import { authEnvironment } from "../../state/auth";
import { environmentPresentations } from "../../state/presentation";
import { environmentSession } from "../../state/session";

/** Who can reach each environment this client knows, for every part of Sharing & access. */
export const accessEnvironmentsAtom = createAccessEnvironmentsAtom({
  presentationsAtom: environmentPresentations.presentationsAtom,
  sessionStateAtom: environmentSession.sessionStateAtom,
  accessChanges: authEnvironment.accessChanges,
});
