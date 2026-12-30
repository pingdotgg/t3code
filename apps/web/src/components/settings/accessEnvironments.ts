import {
  createAccessEnvironmentsAtom,
  refreshAccessEnvironment,
} from "@dume/client-runtime/access-matrix";
import type { EnvironmentId } from "@dume/contracts/baseSchemas";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { authEnvironment } from "../../state/auth";
import { environmentPresentations } from "../../state/presentation";
import { environmentSession } from "../../state/session";

const accessReads = {
  sessionStateAtom: environmentSession.sessionStateAtom,
  accessChanges: authEnvironment.accessChanges,
};

/** Who can reach each environment this client knows, for every part of Sharing & access. */
export const accessEnvironmentsAtom = createAccessEnvironmentsAtom({
  presentationsAtom: environmentPresentations.presentationsAtom,
  ...accessReads,
});

export const refreshAccess = (environmentId: EnvironmentId) =>
  refreshAccessEnvironment(appAtomRegistry, accessReads, environmentId);
