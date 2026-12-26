import {
  createAccessEnvironmentsAtom,
  refreshAccessEnvironment,
} from "@t3tools/client-runtime/access-matrix";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { environmentCatalog } from "../../connection/catalog";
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
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  presentationsAtom: environmentPresentations.presentationsAtom,
  ...accessReads,
});

export const refreshAccess = (environmentId: EnvironmentId) =>
  refreshAccessEnvironment(appAtomRegistry, accessReads, environmentId);
