import { WS_METHODS } from "@t3tools/contracts";
import { createEnvironmentRpcCommand } from "@t3tools/client-runtime/state/runtime";

import { connectionAtomRuntime } from "../connection/runtime";

/** One prompt answered by a model, with no thread behind it. */
export const textGenerate = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:text-generation:generate",
  tag: WS_METHODS.textGenerationGenerate,
});
