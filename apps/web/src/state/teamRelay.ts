import { createTeamRelayEnvironmentAtoms } from "@t3tools/client-runtime/state/team-relay";

import { connectionAtomRuntime } from "../connection/runtime";
import { serverEnvironment } from "./server";

export const teamRelayEnvironment = createTeamRelayEnvironmentAtoms(connectionAtomRuntime, {
  serverConfigValueAtom: serverEnvironment.configValueAtom,
});
