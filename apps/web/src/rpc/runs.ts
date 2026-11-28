import { createRunsEnvironmentAtoms } from "@t3tools/client-runtime/runs/state";

import { connectionAtomRuntime } from "../connection/runtime";

export const runsAtoms = createRunsEnvironmentAtoms(connectionAtomRuntime);

/** @public */
export const sendRunMessage = runsAtoms.sendRunMessage;
/** @public */
export const cancelRunMessage = runsAtoms.cancelRunMessage;
/** @public */
export const retryRunMessage = runsAtoms.retryRunMessage;
/** @public */
export const dropInitiative = runsAtoms.dropInitiative;
/** @public */
export const refreshDispatchReadiness = runsAtoms.refreshDispatchReadiness;
/** @public */
export const listRunSessions = runsAtoms.listRunSessions;
