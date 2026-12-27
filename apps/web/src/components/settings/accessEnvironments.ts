import {
  type AccessEnvironment,
  createAccessEnvironmentsAtom,
  forgetEndedAccessLinks,
  refreshAccessEnvironment,
} from "@t3tools/client-runtime/access-matrix";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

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

/** Drops the codes of links made here that were used, revoked or have expired. */
export const forgetEndedLinks = (environments: ReadonlyArray<AccessEnvironment>, nowMs: number) =>
  forgetEndedAccessLinks(appAtomRegistry, accessReads, environments, nowMs);
